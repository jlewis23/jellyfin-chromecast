import { type Mock, vi } from 'vitest';
import type { BusMessage, DiscMenuChange } from '../../../types/global';
import type { DiscTitleResult } from '../../discMenu/discMenu';
import { FakeElement } from './fakeElement';
import { type FakeMenu, menus } from './fakeMenus';
import { FakePlayer, type Listener } from './fakePlayer';
import { bonus, items, resetServer } from './fakeServer';

/** A message to the senders. */
interface SentMessage {
    data: Record<string, unknown>;
    /** Only this sender gets it, or all of them if there is none. */
    receiver: string | undefined;
}

type ItemId = keyof typeof items;

/** A class of the Cast framework that only holds data. */
class FakeData {
    readonly customData = null;
}

/**
 * Let everything happen that needs nothing from outside
 */
export const settle = async (): Promise<void> => {
    await vi.advanceTimersByTimeAsync(200);
};

/** The app, as senders and viewers see it. */
export class FakeReceiver {
    readonly player = new FakePlayer();
    /** Starts the app, with its options. */
    readonly start = vi.fn((): void => {
        this.emit('READY', {});
    });
    /** Stops the app, which closes the page. */
    readonly stop = vi.fn();
    private readonly body = { className: '' };
    private readonly listeners: Record<string, Listener | undefined> = {};
    private onMessage: Listener | undefined;
    private readonly sendMessage =
        vi.fn<
            (
                namespace: string,
                receiver: string | undefined,
                message: BusMessage
            ) => void
        >();

    /**
     * Let the app find an empty page and the Cast framework
     * @param hasScreen - whether the device can show pictures
     * @param isRemoteControl - whether another device plays
     */
    install(hasScreen: boolean, isRemoteControl: boolean): void {
        const createElement = (): FakeElement =>
            Object.assign(new FakeElement(), { innerHTML: '', style: {} });

        vi.stubGlobal('cast', {
            framework: this.createFramework(hasScreen, isRemoteControl)
        });
        vi.stubGlobal('document', {
            addEventListener: vi.fn(),
            body: this.body,
            getElementById: createElement,
            querySelector: createElement
        });
        vi.stubGlobal('window', {
            addEventListener: vi.fn(),
            location: { href: 'https://receiver.example/' },
            repeatMode: 'RepeatNone',
            setInterval: (onTime: () => void, time: number) =>
                setInterval(onTime, time)
        });
        vi.stubGlobal('requestAnimationFrame', (onFrame: () => void) =>
            setTimeout(onFrame, 16)
        );
    }

    /**
     * Get the class of the page
     * @returns what is on the screen
     */
    getScreen(): string {
        return this.body.className;
    }

    /**
     * Get the messages that were sent
     * @param type - the kind of messages
     * @returns the messages, in order
     */
    getMessages(type: BusMessage['type']): SentMessage[] {
        return this.sendMessage.mock.calls
            .filter(([, , message]) => message.type === type)
            .map(([, receiver, message]) => ({
                data: message.data as unknown as Record<string, unknown>,
                receiver
            }));
    }

    /**
     * Get what the senders were told about disc menus
     * @returns the changes, in order
     */
    getStates(): DiscMenuChange[] {
        return this.getMessages('discmenuchange').map(
            ({ data }) => data as unknown as DiscMenuChange
        );
    }

    /** End the app, as the viewer or another app does. */
    shutDown(): void {
        this.emit('SHUTDOWN', {});
    }

    send(
        command: string,
        options: Record<string, unknown> = {},
        accessToken = 'token'
    ): void {
        this.onMessage?.({
            data: {
                accessToken,
                command,
                maxBitrate: 1000,
                options,
                serverAddress: 'https://server.example'
            },
            senderId: 'sender'
        });
    }

    setVolume(level: number): void {
        this.emit('SYSTEM_VOLUME_CHANGED', { data: { level, muted: false } });
    }

    async openMenu(id: ItemId = 'bluray'): Promise<FakeMenu> {
        this.send('ShowDiscMenu', { items: [{ Id: id }], language: 'de' });
        await settle();

        return menus[menus.length - 1];
    }

    /**
     * Let a menu start a title, and wait until it is in the player
     * @param menu - the menu
     * @param title - the title
     * @returns function that is called with how the title ended
     */
    async startTitle(
        menu: FakeMenu,
        title = bonus
    ): Promise<Mock<(result: DiscTitleResult | null) => void>> {
        const onEnd = vi.fn<(result: DiscTitleResult | null) => void>();
        const play = async (): Promise<void> => {
            onEnd(await menu.host.playTitle(title));
        };

        play();
        await settle();

        return onEnd;
    }

    async playItem(id: ItemId = 'file'): Promise<void> {
        this.send('PlayNow', { items: [items[id]] });
        await settle();
        await this.player.start();
    }

    /**
     * Get what was given to the player
     * @returns the ids of the media sources, in order
     */
    getLoadedSources(): (string | undefined)[] {
        return this.player.load.mock.calls.map(
            ([request]) => request.media.customData?.mediaSourceId
        );
    }

    private emit(type: string, event: Record<string, unknown>): void {
        this.listeners[type]?.(event);
    }

    private createFramework(
        hasScreen: boolean,
        isRemoteControl: boolean
    ): Record<string, unknown> {
        const context: Record<string, unknown> = {
            addCustomMessageListener: (_type: string, listener: Listener) => {
                this.onMessage = listener;
            },
            addEventListener: (type: string, listener: Listener) => {
                this.listeners[type] = listener;
            },
            canDisplayType: () => hasScreen,
            getDeviceCapabilities: () => ({ display_supported: hasScreen }),
            getPlayerManager: () => this.player,
            getSenders: () => [{ id: 'sender' }],
            isRemoteControl: () => isRemoteControl,
            sendCustomMessage: this.sendMessage,
            setLoggerLevel: vi.fn(),
            start: this.start,
            stop: this.stop
        };
        const events = [
            'ABORT',
            'ENDED',
            'ERROR',
            'MEDIA_FINISHED',
            'PAUSE',
            'PLAY',
            'PLAYER_LOAD_COMPLETE',
            'PLAYER_LOADING',
            'PLAYING',
            'TIME_UPDATE'
        ];

        return {
            CastReceiverContext: { getInstance: () => context },
            CastReceiverOptions: FakeData,
            events: {
                category: { CORE: [] },
                DetailedErrorCode: { LOAD_FAILED: 905 },
                EventType: Object.assign(
                    {},
                    ...events.map((type) => ({ [type]: type }))
                )
            },
            LoggerLevel: {},
            messages: {
                Command: {},
                GenericMediaMetadata: FakeData,
                HlsSegmentFormat: {},
                HlsVideoSegmentFormat: {},
                Image: FakeData,
                LoadRequestData: FakeData,
                MediaInformation: FakeData,
                MovieMediaMetadata: FakeData,
                MusicTrackMediaMetadata: FakeData,
                PlayerState: {
                    BUFFERING: 'BUFFERING',
                    IDLE: 'IDLE',
                    PAUSED: 'PAUSED',
                    PLAYING: 'PLAYING'
                },
                StreamType: {},
                Track: FakeData,
                TrackType: {},
                TvShowMediaMetadata: FakeData
            },
            PlaybackConfig: FakeData,
            ShakaVariant: {},
            system: {
                DeviceCapabilities: { DISPLAY_SUPPORTED: 'display_supported' },
                EventType: {
                    READY: 'READY',
                    SHUTDOWN: 'SHUTDOWN',
                    SYSTEM_VOLUME_CHANGED: 'SYSTEM_VOLUME_CHANGED'
                }
            },
            ui: {
                Controls: {
                    getInstance: () => ({
                        assignButton: vi.fn(),
                        clearDefaultSlotAssignments: vi.fn()
                    })
                },
                ControlsButton: {},
                ControlsSlot: {}
            }
        };
    }
}

/**
 * Start the whole app with a fake player, page and server. The menus of discs
 * and the SDK have to be mocked before.
 * @param options - what kind of device and build it is
 * @param options.hasScreen - whether the device can show pictures
 * @param options.isProduction - whether it is not a development build
 * @param options.isRemoteControl - whether another device plays
 * @returns the app
 */
export async function startReceiver({
    hasScreen = true,
    isProduction = false,
    isRemoteControl = false
} = {}): Promise<FakeReceiver> {
    const receiver = new FakeReceiver();

    for (const method of ['debug', 'error', 'log'] as const) {
        vi.spyOn(console, method).mockReturnValue(undefined);
    }

    vi.useFakeTimers();
    vi.stubEnv('PROD', isProduction);
    menus.length = 0;
    resetServer();
    receiver.install(hasScreen, isRemoteControl);
    // The app keeps its state in modules.
    vi.resetModules();
    await import('../../maincontroller');

    return receiver;
}

/**
 * Clean up after startReceiver
 */
export function removeReceiver(): void {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
}
