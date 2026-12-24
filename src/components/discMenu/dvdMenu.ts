import type { Api } from '@jellyfin/sdk';
import type { BaseItemDto } from '@jellyfin/sdk/lib/generated-client';
import { DocumentManager } from '../documentManager';
import type { DiscMenu, DiscMenuHost, DiscMenuKey } from './discMenu';
import { getErrorStatus, sendLastRequest, sendRequest } from './discMenuApi';
import { type DvdMenuState, getNextButton } from './dvdMenuState';
import { wait } from './wait';

/** How long to try to reach the server again, in milliseconds. */
const RECONNECT_TIME = 30000;
const RECONNECT_INTERVAL = 1000;

/** A menu on the screen. */
interface ShownMenu {
    state: DvdMenuState;
    /** Number of the selected button, or 0 for none. */
    selected: number;
    /** Whether a button was pressed, and the disc has yet to go on. */
    isBusy: boolean;
    screen: HTMLElement;
    background: HTMLImageElement;
    /** The highlight of the selected button. */
    overlay: HTMLImageElement;
    /** Keeps the highlights of all buttons loaded. */
    overlays: HTMLImageElement[];
    /** Leaves the menu, for what the disc shows next, or null to close it. */
    resolve: (next: DvdMenuState | null) => void;
    reject: (err: unknown) => void;
}

/**
 * Shows the menus of a DVD image, and plays the titles they lead to. The server
 * runs the disc.
 */
export class DvdMenu implements DiscMenu {
    private readonly api: Api;
    private readonly host: DiscMenuHost;
    private readonly item: BaseItemDto;
    private readonly language: string | undefined;
    private isClosed = false;
    private menu: ShownMenu | null = null;
    private sessionId: string | undefined;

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
            let state: DvdMenuState | null = await this.post(
                `Videos/${this.item.Id}/DvdMenu`,
                { language: this.language, skipToMenu: true }
            );

            while (state && state.Type !== 'Stopped' && !this.isClosed) {
                state =
                    state.Type === 'Menu'
                        ? await this.showMenu(state)
                        : await this.playTitle(state);
            }
        } finally {
            this.eject();
        }
    }

    press(key: DiscMenuKey): void {
        const menu = this.menu;

        if (!menu || menu.isBusy) {
            return;
        }

        const number = getNextButton(menu.state, menu.selected, key);
        const button = menu.state.Buttons[number - 1];

        if (!button) {
            return;
        }

        if (key === 'Enter' || button.PressOnSelect) {
            this.pressButton(menu, number);
        } else {
            this.select(menu, number);
        }
    }

    close(): void {
        this.isClosed = true;
        this.menu?.resolve(null);
    }

    private async post(path: string, params?: object): Promise<DvdMenuState> {
        const state = await sendRequest<DvdMenuState>(
            this.api,
            'POST',
            path,
            params
        );

        this.sessionId = state.SessionId;

        return state;
    }

    /**
     * Have the disc go on. The network may be gone for a while.
     * @param state - what the disc shows
     * @param path - what has happened to that
     * @param params - more about what has happened
     * @returns what the disc shows next, or null if the menu was closed
     */
    private async goOn(
        state: DvdMenuState,
        path: string,
        params?: object
    ): Promise<DvdMenuState | null> {
        const startTime = Date.now();

        while (!this.isClosed) {
            try {
                return await this.post(`DvdMenus/${state.SessionId}/${path}`, {
                    ...params,
                    number: state.Number
                });
            } catch (err) {
                // Without a status, the server couldn't be reached. A proxy may
                // say so in its place.
                const isUnreachable = (getErrorStatus(err) ?? 502) > 501;
                const isTooLate = Date.now() - startTime > RECONNECT_TIME;

                if (!isUnreachable || isTooLate) {
                    throw err;
                }

                console.warn('A request of the menu failed', path, err);
            }

            await wait(RECONNECT_INTERVAL);
        }

        return null;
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
                `DvdMenus/${this.sessionId}`
            );
        } catch (err) {
            // The server forgets old sessions by itself.
            console.debug('Failed to end the session of the DVD menu', err);
        }
    }

    private getPictureUrl(
        state: DvdMenuState,
        picture: 'Background' | 'Overlay',
        params?: object
    ): string {
        return this.api.getUri(
            `DvdMenus/${state.SessionId}/Screens/${state.ScreenId}/${picture}`,
            // An <img> can't send the header that other requests have.
            { ...params, ApiKey: this.api.accessToken }
        );
    }

    /**
     * Show menus until the viewer picks a title, or closes the menu
     * @param state - the first menu
     * @returns what the disc shows next, or null if the menu was closed
     */
    private async showMenu(state: DvdMenuState): Promise<DvdMenuState | null> {
        this.host.onMenu();

        if (this.isClosed) {
            return null;
        }

        const background = document.createElement('img');
        const overlay = document.createElement('img');
        const screen = DocumentManager.addDiscMenuScreen(background, overlay);
        const showPictures = (): void => screen.classList.remove('loading');

        background.addEventListener('load', showPictures);
        // The highlights may still be there.
        background.addEventListener('error', showPictures);

        try {
            return await new Promise<DvdMenuState | null>((resolve, reject) => {
                this.menu = {
                    background,
                    isBusy: false,
                    overlay,
                    overlays: [],
                    reject,
                    resolve,
                    screen,
                    selected: 0,
                    state
                };
                this.render(this.menu, state);
            });
        } finally {
            this.menu = null;
            screen.remove();
        }
    }

    private render(menu: ShownMenu, state: DvdMenuState): void {
        menu.state = state;
        // DVDs are either 4:3 or 16:9.
        menu.screen.classList.toggle('wide', state.AspectRatio > 1.5);
        menu.background.src = this.getPictureUrl(state, 'Background');

        // Load each button's highlight up front, so that moving is instant.
        menu.overlays = [
            0,
            ...state.Buttons.map((_button, index) => index + 1)
        ].map((button) => {
            const image = new Image();

            image.src = this.getPictureUrl(state, 'Overlay', { button });

            return image;
        });

        this.select(menu, state.SelectedButton);
    }

    private select(menu: ShownMenu, button: number): void {
        menu.selected = button;
        menu.overlay.src = this.getPictureUrl(menu.state, 'Overlay', {
            button
        });
    }

    private async pressButton(menu: ShownMenu, button: number): Promise<void> {
        const state = menu.state;

        menu.isBusy = true;
        menu.overlay.src = this.getPictureUrl(state, 'Overlay', {
            button,
            pressed: true
        });

        try {
            const [next] = await Promise.all([
                this.goOn(state, `Buttons/${button}`),
                // Give the viewer some time to see that the button was pressed.
                wait(200)
            ]);

            if (!next || this.menu !== menu) {
                // The menu was closed meanwhile.
                return;
            }

            if (next.Type === 'Menu') {
                this.render(menu, next);
            } else {
                menu.resolve(next);
            }
        } catch (err) {
            menu.reject(err);
        } finally {
            menu.isBusy = false;
        }
    }

    /**
     * Play a title
     * @param state - the title
     * @returns what the disc shows after it, or null if the menu was closed or
     * there is no menu to go back to
     */
    private async playTitle(state: DvdMenuState): Promise<DvdMenuState | null> {
        const result = await this.host.playTitle(state);

        if (!result) {
            return null;
        }

        if (result.hasEnded) {
            return this.goOn(state, 'TitleEnded');
        }

        // Stopping early goes back to the menu, as a remote control's menu
        // button does.
        const next = await this.goOn(state, 'Menu', {
            positionTicks: result.positionTicks
        });

        // Without a menu, the disc starts the same title again.
        return next?.MediaSourceId === state.MediaSourceId ? null : next;
    }
}
