import type { Api } from '@jellyfin/sdk';
import type { BaseItemDto } from '@jellyfin/sdk/lib/generated-client';
import { DocumentManager } from '../documentManager';
import { BlurayMenuBackground } from './blurayMenuBackground';
import {
    type BlurayMenuMessage,
    BlurayMenuMessageReader,
    type BlurayMenuVideo
} from './blurayMenuMessages';
import type {
    DiscMenu,
    DiscMenuHost,
    DiscMenuKey,
    DiscMenuVideo
} from './discMenu';
import { getErrorStatus, sendLastRequest, sendRequest } from './discMenuApi';
import { wait } from './wait';

/** How long to wait for an answer, in milliseconds. */
const REQUEST_TIMEOUT = 10000;

const TICKS_PER_MILLISECOND = 10000;

/**
 * How long the updates may stop, in milliseconds. The server sends something at
 * least every 15 seconds.
 */
const MAX_SILENCE = 40000;

/**
 * How long to try to reach the server again, in milliseconds. It ends the menu
 * if nobody does for this long.
 */
const RECONNECT_TIME = 30000;
const RECONNECT_INTERVAL = 1000;

/**
 * How often to try after that while a title plays, in milliseconds. The server
 * keeps the menu for hours then.
 */
const TITLE_RECONNECT_INTERVAL = 5000;

/**
 * How many pictures may fail to draw before the menu closes. After each, a new
 * connection brings the whole picture again.
 */
const MAX_DRAWING_FAILURES = 3;

/**
 * Shows the menu of a Blu-ray image, and plays the titles it leads to. The
 * server runs the disc's menu program and sends what it draws, so all there is
 * to do here is to show that, and to pass on the keys.
 */
export class BlurayMenu implements DiscMenu {
    private readonly api: Api;
    private readonly canvas = document.createElement('canvas');
    private readonly host: DiscMenuHost;
    private readonly item: BaseItemDto;
    private readonly language: string | undefined;
    private connection: AbortController | undefined;
    private drawingFailures = 0;
    // Whether the server couldn't show what the menu wants to show now.
    private hasFailed = false;
    private hasReportedFailure = false;
    // Whether there was a menu to see or to use since the last title.
    private hasShownMenu = false;
    // Whether the menu has ended, for whatever reason.
    private hasStopped = false;
    private isClosed = false;
    private lastRequest: Promise<void> = Promise.resolve();
    private lastVideoNumber: number | undefined;
    // When the connection was lost, or since when the viewer has been waiting
    // for it.
    private lostTime: number | undefined;
    // Shows what has changed, while the menu is on the screen.
    private onUpdate: (() => void) | undefined;
    private screen: HTMLElement | undefined;
    private sessionId: string | undefined;
    private video: BlurayMenuVideo | undefined;
    // When it comes to its end, unless it loops.
    private videoEnd = 0;

    constructor(
        api: Api,
        item: BaseItemDto,
        host: DiscMenuHost,
        language?: string
    ) {
        this.api = api;
        this.host = host;
        this.item = item;
        this.language = language;
    }

    async run(): Promise<void> {
        try {
            const session = await sendRequest<{ SessionId: string }>(
                this.api,
                'POST',
                `Videos/${this.item.Id}/BlurayMenu`,
                { language: this.language }
            );

            this.sessionId = session.SessionId;

            if (this.isClosed) {
                return;
            }

            this.receiveUpdates();

            let title = await this.showMenu();

            while (title) {
                const result = await this.host.playTitle(title);

                if (!result) {
                    return;
                }

                // Otherwise the disc went on by itself.
                if (this.video === title) {
                    this.video = undefined;

                    if (result.hasEnded) {
                        this.post('TitleEnded', { number: title.Number }, true);
                    } else {
                        // Stopping early goes back to the menu, as a remote
                        // control's menu button does. Some menus can resume the
                        // title from there.
                        this.post(
                            'Menu',
                            {
                                number: title.Number,
                                positionTicks: result.positionTicks
                            },
                            true
                        );
                    }
                }

                const lastTitle = title;

                title = await this.showMenu();

                if (
                    !result.hasEnded &&
                    !this.hasShownMenu &&
                    title?.MediaSourceId === lastTitle.MediaSourceId
                ) {
                    // The disc has no menu to go back to.
                    return;
                }
            }
        } finally {
            this.close();
            this.eject();
        }
    }

    press(key: DiscMenuKey): void {
        if (this.onUpdate) {
            this.hasShownMenu = true;
            this.post(`Keys/${key}`);
        }
    }

    getVideo(): DiscMenuVideo | null {
        return this.video && this.video.LoopPositionTicks == null
            ? {
                  id: this.video.MediaSourceId,
                  remainingTime: this.videoEnd - Date.now()
              }
            : null;
    }

    close(): void {
        this.isClosed = true;
        this.connection?.abort();
        this.stop();
    }

    // End the session on the server.
    private async eject(): Promise<void> {
        if (!this.sessionId) {
            return;
        }

        try {
            await sendLastRequest(
                this.api,
                'DELETE',
                `BlurayMenus/${this.sessionId}`
            );
        } catch (err) {
            // The server ends menus that nobody watches by itself, but only
            // after hours during a title.
            console.debug('Failed to end the session of the menu', err);
        }
    }

    private stop(): void {
        this.hasStopped = true;
        this.onUpdate?.();
    }

    /**
     * Send a request after the ones before it, so that keys arrive in the order
     * they were pressed
     * @param path - the request
     * @param params - its parameters
     * @param isNeeded - whether the menu can't go on without it. The viewer can
     * press a key again.
     */
    private post(
        path: string,
        params?: Record<string, number>,
        isNeeded = false
    ): void {
        this.lastRequest = this.send(this.lastRequest, path, params, isNeeded);
    }

    private async send(
        lastRequest: Promise<void>,
        path: string,
        params: Record<string, number> | undefined,
        isNeeded: boolean
    ): Promise<void> {
        await lastRequest;

        const startTime = Date.now();

        while (!this.hasStopped) {
            try {
                await sendRequest(
                    this.api,
                    'POST',
                    `BlurayMenus/${this.sessionId}/${path}`,
                    params,
                    REQUEST_TIMEOUT
                );

                return;
            } catch (err) {
                console.warn('A request of the menu failed', path, err);

                const hasMenuEnded = getErrorStatus(err) === 404;
                const isTooLate = Date.now() - startTime > RECONNECT_TIME;

                if (hasMenuEnded || (isNeeded && isTooLate)) {
                    this.stop();
                } else if (!isNeeded) {
                    return;
                }
            }

            await wait(RECONNECT_INTERVAL);
        }
    }

    /**
     * Keep up with what the menu shows, also while a title plays
     */
    private async receiveUpdates(): Promise<void> {
        while (!this.hasStopped) {
            const hasMenuEnded = await this.receiveUntilLost(() => {
                this.lostTime = undefined;
            });

            this.lostTime ??= Date.now();

            const isLostForLong = Date.now() - this.lostTime > RECONNECT_TIME;

            if (hasMenuEnded || (isLostForLong && this.onUpdate)) {
                break;
            }

            // The menu stays open for a while, so a short network failure does
            // no harm. Neither does a long one during a title.
            await wait(
                isLostForLong ? TITLE_RECONNECT_INTERVAL : RECONNECT_INTERVAL
            );
        }

        this.stop();
    }

    /**
     * Receive updates for as long as the connection lasts
     * @param onData - called whenever something arrives
     * @returns whether the menu has ended
     */
    private async receiveUntilLost(onData: () => void): Promise<boolean> {
        const connection = new AbortController();
        const abort = (): void => connection.abort();
        let timer = setTimeout(abort, REQUEST_TIMEOUT);
        const onArrival = (): void => {
            clearTimeout(timer);
            timer = setTimeout(abort, MAX_SILENCE);
            onData();
        };

        this.connection = connection;

        try {
            // This answer lasts as long as the menu, so it has to be read while
            // it arrives.
            const response = await fetch(
                this.api.getUri(`BlurayMenus/${this.sessionId}/Updates`),
                {
                    headers: { Authorization: this.api.authorizationHeader },
                    signal: connection.signal
                }
            );

            if (response.status === 404) {
                return true;
            }

            if (!response.ok || !response.body) {
                throw new Error(`The server answered ${response.status}`);
            }

            onArrival();
            await this.showUpdates(response.body, onArrival);
        } catch (err) {
            if (!this.hasStopped) {
                console.warn('Lost the connection to the menu', err);
            }
        } finally {
            clearTimeout(timer);
            abort();
        }

        return false;
    }

    private async showUpdates(
        stream: ReadableStream<Uint8Array>,
        onArrival: () => void
    ): Promise<void> {
        const messages = new BlurayMenuMessageReader();
        const reader = stream.getReader();
        let piece = await reader.read();

        while (!piece.done) {
            onArrival();

            for (const message of messages.read(piece.value)) {
                await this.showUpdate(message);
            }

            piece = await reader.read();
        }
    }

    private async showUpdate(message: BlurayMenuMessage): Promise<void> {
        switch (message.type) {
            case 'size':
                this.canvas.width = message.width;
                this.canvas.height = message.height;
                break;
            case 'picture':
                await this.showPicture(message);
                break;
            case 'video':
                // The server repeats the last one for every new connection.
                if (message.video.Number !== this.lastVideoNumber) {
                    this.lastVideoNumber = message.video.Number;
                    this.video = message.video;
                    this.videoEnd =
                        Date.now() +
                        (message.video.RunTimeTicks -
                            message.video.StartPositionTicks) /
                            TICKS_PER_MILLISECOND;
                    this.hasFailed = false;
                    this.hasReportedFailure = false;
                }

                this.onUpdate?.();
                break;
            case 'error':
                console.error('The menu of the disc failed', message.reason);
                this.hasFailed = true;
                this.onUpdate?.();
                break;
        }
    }

    private async showPicture(
        message: BlurayMenuMessage & { type: 'picture' }
    ): Promise<void> {
        try {
            await this.draw(message.picture, message.left, message.top);
        } catch (err) {
            this.drawingFailures++;

            if (this.drawingFailures > MAX_DRAWING_FAILURES) {
                console.error('Gave up on drawing the menu', err);
                this.stop();
            }

            throw err;
        }

        // Otherwise the menu is complete once the video plays.
        if (!this.video) {
            this.screen?.classList.remove('loading');
        }
    }

    /**
     * Draw the new picture of an area of the menu's graphics
     * @param picture - the picture
     * @param left - left edge of the area
     * @param top - its top edge
     */
    private async draw(
        picture: Blob,
        left: number,
        top: number
    ): Promise<void> {
        const bitmap = await createImageBitmap(picture);

        try {
            const context = this.canvas.getContext('2d');

            context?.clearRect(left, top, bitmap.width, bitmap.height);
            context?.drawImage(bitmap, left, top);
        } finally {
            bitmap.close();
        }
    }

    /**
     * Show the menu until it starts a title, or gets closed
     * @returns the title, or null if the menu was closed
     */
    private async showMenu(): Promise<BlurayMenuVideo | null> {
        const background = new BlurayMenuBackground(this.api, this.item, () =>
            hideSpinner()
        );
        const screen = DocumentManager.addDiscMenuScreen(
            background.element,
            this.canvas
        );
        const hideSpinner = (): void => screen.classList.remove('loading');

        screen.classList.add('wide');
        this.screen = screen;
        this.hasShownMenu = false;
        // If the connection was lost during a title, the viewer only starts to
        // wait for it now.
        this.lostTime &&= Date.now();

        try {
            return await new Promise<BlurayMenuVideo | null>(
                (resolve, reject) => {
                    let shown: BlurayMenuVideo | undefined;

                    this.onUpdate = (): void => {
                        if (this.isClosed) {
                            resolve(null);
                        } else if (this.hasStopped) {
                            reject(new Error('The menu has ended'));
                        } else if (this.video?.IsTitle) {
                            resolve(this.video);
                        } else if (this.hasFailed) {
                            // The menu may still go on, or have something else
                            // to choose.
                            hideSpinner();
                            this.reportFailure();
                        } else if (this.video && this.video !== shown) {
                            const video = this.video;

                            shown = video;
                            this.hasShownMenu = true;
                            this.host.onMenu();

                            if (this.isClosed) {
                                return;
                            }

                            this.playBackground(background, video, () => {
                                hideSpinner();

                                // A new connection is another chance for it.
                                if (shown === video) {
                                    shown = undefined;
                                }
                            });
                        }
                    };
                    this.onUpdate();
                }
            );
        } finally {
            this.onUpdate = undefined;
            this.screen = undefined;
            background.stop();
            screen.remove();
        }
    }

    private async playBackground(
        background: BlurayMenuBackground,
        video: BlurayMenuVideo,
        onFailure: () => void
    ): Promise<void> {
        try {
            await background.play(video);
        } catch (err) {
            // The menu still works without its background.
            console.error('Failed to play the background of the menu', err);
            onFailure();
        }
    }

    // Tell the viewer once that the server can't show what the menu wants.
    private reportFailure(): void {
        if (!this.hasReportedFailure) {
            this.hasReportedFailure = true;
            this.host.reportFailure();
        }
    }
}
