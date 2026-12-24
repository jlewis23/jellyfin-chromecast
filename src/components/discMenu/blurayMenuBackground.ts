import type { Api } from '@jellyfin/sdk';
import type {
    BaseItemDto,
    TranscodingProfile
} from '@jellyfin/sdk/lib/generated-client';
import { getMediaInfoApi } from '@jellyfin/sdk/lib/utils/api';
import type Hls from 'hls.js';
import hlsWorkerUrl from 'hls.js/dist/hls.worker.js?url';
import { ticksToSeconds } from '../../helpers';
import { getDeviceProfile } from '../deviceprofileBuilder';
import { getMaxBitrate } from '../maincontroller';
import { PlaybackManager } from '../playbackManager';
import type { BlurayMenuVideo } from './blurayMenuMessages';
import { sendRequest } from './discMenuApi';

/**
 * How often to go on after an error that stopped the video. hls.js tries a few
 * times by itself before each.
 */
const MAX_RECOVERIES = 3;

/** Every device plays this. */
const TRANSCODING_PROFILE: TranscodingProfile = {
    AudioCodec: 'aac',
    Container: 'ts',
    Context: 'Streaming',
    MaxAudioChannels: '2',
    MinSegments: 1,
    Protocol: 'hls',
    Type: 'Video',
    VideoCodec: 'h264'
};

/**
 * Plays the videos that are part of a Blu-ray menu, such as its moving
 * background and music. The Cast player isn't used for them, because it would
 * show its controls over the menu, and tell senders and server about them.
 */
export class BlurayMenuBackground {
    // Not in the page before the Cast player has started, since that takes the
    // first video element it finds.
    readonly element = document.createElement('video');
    private readonly api: Api;
    private readonly item: BaseItemDto;
    private readonly onSettled: () => void;
    private hls: Hls | undefined;
    private playSessionId: string | null | undefined;
    private recoveries = 0;
    private video: BlurayMenuVideo | undefined;

    /**
     * Create the video element
     * @param api - connection to the server
     * @param item - the disc's item
     * @param onSettled - called when there is nothing to wait for: the video
     * plays, or has trouble
     */
    constructor(api: Api, item: BaseItemDto, onSettled: () => void) {
        this.api = api;
        this.item = item;
        this.onSettled = onSettled;

        this.element.addEventListener('playing', onSettled);
        this.element.addEventListener('error', () => {
            const error = this.element.error;

            // Going on to another video can count as an error, too.
            if (error && error.code !== error.MEDIA_ERR_ABORTED) {
                this.recover(true);
            }
        });
        this.element.addEventListener('ended', () => {
            if (this.video?.LoopPositionTicks != null) {
                this.element.currentTime = ticksToSeconds(
                    this.video.LoopPositionTicks
                );
                this.start();
            }
        });
    }

    /**
     * Play a video instead of the current one
     * @param video - the video
     */
    async play(video: BlurayMenuVideo): Promise<void> {
        const startPosition = ticksToSeconds(video.StartPositionTicks);

        if (
            this.playSessionId &&
            this.video?.MediaSourceId === video.MediaSourceId
        ) {
            this.video = video;
            this.element.currentTime = startPosition;
            await this.start();

            return;
        }

        this.stop();
        this.video = video;

        // Most devices can only decode one video at a time.
        await PlaybackManager.waitUntilIdle();

        const maxBitrate = await getMaxBitrate();
        const response = await getMediaInfoApi(this.api).getPostedPlaybackInfo({
            itemId: this.item.Id ?? '',
            playbackInfoDto: {
                DeviceProfile: {
                    // What the device can decode
                    CodecProfiles: getDeviceProfile(maxBitrate).CodecProfiles,
                    TranscodingProfiles: [TRANSCODING_PROFILE]
                },
                MaxStreamingBitrate: maxBitrate,
                MediaSourceId: video.MediaSourceId,
                StartTimeTicks: video.StartPositionTicks,
                SubtitleStreamIndex: -1
            }
        });
        const url = response.data.MediaSources?.find(
            (source) => source.Id === video.MediaSourceId
        )?.TranscodingUrl;

        if (!url) {
            throw new Error(
                `The server can't play media source ${video.MediaSourceId}`
            );
        }

        const { default: HlsPlayer } = await import('hls.js/light');

        if (this.video !== video) {
            // The menu went on to another one meanwhile, or to a title.
            return;
        }

        // Without support, hls.js does nothing, and doesn't report an error.
        if (!HlsPlayer.isSupported()) {
            throw new Error('This device has no support for HLS');
        }

        this.playSessionId = response.data.PlaySessionId;
        this.recoveries = 0;
        this.hls = new HlsPlayer({
            manifestLoadingTimeOut: 20000,
            startPosition,
            // Without a worker, preparing the video would hold up the menu.
            workerPath: hlsWorkerUrl
        });
        this.hls.on(
            HlsPlayer.Events.ERROR,
            (_event, { details, fatal, type }) => {
                console.warn(
                    'The menu background has an error',
                    details,
                    fatal
                );

                if (fatal) {
                    this.recover(type === HlsPlayer.ErrorTypes.MEDIA_ERROR);
                } else {
                    // The viewer can use the menu while hls.js tries again.
                    this.onSettled();
                }
            }
        );
        this.hls.loadSource(this.api.getUri(url));
        this.hls.attachMedia(this.element);
        await this.start();
    }

    /**
     * Stop the video and the server's work on it, and give the decoder back
     */
    stop(): void {
        this.video = undefined;
        this.hls?.destroy();
        this.hls = undefined;
        this.element.removeAttribute('src');
        this.element.load();

        if (this.playSessionId) {
            this.stopEncoding(this.playSessionId);
            this.playSessionId = undefined;
        }
    }

    private async stopEncoding(playSessionId: string): Promise<void> {
        try {
            await sendRequest(this.api, 'DELETE', 'Videos/ActiveEncodings', {
                deviceId: this.api.deviceInfo.id,
                playSessionId
            });
        } catch (err) {
            console.debug('Failed to stop the encoding of the video', err);
        }
    }

    /**
     * Go on after an error that stopped the video, if possible. The menu works
     * without it, too.
     * @param isMediaError - whether the device couldn't play it, rather than
     * that it didn't arrive
     */
    private recover(isMediaError: boolean): void {
        this.onSettled();

        if (!this.hls || !this.video) {
            return;
        }

        this.recoveries++;

        if (this.recoveries > MAX_RECOVERIES) {
            console.error('Gave up on the background of the menu');
            this.stop();
        } else if (isMediaError) {
            this.hls.recoverMediaError();
            this.start();
        } else {
            // Without a position, a video that has yet to start would do so at
            // its very beginning.
            this.hls.startLoad(
                this.element.currentTime ||
                    ticksToSeconds(this.video.StartPositionTicks)
            );
        }
    }

    private async start(): Promise<void> {
        try {
            await this.element.play();
        } catch (err) {
            if ((err as DOMException).name !== 'NotAllowedError') {
                // Another video took its place, or it can't be played, which
                // the element reports.
                return;
            }

            // Browsers may only allow sound after a click on the page.
            this.element.muted = true;

            try {
                await this.element.play();
            } catch {
                this.onSettled();
            }
        }
    }
}
