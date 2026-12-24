import type { Api } from '@jellyfin/sdk';
import type { BaseItemDto } from '@jellyfin/sdk/lib/generated-client';
import { getUserLibraryApi } from '@jellyfin/sdk/lib/utils/api';
import {
    broadcastToAllSenders,
    getCurrentPositionTicks,
    getReportingParams
} from '../../helpers';
import { AppStatus } from '../../types/appStatus';
import type { DiscMenuChange, DiscMenuRequest } from '../../types/global';
import { hasVideoSupport } from '../codecSupportHelper';
import { DocumentManager } from '../documentManager';
import { IdleTimeout } from '../idleTimeout';
import { reportPlaybackStopped, stopActiveEncodings } from '../jellyfinActions';
import { JellyfinApi } from '../jellyfinApi';
import { PlaybackManager } from '../playbackManager';
import { BlurayMenu } from './blurayMenu';
import type {
    DiscMenu,
    DiscMenuHost,
    DiscMenuKey,
    DiscMenuVideo,
    DiscTitle,
    DiscTitleResult
} from './discMenu';
import { getErrorStatus } from './discMenuApi';
import { DvdMenu } from './dvdMenu';
import { hasTitleEnded } from './hasTitleEnded';

type DiscMenuError = DiscMenuChange['Error'];

/** A disc whose menu is open, also while one of its titles plays. */
interface OpenDisc {
    /**
     * The connection of the user who has opened the menu. The next message may
     * come from another one.
     */
    api: Api;
    /**
     * The last title, if it played to its end and the viewer has done nothing
     * since. What is queued comes next then, once the disc is done.
     */
    endedTitle?: DiscTitle;
    /** Not there until the server has told what kind of disc it is. */
    menu?: DiscMenu;
}

/** A title that the menu started. */
interface OpenTitle {
    title: DiscTitle;
    /** Where the title has come to. */
    positionTicks: number;
    /**
     * Whether the stream that was loaded last has begun to play. The player
     * knows no position before that.
     */
    hasStarted: boolean;
    /**
     * Whether the player has got to the stream that was loaded last. Until
     * then, it can still tell about the end of the video before.
     */
    isInPlayer: boolean;
    /** Lets the menu go on, or tells it with null that it was closed. */
    resolve: (result: DiscTitleResult | null) => void;
}

/**
 * Shows the menus of discs, with the senders as their remote controls, and
 * plays the titles that a menu starts in the normal player.
 */
// eslint-disable-next-line @typescript-eslint/no-extraneous-class
export abstract class DiscMenuController {
    private static disc: OpenDisc | null = null;
    private static title: OpenTitle | null = null;
    // Goes up whenever a menu opens or closes, and a title ends.
    private static changes = 0;
    // The play session of a title that was left before it had loaded.
    private static leftSessionId: string | null = null;

    /**
     * Check whether the menu of a disc is open, or a title that it started
     * plays
     * @returns `true` if so
     */
    static isOpen(): boolean {
        return this.disc !== null;
    }

    /**
     * Check whether a menu is open, but none of its titles is in the player.
     * There is no video to control or to report about then.
     * @returns `true` if so
     */
    static isWaitingForTitle(): boolean {
        return this.isOpen() && !PlaybackManager.playbackState.isDiscTitle;
    }

    /**
     * Get the video that is part of the menu on the screen
     * @returns the video, or null if there is none that comes to an end
     */
    static getVideo(): DiscMenuVideo | null {
        return this.title ? null : (this.disc?.menu?.getVideo?.() ?? null);
    }

    /**
     * Watch for changes, while something waits for an answer
     * @returns function that tells whether a menu was opened or closed since
     * now, or a title ended. What was asked for before is not wanted anymore
     * then.
     */
    static watch(): () => boolean {
        const changes = this.changes;

        return () => this.changes !== changes;
    }

    /**
     * Tell all senders whether a menu is open
     * @param error - what has failed, if anything
     */
    static report(error?: DiscMenuError): void {
        // Senders take an answer as a sign that this device can show menus.
        if (!hasVideoSupport() && !error) {
            return;
        }

        const data: DiscMenuChange = { State: 'Closed' };

        if (this.disc) {
            data.State = this.title ? 'Title' : 'Menu';
        }

        if (error) {
            data.Error = error;
        }

        broadcastToAllSenders({ data, type: 'discmenuchange' });
    }

    /**
     * Show the menu of a disc, instead of whatever is on the screen
     * @param request - the disc, and the viewer's language
     * @returns promise that resolves when the menu has closed
     */
    static async open(request: DiscMenuRequest): Promise<void> {
        if (!hasVideoSupport()) {
            this.report('Failed');

            return;
        }

        const disc: OpenDisc = { api: JellyfinApi.jellyfinApi };
        let error: DiscMenuError;

        this.changeDisc(disc);

        if (!PlaybackManager.isIdle()) {
            const state = PlaybackManager.playbackState;

            // The player knows no position before the video plays.
            this.reportStop(
                getCurrentPositionTicks(state) || state.startPositionTicks
            );
        }

        PlaybackManager.resetPlaylist();
        this.clearPlayer();
        // A video that is still loading only stops once it has loaded.
        PlaybackManager.stop();
        this.report();

        try {
            await this.runMenu(disc, request);
        } catch (err) {
            console.error('The menu of the disc failed', err);
            error = getErrorStatus(err) === 503 ? 'Busy' : 'Failed';
        }

        if (this.disc === disc && !this.goOn()) {
            this.close(error);
        }
    }

    /**
     * Close the menu, if one is open. A title that is in the player already
     * stays there, as any other video does until the next one replaces it.
     * @param error - why the menu can't go on, if that is the reason
     */
    static close(error?: DiscMenuError): void {
        if (!this.disc) {
            return;
        }

        this.changeDisc(null);
        this.report(error);

        if (!PlaybackManager.playbackState.isDiscTitle) {
            DocumentManager.hideDiscMenu(AppStatus.Waiting);
            DocumentManager.startBackdropInterval();
            IdleTimeout.restart();
        }
    }

    /**
     * Close the menu for what was queued since it opened, if there is anything
     * @returns `true` if so
     */
    static playQueue(): boolean {
        if (!this.disc || !PlaybackManager.hasNextItem()) {
            return false;
        }

        this.close();
        // No repeat mode leads back to the disc.
        PlaybackManager.forgetCurrentItem();

        return PlaybackManager.playNextItem(true);
    }

    /**
     * Go back from a title to the menu, or close the menu
     * @returns `true` if there was a menu
     */
    static stop(): boolean {
        if (!this.disc) {
            return false;
        }

        if (this.title) {
            this.endTitle();
            PlaybackManager.stop();
        } else {
            this.close();
        }

        return true;
    }

    /**
     * Pass a key of the remote control on to the menu, if one is on the screen
     * @param key - the key
     */
    static press(key: DiscMenuKey): void {
        if (this.disc && !this.title) {
            IdleTimeout.restart();
            this.disc.endedTitle = undefined;
            this.disc.menu?.press(key);
        }
    }

    /**
     * Take note that a stream of a title was given to the player. That happens
     * more than once if the viewer changes to other tracks.
     * @param startPositionTicks - where it starts
     */
    static onTitleLoad(startPositionTicks: number): void {
        if (this.title) {
            this.title.hasStarted = false;
            this.title.isInPlayer = false;
            this.title.positionTicks = startPositionTicks;
        }
    }

    /**
     * Take note that the player begins to load what it was given last. It has
     * told about the end of the video before by now.
     */
    static onPlayerLoading(): void {
        if (this.title && PlaybackManager.playbackState.isDiscTitle) {
            this.title.isInPlayer = true;
        }
    }

    /**
     * Take note that the player plays
     */
    static onPlaying(): void {
        if (this.isWaitingForTitle()) {
            // This video was still loading when the menu opened.
            PlaybackManager.stop();
        } else if (this.title) {
            this.title.hasStarted = true;
        }
    }

    /**
     * Keep the position of a title. The player forgets it at the end.
     */
    static onTimeUpdate(): void {
        // The time is 0 when there is no video anymore.
        if (
            this.title?.hasStarted &&
            window.playerManager.getCurrentTimeSec() > 0
        ) {
            this.title.positionTicks = Math.round(
                getCurrentPositionTicks(PlaybackManager.playbackState)
            );
        }
    }

    /**
     * Go back to the menu when a title comes to its end. The player tells that
     * in more than one way, of which the first counts.
     * @param reason - why it ended
     */
    static onTitleFinished(reason?: framework.events.EndedReason): void {
        // Otherwise it's about the video that was there before. If that was
        // still loading, the player says that it failed.
        if (this.title?.isInPlayer) {
            this.endTitle(
                reason === 'END_OF_STREAM',
                reason === 'ERROR' ? 'Failed' : undefined
            );
        } else if (this.leftSessionId) {
            // The player has asked for more of it until now, so the server has
            // gone on with it.
            this.stopEncoding(this.leftSessionId);
            this.leftSessionId = null;
        }
    }

    /**
     * Go back to the menu when the player can't load a title. It doesn't tell
     * that about a video that another one has replaced.
     */
    static onLoadFailed(): void {
        if (PlaybackManager.playbackState.isDiscTitle) {
            this.endTitle(false, 'Failed');
        }
    }

    /**
     * Go on after the player couldn't change to another track of a title
     */
    static onStreamChangeFailed(): void {
        PlaybackManager.playbackState.isChangingStream = false;

        // The title still plays, unless it came to its end meanwhile. Nothing
        // took note of that during the change.
        if (PlaybackManager.isIdle()) {
            this.endTitle();
        }
    }

    /**
     * Change to another disc, or to none. The senders have to be told after it.
     * @param disc - the disc
     */
    private static changeDisc(disc: OpenDisc | null): void {
        const lastDisc = this.disc;
        const lastTitle = this.title;

        this.changes++;
        this.disc = disc;
        this.title = null;
        lastDisc?.menu?.close();
        lastTitle?.resolve(null);
    }

    /**
     * Run the menu of a disc
     * @param disc - the disc
     * @param request - what the sender asked for
     * @returns promise that resolves when the menu ends
     */
    private static async runMenu(
        disc: OpenDisc,
        request: DiscMenuRequest
    ): Promise<void> {
        const { api } = disc;
        const itemId = request.items?.[0]?.Id;

        if (!itemId) {
            throw new Error('There is no disc to show the menu of');
        }

        // Senders leave out most of the item, such as the kind of disc.
        const response = await getUserLibraryApi(api).getItem({ itemId });

        if (this.disc !== disc) {
            return;
        }

        const item = response.data;
        const host: DiscMenuHost = {
            onMenu: () => {
                if (this.disc === disc) {
                    this.goOn();
                }
            },
            playTitle: (title) => this.playTitle(disc, item, title),
            reportFailure: () => {
                if (this.disc === disc) {
                    this.report('Failed');
                }
            }
        };

        disc.menu =
            item.IsoType === 'BluRay'
                ? new BlurayMenu(api, item, host, request.language)
                : new DvdMenu(api, item, host, request.language);

        await disc.menu.run();
    }

    /**
     * Play a title that the menu starts
     * @param disc - the disc
     * @param item - the disc's item
     * @param title - the title
     * @returns how it ended, or null if the menu was closed meanwhile
     */
    private static async playTitle(
        disc: OpenDisc,
        item: BaseItemDto,
        title: DiscTitle
    ): Promise<DiscTitleResult | null> {
        if (this.disc !== disc) {
            return null;
        }

        // A disc without a menu may repeat its movie forever.
        if (
            disc.endedTitle?.MediaSourceId === title.MediaSourceId &&
            this.goOn()
        ) {
            return null;
        }

        const result = new Promise<DiscTitleResult | null>((resolve) => {
            this.title = {
                hasStarted: false,
                isInPlayer: false,
                positionTicks: title.StartPositionTicks,
                resolve,
                title
            };
        });

        DocumentManager.hideDiscMenu(AppStatus.Loading);
        this.report();
        // The result doesn't wait for this, since the viewer can go back to the
        // menu before the title has loaded.
        this.loadTitle(disc, item, title);

        return result;
    }

    /**
     * Give a title to the player, or go back to the menu if that fails
     * @param disc - the disc
     * @param item - its item
     * @param title - the title
     */
    private static async loadTitle(
        disc: OpenDisc,
        item: BaseItemDto,
        title: DiscTitle
    ): Promise<void> {
        const hasChanged = this.watch();
        let error: DiscMenuError;
        let hasLoaded = false;

        JellyfinApi.setApi(disc.api);

        try {
            hasLoaded = await PlaybackManager.playFromOptions({
                audioStreamIndex: title.AudioStreamIndex ?? undefined,
                isDiscTitle: true,
                items: [item],
                mediaSourceId: title.MediaSourceId ?? undefined,
                startPositionTicks: title.StartPositionTicks,
                subtitleStreamIndex: title.SubtitleStreamIndex ?? undefined
            });
        } catch (err) {
            console.error('Failed to load a title of the disc', err);
            // The player reports the other failures by itself.
            error = 'Failed';
        }

        if (!hasLoaded && !hasChanged()) {
            this.endTitle(false, error);
        }
    }

    /**
     * Go back from a title to the menu
     * @param hasPlayedToEnd - whether the player came to the end of the title
     * @param error - why the title ended, if it failed
     */
    private static endTitle(
        hasPlayedToEnd = false,
        error?: DiscMenuError
    ): void {
        if (!this.disc || !this.title) {
            return;
        }

        const { hasStarted, resolve, title } = this.title;
        const positionTicks = hasPlayedToEnd
            ? title.RunTimeTicks
            : this.title.positionTicks;

        this.changes++;
        this.disc.endedTitle = hasPlayedToEnd ? title : undefined;
        this.title = null;

        if (PlaybackManager.playbackState.isDiscTitle) {
            this.reportStop(positionTicks);

            if (!hasStarted) {
                this.leftSessionId =
                    PlaybackManager.playbackState.playSessionId;
            }
        }

        PlaybackManager.forgetCurrentItem();
        this.clearPlayer();
        this.report(error);
        resolve({
            hasEnded:
                hasPlayedToEnd ||
                (hasStarted &&
                    hasTitleEnded(positionTicks, title.RunTimeTicks)),
            positionTicks
        });
    }

    /**
     * Go on with the queue after a title, as after any other video. This is for
     * when the disc is done: a title can also lead to another one, such as a
     * logo to the movie.
     * @returns `true` if there was something queued
     */
    private static goOn(): boolean {
        if (!this.disc?.endedTitle) {
            return false;
        }

        this.disc.endedTitle = undefined;

        return this.playQueue();
    }

    /**
     * Forget the video in the player, and make room for the menu
     */
    private static clearPlayer(): void {
        DocumentManager.showDiscMenu();
        PlaybackManager.resetPlaybackScope();
        IdleTimeout.restart();
    }

    private static async stopEncoding(playSessionId: string): Promise<void> {
        try {
            await stopActiveEncodings(playSessionId);
        } catch (err) {
            // The server stops it by itself after a while.
            console.debug('Failed to stop the encoding of a title', err);
        }
    }

    /**
     * Report the end of a video before the player forgets it
     * @param positionTicks - where it stopped
     */
    private static async reportStop(positionTicks: number): Promise<void> {
        const state = PlaybackManager.playbackState;

        try {
            await reportPlaybackStopped(state, {
                ...getReportingParams(state),
                PositionTicks: Math.round(positionTicks)
            });
        } catch (err) {
            console.error('Failed to report the end of a video', err);
        }
    }
}
