import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { wait } from '../discMenu/wait';
import { FakeBlurayMenu, FakeDvdMenu } from './fakes/fakeMenus';
import type { FakePlayer } from './fakes/fakePlayer';
import {
    type FakeReceiver,
    removeReceiver,
    settle,
    startReceiver
} from './fakes/fakeReceiver';
import {
    getPlaybackInfoQueries,
    getStopReports,
    items,
    server,
    serverApi
} from './fakes/fakeServer';

vi.mock('@jellyfin/sdk/lib/utils/api', () => serverApi);
vi.mock('../discMenu/blurayMenu', () => ({ BlurayMenu: FakeBlurayMenu }));
vi.mock('../discMenu/dvdMenu', () => ({ DvdMenu: FakeDvdMenu }));

describe('videos that others replace', () => {
    let player: FakePlayer;
    let receiver: FakeReceiver;
    let sessions: number;

    beforeEach(async () => {
        receiver = await startReceiver();
        player = receiver.player;
        sessions = 0;

        const answer = server.getPostedPlaybackInfo.getMockImplementation();

        server.getPostedPlaybackInfo.mockImplementation(async (request) => {
            const response = await answer?.(request);

            sessions++;

            return {
                data: {
                    ...response?.data,
                    PlaySessionId: `session${sessions}`
                }
            };
        });
        // The server ends its work on a video before it answers.
        server.reportPlaybackStopped.mockImplementation(async () => {
            await wait(1600);

            return { data: undefined };
        });
    });

    afterEach(() => {
        removeReceiver();
    });

    const playInstead = async (): Promise<void> => {
        receiver.send('PlayNow', { items: [items.episode] });
        await settle();
        await player.start();
    };

    test('should leave the screen to the next one', async () => {
        await receiver.playItem('file');
        await playInstead();

        const screen = receiver.getScreen();

        await vi.advanceTimersByTimeAsync(5000);
        expect(screen).not.toBe('waiting');
        expect(receiver.getScreen()).toBe(screen);
        expect(getStopReports()).toEqual([
            expect.objectContaining({ PlaySessionId: 'session1' })
        ]);
    });

    test('should not end the next one if they were still loading', async () => {
        receiver.send('PlayNow', { items: [items.file] });
        await settle();
        await playInstead();
        await vi.advanceTimersByTimeAsync(5000);

        expect(receiver.getScreen()).not.toBe('waiting');
        expect(getStopReports()).toEqual([]);
    });

    test('should stay on the screen when their tracks change', async () => {
        await receiver.playItem('file');

        const screen = receiver.getScreen();

        receiver.send('SetAudioStreamIndex', { index: 2 });
        await settle();
        await player.start(30);

        expect(screen).not.toBe('waiting');
        expect(receiver.getScreen()).toBe(screen);
    });

    test('should show the waiting screen after the last one', async () => {
        await receiver.playItem('file');
        receiver.send('Stop');
        await vi.advanceTimersByTimeAsync(5000);

        expect(receiver.getScreen()).toBe('waiting');
    });

    test('should show the waiting screen if the server is gone', async () => {
        await receiver.playItem('file');
        server.reportPlaybackStopped.mockRejectedValue(new Error('gone'));
        receiver.send('Stop');
        await settle();

        expect(receiver.getScreen()).toBe('waiting');
    });

    test('should show the waiting screen if one can not be loaded', async () => {
        receiver.send('PlayNow', { items: [items.file] });
        await settle();
        player.fail();
        await vi.advanceTimersByTimeAsync(5000);

        expect(receiver.getScreen()).toBe('waiting');
    });

    test('should send positions without fractions', async () => {
        await receiver.playItem('file');
        player.playTo(5409.717408);
        receiver.send('SetAudioStreamIndex', { index: 2 });
        await settle();
        expect(getPlaybackInfoQueries().pop()?.StartTimeTicks).toBe(
            54097174080
        );

        await player.start(5409.717408);
        receiver.send('Stop');
        await settle();
        expect(getStopReports()).toEqual([
            expect.objectContaining({ PositionTicks: 54097174080 })
        ]);
    });
});
