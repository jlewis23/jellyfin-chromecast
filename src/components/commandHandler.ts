import { getReportingParams, TicksPerSecond } from '../helpers';
import type {
    DataMessage,
    DiscMenuRequest,
    DisplayRequest,
    PlayRequest,
    SeekRequest,
    SetIndexRequest,
    SetRepeatModeRequest,
    SupportedCommands
} from '../types/global';
import { AppStatus } from '../types/appStatus';
import {
    translateItems,
    shuffle,
    instantMix,
    setAudioStreamIndex,
    setSubtitleStreamIndex,
    seek
} from './maincontroller';
import { reportPlaybackProgress } from './jellyfinActions';
import { PlaybackManager } from './playbackManager';
import { DocumentManager } from './documentManager';
import { DiscMenuController } from './discMenu/discMenuController';

// eslint-disable-next-line @typescript-eslint/no-extraneous-class
export abstract class CommandHandler {
    private static playerManager: framework.PlayerManager;
    private static supportedCommands: SupportedCommands = {
        DisplayContent: CommandHandler.displayContentHandler,
        Identify: CommandHandler.IdentifyHandler,
        InstantMix: CommandHandler.instantMixHandler,
        MoveDown: () => DiscMenuController.press('Down'),
        MoveLeft: () => DiscMenuController.press('Left'),
        MoveRight: () => DiscMenuController.press('Right'),
        MoveUp: () => DiscMenuController.press('Up'),
        Mute: CommandHandler.MuteHandler,
        NextTrack: CommandHandler.nextTrackHandler,
        Pause: CommandHandler.PauseHandler,
        PlayLast: CommandHandler.playLastHandler,
        PlayNext: CommandHandler.playNextHandler,
        PlayNow: CommandHandler.playNowHandler,
        PlayPause: CommandHandler.PlayPauseHandler,
        PreviousTrack: CommandHandler.previousTrackHandler,
        Seek: CommandHandler.SeekHandler,
        Select: () => DiscMenuController.press('Enter'),
        SetAudioStreamIndex: CommandHandler.setAudioStreamIndexHandler,
        SetRepeatMode: CommandHandler.SetRepeatModeHandler,
        SetSubtitleStreamIndex: CommandHandler.setSubtitleStreamIndexHandler,
        SetVolume: CommandHandler.SetVolumeHandler,
        ShowDiscMenu: CommandHandler.showDiscMenuHandler,
        Shuffle: CommandHandler.shuffleHandler,
        Stop: CommandHandler.StopHandler,
        ToggleMute: CommandHandler.ToggleMuteHandler,
        Unmute: CommandHandler.MuteHandler,
        Unpause: CommandHandler.UnpauseHandler,
        VolumeDown: CommandHandler.VolumeDownHandler,
        VolumeUp: CommandHandler.VolumeUpHandler
    };

    // These are about the video in the player. The menu of a disc has none.
    private static videoCommands = new Set([
        'Pause',
        'PlayPause',
        'Seek',
        'SetAudioStreamIndex',
        'SetSubtitleStreamIndex',
        'Unpause'
    ]);

    static configure(playerManager: framework.PlayerManager): void {
        this.playerManager = playerManager;
    }

    static playNextHandler(data: DataMessage): void {
        translateItems(data, data.options as PlayRequest, data.command);
    }

    static playNowHandler(data: DataMessage): void {
        DiscMenuController.close();
        translateItems(data, data.options as PlayRequest, data.command);
    }

    static playLastHandler(data: DataMessage): void {
        translateItems(data, data.options as PlayRequest, data.command);
    }

    static shuffleHandler(data: DataMessage): void {
        DiscMenuController.close();
        shuffle(
            data,
            data.options as PlayRequest,
            (data.options as PlayRequest).items[0]
        );
    }

    static instantMixHandler(data: DataMessage): void {
        DiscMenuController.close();
        instantMix(
            data,
            data.options as PlayRequest,
            (data.options as PlayRequest).items[0]
        );
    }

    static displayContentHandler(data: DataMessage): void {
        if (PlaybackManager.isIdle() && !DiscMenuController.isOpen()) {
            DocumentManager.showItemId((data.options as DisplayRequest).ItemId);
        }
    }

    static showDiscMenuHandler(data: DataMessage): void {
        DiscMenuController.open(data.options as DiscMenuRequest);
    }

    static nextTrackHandler(): void {
        if (DiscMenuController.isOpen()) {
            DiscMenuController.playQueue();
        } else if (PlaybackManager.hasNextItem()) {
            PlaybackManager.playNextItem(true);
        }
    }

    static previousTrackHandler(): void {
        if (PlaybackManager.hasPrevItem()) {
            PlaybackManager.playPreviousItem();
        }
    }

    static setAudioStreamIndexHandler(data: DataMessage): void {
        setAudioStreamIndex(
            PlaybackManager.playbackState,
            (data.options as SetIndexRequest).index
        );
    }

    static setSubtitleStreamIndexHandler(data: DataMessage): void {
        setSubtitleStreamIndex(
            PlaybackManager.playbackState,
            (data.options as SetIndexRequest).index
        );
    }

    // VolumeUp, VolumeDown and ToggleMute commands seem to be handled on the sender in the current implementation.
    // From what I can tell there's no convenient way for the receiver to get its own volume.
    // We should probably remove these commands in the future.
    static VolumeUpHandler(): void {
        console.log('VolumeUp handler not implemented');
    }

    static VolumeDownHandler(): void {
        console.log('VolumeDown handler not implemented');
    }

    static ToggleMuteHandler(): void {
        console.log('ToggleMute handler not implemented');
    }

    static SetVolumeHandler(): void {
        // This is now implemented on the sender
        console.log('SetVolume handler not implemented');
    }

    static IdentifyHandler(): void {
        if (!PlaybackManager.isPlaying()) {
            // The menu of a disc stays, and so does a title that it loads.
            if (!DiscMenuController.isOpen()) {
                if (!PlaybackManager.isBuffering()) {
                    DocumentManager.setAppStatus(AppStatus.Waiting);
                }

                DocumentManager.startBackdropInterval();
            }
        } else {
            // When a client connects send back the initial device state (volume etc) via a playbackstop message
            reportPlaybackProgress(
                PlaybackManager.playbackState,
                getReportingParams(PlaybackManager.playbackState),
                true,
                'playbackstop'
            );
        }

        DiscMenuController.report();
    }

    static SeekHandler(data: DataMessage): void {
        seek(
            PlaybackManager.playbackState,
            (data.options as SeekRequest).position * TicksPerSecond
        );
    }

    static MuteHandler(): void {
        // CommandHandler is now implemented on the sender
        console.log('Mute handler not implemented');
    }

    static UnmuteHandler(): void {
        // CommandHandler is now implemented on the sender
        console.log('Unmute handler not implemented');
    }

    static StopHandler(): void {
        if (!DiscMenuController.stop()) {
            this.playerManager.stop();
        }
    }

    static PlayPauseHandler(): void {
        if (
            this.playerManager.getPlayerState() ===
            cast.framework.messages.PlayerState.PAUSED
        ) {
            this.playerManager.play();
        } else {
            this.playerManager.pause();
        }
    }

    static PauseHandler(): void {
        this.playerManager.pause();
    }

    static SetRepeatModeHandler(data: DataMessage): void {
        window.repeatMode = (data.options as SetRepeatModeRequest).RepeatMode;
        window.reportEventType = 'repeatmodechange';
    }

    static UnpauseHandler(): void {
        this.playerManager.play();
    }

    // We should avoid using a defaulthandler that has a purpose other than informing the dev/user
    // Currently all unhandled commands will be treated as play commands.
    static defaultHandler(data: DataMessage): void {
        const options = data.options as PlayRequest;

        // The menu of a disc stays if there is nothing to play.
        if (options.items?.length) {
            DiscMenuController.close();
            translateItems(data, options, 'play');
        }
    }

    static processMessage(data: DataMessage, command: string): void {
        const commandHandler = this.supportedCommands[command];

        if (
            DiscMenuController.isWaitingForTitle() &&
            this.videoCommands.has(command)
        ) {
            console.log(`Ignoring command "${command}" in the menu of a disc`);

            return;
        }

        if (typeof commandHandler === 'function') {
            console.debug(
                `Command "${command}" received. Identified handler, calling identified handler.`
            );
            commandHandler.bind(this)(data);
        } else {
            console.log(
                `Command "${command}" received. Could not identify handler, calling default handler.`
            );
            this.defaultHandler(data);
        }
    }
}
