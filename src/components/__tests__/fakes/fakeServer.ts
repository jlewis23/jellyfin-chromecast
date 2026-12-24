import type {
    BaseItemDto,
    MediaSourceInfo,
    PlaybackInfoDto,
    PlaybackProgressInfo
} from '@jellyfin/sdk/lib/generated-client';
import { vi } from 'vitest';
import type { DiscTitle } from '../../discMenu/discMenu';
import { wait } from '../../discMenu/wait';

/** In ticks. */
export const second = 10000000;

/** What is in the library. */
export const items = {
    bluray: {
        Chapters: [{ Name: 'Chapter of the movie' }],
        Id: 'bluray',
        IsoType: 'BluRay',
        MediaSources: [
            {
                Id: 'bluray',
                MediaStreams: [{ Index: 1, Title: 'Track of the movie' }]
            }
        ],
        MediaType: 'Video',
        Type: 'Movie'
    },
    dvd: { Id: 'dvd', IsoType: 'Dvd', MediaType: 'Video', Type: 'Movie' },
    episode: {
        Id: 'episode',
        MediaType: 'Video',
        SeriesId: 'series',
        Type: 'Episode'
    },
    file: { Id: 'file', MediaType: 'Video', Type: 'Video' },
    song: { Id: 'song', MediaType: 'Audio', Type: 'Audio' }
} satisfies Record<string, BaseItemDto>;

/** The title of the Blu-ray that the library knows about. */
export const movie: DiscTitle = {
    MediaSourceId: 'bluray',
    RunTimeTicks: 600 * second,
    StartPositionTicks: 0
};

/** Another title, which the disc starts in the middle and without subtitles. */
export const bonus: DiscTitle = {
    AudioStreamIndex: 2,
    MediaSourceId: 'bonus',
    RunTimeTicks: 600 * second,
    StartPositionTicks: 30 * second,
    SubtitleStreamIndex: -1
};

/** The requests of the app. A test can give each of them another answer. */
export const server = {
    getCurrentUser: vi.fn(),
    getEpisodes: vi.fn(),
    getInstantMixFromSong: vi.fn(),
    getItem: vi.fn(),
    getItems: vi.fn(),
    getPostedPlaybackInfo: vi.fn(),
    pingPlaybackSession: vi.fn(),
    postFullCapabilities: vi.fn(),
    reportPlaybackProgress: vi.fn(),
    reportPlaybackStart: vi.fn(),
    reportPlaybackStopped: vi.fn(),
    stopEncodingProcess: vi.fn()
};

const getServer = (): typeof server => server;

/** Tells which connections the app has used to ask for videos. */
export const getMediaInfoApi =
    vi.fn<(api: { accessToken: string }) => typeof server>(getServer);

/** Takes the place of the functions of the SDK. */
export const serverApi = {
    getHlsSegmentApi: getServer,
    getInstantMixApi: getServer,
    getItemsApi: getServer,
    getMediaInfoApi,
    getPlaystateApi: getServer,
    getSessionApi: getServer,
    getTvShowsApi: getServer,
    getUserApi: getServer,
    getUserLibraryApi: getServer
};

const answer = async (data: unknown): Promise<unknown> => {
    // The player stops faster than that.
    await wait(20);

    return { data };
};

/**
 * Describe a video that the server can play
 * @param query - what the app has asked for
 * @returns the media source
 */
export const createMediaSource = (query: PlaybackInfoDto): MediaSourceInfo => ({
    DefaultAudioStreamIndex: query.AudioStreamIndex ?? 1,
    DefaultSubtitleStreamIndex: query.SubtitleStreamIndex ?? -1,
    Id: query.MediaSourceId,
    MediaStreams: [{ Index: 2, Title: `Track of ${query.MediaSourceId}` }],
    RunTimeTicks: 600 * second,
    SupportsTranscoding: true,
    TranscodingSubProtocol: 'hls',
    TranscodingUrl: `/${query.MediaSourceId}.m3u8`
});

/**
 * Forget all requests, and answer the next ones as a server does
 */
export function resetServer(): void {
    getMediaInfoApi.mockClear();

    for (const request of Object.values(server)) {
        request.mockReset().mockImplementation(() => answer({}));
    }

    server.getCurrentUser.mockImplementation(() =>
        answer({ Configuration: { EnableNextEpisodeAutoPlay: true } })
    );
    server.getEpisodes.mockImplementation(() =>
        answer({ Items: [items.episode] })
    );
    server.getInstantMixFromSong.mockImplementation(() =>
        answer({ Items: [items.song] })
    );
    server.getItem.mockImplementation(
        ({ itemId }: { itemId: keyof typeof items }) => answer(items[itemId])
    );
    server.getItems.mockImplementation(
        ({ ids, imageTypes }: { ids?: string[]; imageTypes?: string[] }) =>
            // The latter asks for a backdrop.
            answer({
                Items: imageTypes ? [] : [ids ? items.episode : items.file]
            })
    );
    server.getPostedPlaybackInfo.mockImplementation(
        ({
            itemId,
            playbackInfoDto
        }: {
            itemId: string;
            playbackInfoDto: PlaybackInfoDto;
        }) =>
            answer({
                MediaSources: [
                    createMediaSource({
                        MediaSourceId: itemId,
                        ...playbackInfoDto
                    })
                ],
                PlaySessionId: 'playSession'
            })
    );
}

/**
 * Get what the app wanted to play
 * @returns the queries, in order
 */
export const getPlaybackInfoQueries = (): PlaybackInfoDto[] =>
    server.getPostedPlaybackInfo.mock.calls.map(
        ([request]) => request.playbackInfoDto
    );

/**
 * Get what the app has told about videos that stopped
 * @returns the reports, in order
 */
export const getStopReports = (): PlaybackProgressInfo[] =>
    server.reportPlaybackStopped.mock.calls.map(
        ([request]) => request.playbackStopInfo
    );
