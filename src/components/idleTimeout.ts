import { DiscMenuController } from './discMenu/discMenuController';

// How long the app stays without a video, and with a paused one. These are the
// limits of the Cast framework.
const IDLE_LIMIT = 5 * 60 * 1000;
const PAUSE_LIMIT = 20 * 60 * 1000;

// How long the app stays after it has closed a menu, for the server and the
// senders to hear about it.
const CLOSE_LIMIT = 5 * 1000;

/**
 * Stops the app when nobody uses it.
 *
 * The Cast framework has a timer for that, and this one follows the same rules:
 * the same events of the player set it, and the limits are the same. But that
 * timer only knows about the player, which is idle in the menu of a disc. The
 * app would stop after five minutes, even while the viewer uses the menu. The
 * timer can't be set from here, it can only be turned off at the start.
 */
// eslint-disable-next-line @typescript-eslint/no-extraneous-class
export abstract class IdleTimeout {
    private static isRunning = false;
    // What the player did last. It doesn't count again if it repeats that.
    private static lastEvent: framework.events.EventType | undefined;
    private static timer: ReturnType<typeof setTimeout> | undefined;
    // The videos that a menu was kept open for since the viewer did something.
    private static readonly watchedVideos = new Set<string>();

    /**
     * Start the timer. Without that, the app stays until a sender stops it.
     */
    static start(): void {
        // This is a smart display that shows what a speaker plays. The player
        // has nothing to do here, so the framework doesn't start its timer.
        if (window.castReceiverContext.isRemoteControl?.()) {
            return;
        }

        const { EventType } = cast.framework.events;
        const { PAUSED } = cast.framework.messages.PlayerState;

        window.playerManager.addEventListener(
            [
                EventType.ERROR,
                EventType.MEDIA_FINISHED,
                EventType.PLAYER_LOADING
            ],
            (event) => this.onPlayerEvent(event.type, IDLE_LIMIT)
        );
        window.playerManager.addEventListener(EventType.PAUSE, () =>
            this.onPlayerEvent(EventType.PAUSE, PAUSE_LIMIT)
        );
        window.playerManager.addEventListener(
            EventType.PLAYER_LOAD_COMPLETE,
            () => {
                if (window.playerManager.getPlayerState() === PAUSED) {
                    this.onPlayerEvent(EventType.PAUSE, PAUSE_LIMIT);
                }
            }
        );
        window.playerManager.addEventListener(EventType.TIME_UPDATE, () =>
            this.onPlayerEvent(EventType.TIME_UPDATE, null)
        );

        this.isRunning = true;
        this.restart();
    }

    /**
     * Count from now on, because the menu of a disc was opened, used or closed.
     * An open menu has as much time as a paused video.
     */
    static restart(): void {
        if (this.isRunning) {
            this.lastEvent = undefined;
            this.watchedVideos.clear();
            this.setTimer(
                DiscMenuController.isWaitingForTitle()
                    ? PAUSE_LIMIT
                    : IDLE_LIMIT
            );
        }
    }

    private static onPlayerEvent(
        type: framework.events.EventType,
        limit: number | null
    ): void {
        // In a menu, only what the viewer does counts.
        if (
            type !== this.lastEvent &&
            !DiscMenuController.isWaitingForTitle()
        ) {
            this.lastEvent = type;
            this.setTimer(limit);
        }
    }

    private static setTimer(limit: number | null): void {
        clearTimeout(this.timer);

        if (limit !== null) {
            this.timer = setTimeout(() => this.onTimeout(), limit);
        }
    }

    private static onTimeout(): void {
        const video = DiscMenuController.getVideo();

        // The viewer may watch something that is part of the menu, such as an
        // episode, and needs time to choose the next after it. But menus can
        // also play the same over and over.
        if (
            video &&
            video.remainingTime > 0 &&
            !this.watchedVideos.has(video.id)
        ) {
            this.watchedVideos.add(video.id);
            this.setTimer(video.remainingTime + PAUSE_LIMIT);
        } else if (DiscMenuController.isOpen()) {
            DiscMenuController.close();
            this.setTimer(CLOSE_LIMIT);
        } else {
            window.castReceiverContext.stop();
        }
    }
}
