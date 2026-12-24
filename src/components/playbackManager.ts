import type {
    BaseItemDto,
    MediaSourceInfo,
    PlaybackInfoResponse,
    PlayMethod
} from '@jellyfin/sdk/lib/generated-client';
import { RepeatMode } from '@jellyfin/sdk/lib/generated-client';
import { AppStatus } from '../types/appStatus';
import {
    broadcastConnectionErrorMessage,
    createStreamInfo,
    ticksToSeconds
} from '../helpers';
import { DocumentManager } from './documentManager';
import { getDeviceProfile } from './deviceprofileBuilder';
import { DiscMenuController } from './discMenu/discMenuController';
import { wait } from './discMenu/wait';
import {
    getPlaybackInfo,
    getLiveStream,
    load,
    stopPingInterval
} from './jellyfinActions';
import {
    onStopPlayerBeforePlaybackDone,
    getMaxBitrate,
    getOptimalMediaSource,
    showPlaybackInfoErrorMessage,
    checkDirectPlay,
    createMediaInformation
} from './maincontroller';
import type { ItemIndex, PlayRequest } from '~/types/global';

export interface PlaybackState {
    startPositionTicks: number;
    mediaType: string | null | undefined;
    itemId: string | undefined;

    audioStreamIndex: number | null;
    subtitleStreamIndex: number | null;
    mediaSource: MediaSourceInfo | null;
    mediaSourceId: string | null;
    PlaybackMediaSource: MediaSourceInfo | null;

    playMethod: PlayMethod | undefined;
    canSeek: boolean;
    isChangingStream: boolean;
    playNextItemBool: boolean;

    // Whether this is a title that the menu of a disc started
    isDiscTitle: boolean;

    item: BaseItemDto | null;
    liveStreamId: string | null;
    playSessionId: string;

    runtimeTicks: number | null;
}

// eslint-disable-next-line @typescript-eslint/no-extraneous-class
export abstract class PlaybackManager {
    private static playerManager: framework.PlayerManager;
    private static activePlaylist: BaseItemDto[];
    private static activePlaylistIndex: number;
    private static isLoadPending = false;

    static playbackState: PlaybackState = {
        audioStreamIndex: null,
        canSeek: false,
        isChangingStream: false,
        isDiscTitle: false,
        item: null,
        itemId: '',
        liveStreamId: '',
        mediaSource: null,
        mediaSourceId: '',
        mediaType: '',
        PlaybackMediaSource: null,
        playMethod: undefined,
        playNextItemBool: true,
        playSessionId: '',
        runtimeTicks: 0,
        startPositionTicks: 0,
        subtitleStreamIndex: null
    };

    static setPlayerManager(playerManager: framework.PlayerManager): void {
        // Parameters
        this.playerManager = playerManager;
        this.resetPlaylist();
    }

    /* This is used to check if we can switch to
     * some other info overlay.
     *
     * Returns true when playing or paused.
     * (before: true only when playing)
     */
    static isPlaying(): boolean {
        return (
            this.playerManager.getPlayerState() ===
                cast.framework.messages.PlayerState.PLAYING ||
            this.playerManager.getPlayerState() ===
                cast.framework.messages.PlayerState.PAUSED
        );
    }

    static isBuffering(): boolean {
        return (
            this.playerManager.getPlayerState() ===
            cast.framework.messages.PlayerState.BUFFERING
        );
    }

    static isIdle(): boolean {
        return (
            this.playerManager.getPlayerState() ===
            cast.framework.messages.PlayerState.IDLE
        );
    }

    /**
     * Check whether the player has yet to get to what it was given last. Until
     * then, it can still tell about the end of the video before.
     * @returns `true` if so
     */
    static isWaitingForPlayer(): boolean {
        return this.isLoadPending;
    }

    /**
     * Take note that the player has got to what it was given last
     */
    static onPlayerLoading(): void {
        this.isLoadPending = false;
    }

    /**
     * Wait until the player has stopped, which takes it a moment. If it still
     * loads a video, it only stops after that.
     * @returns promise that resolves then, or after 15 seconds at the latest
     */
    static async waitUntilIdle(): Promise<void> {
        for (let i = 0; i < 150 && !this.isIdle(); i++) {
            await wait(100);
        }
    }

    // Tells whether something was given to the player to play.
    static async playFromOptions(options: PlayRequest): Promise<boolean> {
        const firstItem = options.items[0];

        if (options.startPositionTicks || firstItem.MediaType !== 'Video') {
            return this.playFromOptionsInternal(options);
        }

        return this.playFromOptionsInternal(options);
    }

    private static playFromOptionsInternal(
        options: PlayRequest
    ): Promise<boolean> {
        // The menu of a disc has already stopped what was there before.
        const stopPlayer =
            !options.isDiscTitle &&
            this.activePlaylist &&
            this.activePlaylist.length > 0;

        // What was queued since the menu opened comes after the disc.
        this.activePlaylist = options.isDiscTitle
            ? [...options.items, ...this.activePlaylist]
            : options.items;
        this.activePlaylistIndex = options.startIndex ?? 0;

        console.log('Loaded new playlist:', this.activePlaylist);

        // When starting playback initially, don't use
        // the next item facility.
        return this.playItem(options, stopPlayer);
    }

    // add item to playlist
    static enqueue(item: BaseItemDto): void {
        this.activePlaylist.push(item);
    }

    static resetPlaylist(): void {
        this.activePlaylistIndex = -1;
        this.activePlaylist = [];
    }

    /**
     * Forget the current item and those before it, but not what comes next
     */
    static forgetCurrentItem(): void {
        this.activePlaylist = this.activePlaylist.slice(
            this.activePlaylistIndex + 1
        );
        this.activePlaylistIndex = -1;
    }

    // If there are items in the queue after the current one
    static hasNextItem(): boolean {
        return this.activePlaylistIndex < this.activePlaylist.length - 1;
    }

    // If there are items in the queue before the current one
    static hasPrevItem(): boolean {
        return this.activePlaylistIndex > 0;
    }

    static playNextItem(stopPlayer = false): boolean {
        const nextItemInfo = this.getNextPlaybackItemInfo();

        if (nextItemInfo) {
            this.activePlaylistIndex = nextItemInfo.index;
            this.playItem({ items: [] }, stopPlayer);

            return true;
        }

        return false;
    }

    static playPreviousItem(): boolean {
        if (this.activePlaylist && this.activePlaylistIndex > 0) {
            this.activePlaylistIndex--;
            this.playItem({ items: [] }, true);

            return true;
        }

        return false;
    }

    // play item from playlist
    private static async playItem(
        options: PlayRequest,
        stopPlayer = false
    ): Promise<boolean> {
        if (stopPlayer) {
            this.stop();
        }

        const item = this.activePlaylist[this.activePlaylistIndex];

        console.log(`Playing index ${this.activePlaylistIndex}`, item);

        return await onStopPlayerBeforePlaybackDone(item, options);
    }

    // Would set private, but some refactorings need to happen first.
    // Tells whether something was given to the player to play.
    static async playItemInternal(
        item: BaseItemDto,
        options: PlayRequest
    ): Promise<boolean> {
        const hasDiscMenuChanged = DiscMenuController.watch();

        DocumentManager.setAppStatus(AppStatus.Loading);

        const maxBitrate = await getMaxBitrate();
        const deviceProfile = getDeviceProfile(maxBitrate);
        let playbackInfo: PlaybackInfoResponse = {};

        try {
            playbackInfo = await getPlaybackInfo(
                item,
                maxBitrate,
                deviceProfile,
                options.startPositionTicks ?? null,
                options.mediaSourceId ?? null,
                options.audioStreamIndex ?? null,
                options.subtitleStreamIndex ?? null,
                options.liveStreamId
            );
        } catch {
            if (!hasDiscMenuChanged()) {
                broadcastConnectionErrorMessage();
            }
        }

        if (hasDiscMenuChanged()) {
            return false;
        }

        if (playbackInfo.ErrorCode) {
            showPlaybackInfoErrorMessage(playbackInfo.ErrorCode);

            return false;
        }

        const mediaSource = getOptimalMediaSource(
            playbackInfo.MediaSources ?? []
        );

        if (!mediaSource) {
            showPlaybackInfoErrorMessage('NoCompatibleStream');

            return false;
        }

        let itemToPlay = mediaSource;

        if (mediaSource.RequiresOpening && playbackInfo.PlaySessionId) {
            const openLiveStreamResult = await getLiveStream(
                item,
                playbackInfo.PlaySessionId,
                maxBitrate,
                deviceProfile,
                options.startPositionTicks ?? null,
                mediaSource,
                null,
                null
            );

            if (openLiveStreamResult.MediaSource) {
                checkDirectPlay(openLiveStreamResult.MediaSource);
                itemToPlay = openLiveStreamResult.MediaSource;
            }
        }

        if (!playbackInfo.PlaySessionId || hasDiscMenuChanged()) {
            return false;
        }

        this.playMediaSource(
            playbackInfo.PlaySessionId,
            item,
            itemToPlay,
            options
        );

        return true;
    }

    private static playMediaSource(
        playSessionId: string,
        item: BaseItemDto,
        mediaSource: MediaSourceInfo,
        options: PlayRequest
    ): void {
        DocumentManager.setAppStatus(AppStatus.Loading);

        const streamInfo = createStreamInfo(
            item,
            mediaSource,
            options.startPositionTicks ?? null
        );

        const mediaInfo = createMediaInformation(
            playSessionId,
            item,
            streamInfo
        );
        const loadRequestData = new cast.framework.messages.LoadRequestData();

        loadRequestData.media = mediaInfo;
        loadRequestData.autoplay = true;

        const startPositionTicks =
            mediaInfo.customData?.startPositionTicks ?? -1;

        // If we should seek at the start, translate it
        // to seconds and give it to loadRequestData :)
        if (startPositionTicks > 0) {
            loadRequestData.currentTime = ticksToSeconds(startPositionTicks);
        }

        const isChangingStream = this.playbackState.isChangingStream;

        if (mediaInfo.customData) {
            load(mediaInfo.customData, item);
        }

        this.playbackState.isChangingStream = isChangingStream;
        this.playbackState.isDiscTitle = options.isDiscTitle ?? false;

        if (options.isDiscTitle) {
            DiscMenuController.onTitleLoad(options.startPositionTicks ?? 0);
        }

        this.isLoadPending = true;
        this.playerManager.load(loadRequestData);

        this.playbackState.PlaybackMediaSource = mediaSource;

        console.log(`setting src to ${streamInfo.url}`);
        this.playbackState.mediaSource = mediaSource;

        DocumentManager.setPlayerBackdrop(item);

        this.playbackState.audioStreamIndex = streamInfo.audioStreamIndex;
        this.playbackState.subtitleStreamIndex = streamInfo.subtitleStreamIndex;

        // We use false as we do not want to broadcast the new status yet
        // we will broadcast manually when the media has been loaded, this
        // is to be sure the duration has been updated in the media element
        this.playerManager.setMediaInformation(mediaInfo, false);
    }

    /**
     * stop playback, as requested by the client
     */
    static stop(): void {
        this.playerManager.stop();
        // onStop will be called when playback comes to a halt.
    }

    /**
     * Called when media stops playing.
     * TODO avoid doing this between tracks in a playlist
     */
    static onStop(): void {
        // The menu of a disc goes on by itself.
        if (DiscMenuController.isOpen()) {
            return;
        }

        if (this.getNextPlaybackItemInfo()) {
            this.playbackState.playNextItemBool = true;
        } else {
            this.playbackState.playNextItemBool = false;

            DocumentManager.setAppStatus(AppStatus.Waiting);

            stopPingInterval();

            DocumentManager.startBackdropInterval();
        }
    }

    /**
     * Get information about the next item to play from window.playlist
     * @returns item and index, or null to end playback
     */
    static getNextPlaybackItemInfo(): ItemIndex | null {
        // What comes after a title is up to the disc, whatever the repeat mode
        // is. The queue goes on when the disc is done.
        if (this.activePlaylist.length < 1 || DiscMenuController.isOpen()) {
            return null;
        }

        let newIndex: number;

        if (this.activePlaylistIndex < 0) {
            // negative = play the first item
            newIndex = 0;
        } else {
            switch (window.repeatMode) {
                case RepeatMode.RepeatOne:
                    newIndex = this.activePlaylistIndex;
                    break;
                case RepeatMode.RepeatAll:
                    newIndex = this.activePlaylistIndex + 1;

                    if (newIndex >= this.activePlaylist.length) {
                        newIndex = 0;
                    }

                    break;
                default:
                    newIndex = this.activePlaylistIndex + 1;
                    break;
            }
        }

        if (newIndex < this.activePlaylist.length) {
            return {
                index: newIndex,
                item: this.activePlaylist[newIndex]
            };
        }

        return null;
    }

    /**
     * Attempt to clean the receiver state.
     */
    static resetPlaybackScope(): void {
        DocumentManager.setAppStatus(AppStatus.Waiting);

        this.playbackState.startPositionTicks = 0;
        DocumentManager.setWaitingBackdrop(null, null);
        this.playbackState.mediaType = '';
        this.playbackState.itemId = '';

        this.playbackState.audioStreamIndex = null;
        this.playbackState.subtitleStreamIndex = null;
        this.playbackState.mediaSource = null;
        this.playbackState.mediaSourceId = '';
        this.playbackState.PlaybackMediaSource = null;

        this.playbackState.playMethod = undefined;
        this.playbackState.canSeek = false;
        this.playbackState.isChangingStream = false;
        this.playbackState.playNextItemBool = true;

        this.playbackState.isDiscTitle = false;

        this.playbackState.item = null;
        this.playbackState.liveStreamId = '';
        this.playbackState.playSessionId = '';

        // Detail content
        DocumentManager.setLogo(null);
        DocumentManager.setDetailImage(null);
    }
}
