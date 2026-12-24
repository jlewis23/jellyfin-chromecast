import type { Api } from '@jellyfin/sdk';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { BlurayMenuBackground } from '../blurayMenuBackground';
import type { BlurayMenuVideo } from '../blurayMenuMessages';
import { defer } from '../../__tests__/fakes/defer';
import { FakeElement } from '../../__tests__/fakes/fakeElement';

interface FakeHls {
    attachMedia: ReturnType<typeof vi.fn>;
    config: Record<string, unknown>;
    destroy: ReturnType<typeof vi.fn>;
    fail: (type: string, fatal: boolean) => void;
    loadSource: ReturnType<typeof vi.fn>;
    recoverMediaError: ReturnType<typeof vi.fn>;
    startLoad: ReturnType<typeof vi.fn>;
}

const { getPostedPlaybackInfo, isSupported, players, waitUntilIdle } =
    vi.hoisted(() => ({
        getPostedPlaybackInfo: vi.fn(),
        isSupported: vi.fn(),
        players: [] as FakeHls[],
        waitUntilIdle: vi.fn()
    }));

vi.mock('@jellyfin/sdk/lib/utils/api', () => ({
    getMediaInfoApi: (): unknown => ({ getPostedPlaybackInfo })
}));
vi.mock('../../../helpers', () => ({
    ticksToSeconds: (ticks: number): number => ticks / 10000000
}));
vi.mock('../../deviceprofileBuilder', () => ({
    getDeviceProfile: (): unknown => ({
        CodecProfiles: [{ Codec: 'h264' }],
        DirectPlayProfiles: [{ Container: 'mkv' }]
    })
}));
vi.mock('../../maincontroller', () => ({
    getMaxBitrate: async (): Promise<number> => 1000
}));
vi.mock('../../playbackManager', () => ({
    PlaybackManager: { waitUntilIdle }
}));
vi.mock('hls.js/light', () => ({
    default: class {
        static readonly ErrorTypes = {
            MEDIA_ERROR: 'mediaError',
            NETWORK_ERROR: 'networkError'
        };
        static readonly Events = { ERROR: 'hlsError' };
        static readonly isSupported = isSupported;
        readonly attachMedia = vi.fn();
        readonly destroy = vi.fn();
        readonly loadSource = vi.fn();
        readonly recoverMediaError = vi.fn();
        readonly startLoad = vi.fn();
        fail: FakeHls['fail'] = vi.fn();

        constructor(readonly config: Record<string, unknown>) {
            players.push(this);
        }

        on(
            _event: string,
            listener: (event: string, data: unknown) => void
        ): void {
            this.fail = (type, fatal): void =>
                listener('hlsError', { details: 'details', fatal, type });
        }
    }
}));

class FakeVideoElement extends FakeElement {
    currentTime = 0;
    error: { code: number; MEDIA_ERR_ABORTED: number } | null = null;
    muted = false;
    readonly load = vi.fn();
    readonly play = vi.fn(async () => undefined);
    readonly removeAttribute = vi.fn();
}

describe('BlurayMenuBackground', () => {
    const video: BlurayMenuVideo = {
        IsTitle: false,
        MediaSourceId: 'menu',
        Number: 1,
        RunTimeTicks: 900000000,
        StartPositionTicks: 0
    };
    const request = vi.fn();
    const onSettled = vi.fn();
    let background: BlurayMenuBackground;
    let element: FakeVideoElement;

    beforeEach(async () => {
        players.length = 0;
        isSupported.mockReset().mockReturnValue(true);
        onSettled.mockReset();
        request.mockReset().mockResolvedValue({});
        waitUntilIdle.mockReset().mockResolvedValue(undefined);
        getPostedPlaybackInfo.mockReset().mockResolvedValue({
            data: {
                MediaSources: [
                    { Id: 'other', TranscodingUrl: '/other' },
                    { Id: 'menu', TranscodingUrl: '/video' }
                ],
                PlaySessionId: 'playSession'
            }
        });
        element = new FakeVideoElement();
        vi.stubGlobal('document', { createElement: () => element });
        background = new BlurayMenuBackground(
            {
                authorizationHeader: 'authorization',
                axiosInstance: { request },
                deviceInfo: { id: 'device' },
                getUri: (url: string, params?: Record<string, string>) =>
                    `${url}?${new URLSearchParams(params)}`
            } as unknown as Api,
            { Id: 'item' },
            onSettled
        );
        await background.play(video);
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    test('should play what every device can play', () => {
        expect(getPostedPlaybackInfo).toHaveBeenCalledExactlyOnceWith({
            itemId: 'item',
            playbackInfoDto: {
                DeviceProfile: {
                    CodecProfiles: [{ Codec: 'h264' }],
                    TranscodingProfiles: [
                        expect.objectContaining({
                            AudioCodec: 'aac',
                            Protocol: 'hls',
                            VideoCodec: 'h264'
                        })
                    ]
                },
                MaxStreamingBitrate: 1000,
                MediaSourceId: 'menu',
                StartTimeTicks: 0,
                SubtitleStreamIndex: -1
            }
        });
        expect(players[0].loadSource).toHaveBeenCalledWith('/video?');
        expect(players[0].attachMedia).toHaveBeenCalledWith(element);
        expect(players[0].config).toMatchObject({
            startPosition: 0,
            workerPath: expect.stringContaining('hls.worker')
        });
        expect(element.play).toHaveBeenCalledTimes(1);
    });

    test('should tell when it plays', () => {
        expect(onSettled).not.toHaveBeenCalled();
        element.dispatchEvent(new Event('playing'));
        expect(onSettled).toHaveBeenCalledTimes(1);
    });

    test('should leave the decoder to the player until that stops', async () => {
        const stop = defer<unknown>();

        waitUntilIdle.mockReturnValueOnce(stop.promise);
        background.stop();

        const start = background.play(video);

        await new Promise((resolve) => {
            setTimeout(resolve);
        });
        expect(players).toHaveLength(1);

        stop.resolve(undefined);
        await start;
        expect(players).toHaveLength(2);
    });

    test('should not start after it was stopped', async () => {
        background.stop();

        const start = background.play(video);

        background.stop();
        await start;

        expect(players).toHaveLength(1);
    });

    test('should stop the last video for the next one', async () => {
        await background.play({ ...video, MediaSourceId: 'other' });

        expect(players[0].destroy).toHaveBeenCalledTimes(1);
        expect(request).toHaveBeenCalledTimes(1);
        expect(players[1].loadSource).toHaveBeenCalledWith('/other?');
    });

    test('should start elsewhere in a video that has yet to load', async () => {
        background.stop();
        await Promise.all([
            background.play(video),
            background.play({ ...video, StartPositionTicks: 50000000 })
        ]);

        expect(players).toHaveLength(2);
        expect(players[1].config.startPosition).toBe(5);
    });

    test('should go back to the start of the same video', async () => {
        await background.play({
            ...video,
            Number: 2,
            StartPositionTicks: 50000000
        });

        expect(players).toHaveLength(1);
        expect(element.currentTime).toBe(5);
        expect(element.play).toHaveBeenCalledTimes(2);
    });

    test.each([
        [0, 0],
        [70000000, 7]
    ])(
        'should loop if the disc wants that (%i)',
        async (loopPositionTicks, position) => {
            element.currentTime = 90;
            element.dispatchEvent(new Event('ended'));
            expect(element.play).toHaveBeenCalledTimes(1);

            await background.play({
                ...video,
                LoopPositionTicks: loopPositionTicks
            });
            element.currentTime = 90;
            element.play.mockClear();
            element.dispatchEvent(new Event('ended'));

            expect(element.currentTime).toBe(position);
            expect(element.play).toHaveBeenCalledTimes(1);
        }
    );

    test('should give everything back once when it stops', () => {
        background.stop();
        background.stop();

        expect(players[0].destroy).toHaveBeenCalledTimes(1);
        expect(element.removeAttribute).toHaveBeenLastCalledWith('src');
        expect(element.load).toHaveBeenCalled();
        expect(request).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
                method: 'DELETE',
                url: 'Videos/ActiveEncodings?deviceId=device&playSessionId=playSession'
            })
        );
    });

    test('should show the menu while the video is tried again', () => {
        players[0].fail('networkError', false);

        expect(onSettled).toHaveBeenCalled();
        expect(players[0].startLoad).not.toHaveBeenCalled();
    });

    test('should go on after errors that stopped the video', () => {
        element.play.mockClear();
        players[0].fail('networkError', true);
        expect(players[0].startLoad).toHaveBeenCalledTimes(1);

        players[0].fail('mediaError', true);
        expect(players[0].recoverMediaError).toHaveBeenCalledTimes(1);
        expect(element.play).toHaveBeenCalledTimes(1);
        expect(onSettled).toHaveBeenCalledTimes(2);
    });

    test('should go on from where the video was, or was to start', async () => {
        background.stop();
        await background.play({ ...video, StartPositionTicks: 600000000 });
        players[1].fail('networkError', true);
        expect(players[1].startLoad).toHaveBeenLastCalledWith(60);

        element.currentTime = 75;
        players[1].fail('networkError', true);
        expect(players[1].startLoad).toHaveBeenLastCalledWith(75);
    });

    test('should give up after a few errors, but not on the next video', async () => {
        for (let i = 0; i < 4; i++) {
            players[0].fail('networkError', true);
        }

        expect(players[0].startLoad).toHaveBeenCalledTimes(3);
        expect(players[0].destroy).toHaveBeenCalled();

        await background.play({ ...video, Number: 2 });
        players[1].fail('networkError', true);
        expect(players[1].startLoad).toHaveBeenCalledTimes(1);
    });

    test('should show the menu if the video can not be played', () => {
        element.error = { code: 3, MEDIA_ERR_ABORTED: 1 };
        element.dispatchEvent(new Event('error'));

        expect(onSettled).toHaveBeenCalled();
        expect(players[0].recoverMediaError).toHaveBeenCalledTimes(1);
    });

    test('should not take a change of videos for an error', () => {
        element.error = { code: 1, MEDIA_ERR_ABORTED: 1 };
        element.dispatchEvent(new Event('error'));

        expect(players[0].recoverMediaError).not.toHaveBeenCalled();
    });

    test('should fail if the server has no stream', async () => {
        getPostedPlaybackInfo.mockResolvedValue({ data: { MediaSources: [] } });
        background.stop();

        await expect(background.play(video)).rejects.toThrow('menu');
    });

    test('should fail if the device can not play it', async () => {
        isSupported.mockReturnValue(false);
        background.stop();

        await expect(background.play(video)).rejects.toThrow('support');
        expect(players).toHaveLength(1);
    });

    test('should play without sound if that is all that is allowed', async () => {
        element.play.mockRejectedValueOnce(
            Object.assign(new Error('no click'), { name: 'NotAllowedError' })
        );
        background.stop();
        await background.play(video);

        expect(element.muted).toBe(true);
        expect(element.play).toHaveBeenCalledTimes(3);
        expect(onSettled).not.toHaveBeenCalled();
    });

    test('should show the menu if nothing is allowed', async () => {
        element.play.mockRejectedValue(
            Object.assign(new Error('no click'), { name: 'NotAllowedError' })
        );
        background.stop();
        await background.play(video);

        expect(onSettled).toHaveBeenCalledTimes(1);
    });

    test('should keep the sound if another video takes over', async () => {
        element.play.mockRejectedValueOnce(
            Object.assign(new Error('new load'), { name: 'AbortError' })
        );
        background.stop();
        await background.play(video);

        expect(element.muted).toBe(false);
        expect(element.play).toHaveBeenCalledTimes(2);
    });
});
