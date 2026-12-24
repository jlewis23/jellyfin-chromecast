import { vi } from 'vitest';
import { wait } from '../../discMenu/wait';

export type Listener = (event: Record<string, unknown>) => void;

interface FakeMedia {
    customData?: { mediaSourceId: string };
}

/**
 * As much of the player of the Cast framework as the app uses. Its events come
 * in the order in which the real player was seen to send them.
 */
export class FakePlayer {
    media: FakeMedia | null = null;
    state = 'IDLE';
    /** How long it takes to stop, in milliseconds. */
    stopTime = 10;
    time = 0;
    private isLoading = false;
    // What it is told while a video loads has to wait until that has loaded.
    private isStopQueued = false;
    readonly load = vi.fn(
        async (request: {
            currentTime?: number;
            media: FakeMedia;
        }): Promise<void> => {
            // The app goes on before the player begins.
            await wait(1);

            const isReplacing = !!this.media;

            if (isReplacing) {
                this.finish(this.isLoading ? 'ERROR' : 'INTERRUPTED');
            }

            this.media = request.media;
            this.isLoading = true;
            this.state = 'BUFFERING';
            this.emit('PLAYER_LOADING');

            if (isReplacing) {
                // The browser only lets go of the video before now.
                this.emit('ABORT');
            }
        }
    );
    readonly pause = vi.fn((): void => {
        this.state = 'PAUSED';
        this.emit('PAUSE');
    });
    readonly play = vi.fn();
    readonly seek = vi.fn();
    readonly stop = vi.fn(async (): Promise<void> => {
        const media = this.media;

        if (this.isLoading) {
            this.isStopQueued = true;

            return;
        }

        await wait(this.stopTime);

        if (media && media === this.media) {
            this.finish('STOPPED');
        }
    });
    private readonly listeners: Record<string, Listener[] | undefined> = {};

    addEventListener(types: string | string[], listener: Listener): void {
        for (const type of Array.isArray(types) ? types : [types]) {
            this.listeners[type] = [...(this.listeners[type] ?? []), listener];
        }
    }

    getCurrentTimeSec(): number {
        return this.time;
    }

    getMediaInformation(): FakeMedia | null {
        return this.media;
    }

    getPlayerState(): string {
        return this.state;
    }

    getTextTracksManager(): Record<string, () => null> {
        return { getTrackById: () => null, setActiveByIds: () => null };
    }

    setMediaInformation(): void {
        // The app only repeats what it has loaded.
    }

    emit(type: string, details: Record<string, unknown> = {}): void {
        for (const listener of this.listeners[type] ?? []) {
            listener({ ...details, type });
        }
    }

    /**
     * Begin to play what was loaded
     * @param time - position in seconds
     */
    async start(time = 0): Promise<void> {
        this.isLoading = false;
        this.state = 'PLAYING';
        this.time = time;
        this.emit('PLAYER_LOAD_COMPLETE');

        if (this.isStopQueued) {
            this.finish('STOPPED');

            return;
        }

        this.emit('PLAY');
        this.emit('PLAYING');
        this.emit('TIME_UPDATE');
        // The app shows the video a moment later.
        await vi.advanceTimersByTimeAsync(20);
    }

    /**
     * Play up to a position
     * @param time - position in seconds
     */
    playTo(time: number): void {
        this.time = time;
        this.emit('TIME_UPDATE');
    }

    /**
     * Play to the end
     * @param events - the events that tell about it
     */
    end(events = ['PAUSE', 'ENDED', 'MEDIA_FINISHED']): void {
        this.finish('END_OF_STREAM', events);
    }

    /**
     * Give up on a video that can't be loaded
     */
    fail(): void {
        this.time = 0;
        this.emit('ABORT');
        this.emit('ERROR', { detailedErrorCode: 310 });
        this.emit('ERROR', { detailedErrorCode: 905 });
        this.finish('ERROR');
    }

    /**
     * Stop, and forget the video
     * @param endedReason - why
     * @param events - the events that tell about it
     */
    finish(endedReason: string, events = ['MEDIA_FINISHED']): void {
        const currentMediaTime = this.time;

        this.isLoading = false;
        this.isStopQueued = false;
        this.media = null;
        this.state = 'IDLE';
        this.time = 0;

        for (const type of events) {
            this.emit(type, { currentMediaTime, endedReason });
        }
    }
}
