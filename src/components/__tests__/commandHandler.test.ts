import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { FakeBlurayMenu, FakeDvdMenu, type FakeMenu } from './fakes/fakeMenus';
import type { FakePlayer } from './fakes/fakePlayer';
import {
    type FakeReceiver,
    removeReceiver,
    settle,
    startReceiver
} from './fakes/fakeReceiver';
import { items, second, server, serverApi } from './fakes/fakeServer';

vi.mock('@jellyfin/sdk/lib/utils/api', () => serverApi);
vi.mock('../discMenu/blurayMenu', () => ({ BlurayMenu: FakeBlurayMenu }));
vi.mock('../discMenu/dvdMenu', () => ({ DvdMenu: FakeDvdMenu }));

describe('commands around the menu of a disc', () => {
    let menu: FakeMenu;
    let player: FakePlayer;
    let receiver: FakeReceiver;

    beforeEach(async () => {
        receiver = await startReceiver();
        player = receiver.player;
        menu = await receiver.openMenu();
        server.getItem.mockClear();
    });

    afterEach(() => {
        removeReceiver();
    });

    const sendKeys = (): void => {
        for (const command of [
            'MoveUp',
            'MoveDown',
            'MoveLeft',
            'MoveRight',
            'Select'
        ]) {
            receiver.send(command);
        }
    };

    describe('keys', () => {
        test('should reach the menu', () => {
            sendKeys();

            expect(menu.press.mock.calls).toEqual([
                ['Up'],
                ['Down'],
                ['Left'],
                ['Right'],
                ['Enter']
            ]);
        });

        test('should do nothing during a title', async () => {
            await receiver.startTitle(menu);
            await player.start(30);
            sendKeys();
            await settle();

            expect(menu.press).not.toHaveBeenCalled();
            expect(receiver.getLoadedSources()).toEqual(['bonus']);
        });

        test('should do nothing without a menu', async () => {
            receiver.send('Stop');
            sendKeys();
            await settle();

            expect(menu.press).not.toHaveBeenCalled();
            expect(receiver.getScreen()).toBe('waiting');
            // Commands that are not known would play something.
            expect(server.getItem).not.toHaveBeenCalled();
        });
    });

    describe('Stop', () => {
        test('should close the menu', async () => {
            receiver.send('Stop');
            await settle();

            expect(menu.close).toHaveBeenCalledTimes(1);
            expect(receiver.getScreen()).toBe('waiting');
            expect(receiver.getStates()).toEqual([
                { State: 'Menu' },
                { State: 'Closed' }
            ]);
        });

        test('should lead from a title to the menu, and then out', async () => {
            await receiver.startTitle(menu);
            await player.start(30);
            receiver.send('Stop');
            await settle();
            expect(receiver.getScreen()).toBe('disc-menu');
            expect(menu.close).not.toHaveBeenCalled();

            receiver.send('Stop');
            await settle();
            expect(receiver.getScreen()).toBe('waiting');
            expect(menu.close).toHaveBeenCalledTimes(1);
        });

        test('should stop other videos as always', async () => {
            await receiver.playItem('file');
            receiver.send('Stop');
            await settle();

            expect(player.state).toBe('IDLE');
            expect(receiver.getScreen()).toBe('waiting');
            // The menu was closed for the video.
            expect(receiver.getStates()).toHaveLength(2);
        });
    });

    describe('commands for a video', () => {
        const commands = {
            Pause: {},
            PlayPause: {},
            Seek: { position: 10 },
            SetAudioStreamIndex: { index: 1 },
            SetSubtitleStreamIndex: { index: 1 },
            Unpause: {}
        };

        test('should do nothing in the menu', async () => {
            for (const [command, options] of Object.entries(commands)) {
                receiver.send(command, options);
            }

            await settle();
            expect(player.pause).not.toHaveBeenCalled();
            expect(player.play).not.toHaveBeenCalled();
            expect(player.load).not.toHaveBeenCalled();
            expect(server.getPostedPlaybackInfo).not.toHaveBeenCalled();
            expect(receiver.getScreen()).toBe('disc-menu');

            // A change of tracks would hide the end of the next title.
            const onEnd = await receiver.startTitle(menu);

            await player.start(30);
            player.end();
            await settle();
            expect(onEnd).toHaveBeenCalledTimes(1);
        });

        test('should work for a title', async () => {
            await receiver.startTitle(menu);
            await player.start(30);
            receiver.send('Seek', { position: 10 });
            receiver.send('Pause');

            expect(player.seek).toHaveBeenCalledExactlyOnceWith(10);
            expect(player.pause).toHaveBeenCalledTimes(1);
        });
    });

    describe('commands that play something', () => {
        test.each([
            ['PlayNow', 'file'],
            ['Shuffle', 'file'],
            ['InstantMix', 'song'],
            // This is what the app does with commands that it doesn't know.
            ['PlayFolder', 'file']
        ] as const)('should close the menu (%s)', async (command, id) => {
            receiver.send(command, { items: [items[id]] });

            expect(menu.close).toHaveBeenCalledTimes(1);
            expect(receiver.getStates()).toEqual([
                { State: 'Menu' },
                { State: 'Closed' }
            ]);

            await settle();
            await player.start();
            expect(receiver.getLoadedSources()).toEqual([id]);
            expect(receiver.getScreen()).not.toBe('waiting');
        });

        test('should leave the menu alone without anything to play', () => {
            receiver.send('GoHome');

            expect(menu.close).not.toHaveBeenCalled();
            expect(receiver.getScreen()).toBe('disc-menu');
        });

        test('should not queue anything behind a title', async () => {
            receiver.send('PlayNext', { items: [items.file] });
            await receiver.startTitle(menu);
            receiver.send('PlayLast', { items: [items.file] });
            await settle();
            await player.start(30);
            receiver.send('NextTrack');
            await settle();
            player.end();
            await settle();
            receiver.send('NextTrack');
            receiver.send('PreviousTrack');
            await settle();

            expect(receiver.getLoadedSources()).toEqual(['bonus']);
            expect(receiver.getScreen()).toBe('disc-menu');
        });
    });

    describe('Identify', () => {
        test('should tell a new sender what is on the screen', async () => {
            receiver.send('Identify');
            await receiver.startTitle(menu);
            receiver.send('Identify');
            await player.start(30);
            receiver.send('Identify');
            receiver.send('Stop');
            receiver.send('Stop');
            receiver.send('Identify');

            expect(receiver.getStates().map(({ State }) => State)).toEqual([
                'Menu',
                'Menu',
                'Title',
                'Title',
                'Title',
                'Menu',
                'Closed',
                'Closed'
            ]);
        });

        test('should tell a new sender about the title', async () => {
            await receiver.startTitle(menu);
            await player.start(30);
            receiver.send('Identify');

            // This message has always been the one for that.
            const [message] = receiver.getMessages('playbackstop');

            expect(message.data.PlayState).toMatchObject({
                MediaSourceId: 'bonus',
                PositionTicks: 30 * second
            });
        });

        test('should leave the menu on the screen', async () => {
            receiver.send('Identify');
            await vi.advanceTimersByTimeAsync(120000);

            expect(receiver.getScreen()).toBe('disc-menu');
            // No backdrops change behind it.
            expect(server.getItems).not.toHaveBeenCalled();
        });

        test('should not cover a title that is about to load', async () => {
            menu.host.playTitle({
                RunTimeTicks: second,
                StartPositionTicks: 0
            });

            const screen = receiver.getScreen();

            receiver.send('Identify');
            expect(screen).toBe('loading');
            expect(receiver.getScreen()).toBe(screen);
        });

        test('should show the waiting screen as always', async () => {
            receiver.send('Stop');
            await settle();
            server.getItems.mockClear();
            receiver.send('Identify');
            await vi.advanceTimersByTimeAsync(60000);

            expect(receiver.getScreen()).toBe('waiting');
            expect(server.getItems.mock.calls.length).toBeGreaterThan(1);
        });
    });

    describe('DisplayContent', () => {
        test('should not cover the menu', async () => {
            receiver.send('DisplayContent', { ItemId: 'file' });
            await settle();

            expect(server.getItem).not.toHaveBeenCalled();
            expect(receiver.getScreen()).toBe('disc-menu');
        });

        test('should not cover a menu that opens meanwhile', async () => {
            receiver.send('Stop');
            receiver.send('DisplayContent', { ItemId: 'file' });
            await receiver.openMenu();

            expect(server.getItem).toHaveBeenCalledWith({ itemId: 'file' });
            expect(receiver.getScreen()).toBe('disc-menu');
        });

        test('should work without a menu', async () => {
            receiver.send('Stop');
            receiver.send('DisplayContent', { ItemId: 'file' });
            await settle();

            expect(receiver.getScreen()).toBe('details');
        });
    });

    describe('reports', () => {
        test('should not make the menu a video', async () => {
            server.reportPlaybackProgress.mockClear();
            receiver.send('SetRepeatMode', { RepeatMode: 'RepeatAll' });
            player.emit('PAUSE');
            player.emit('PLAY');
            vi.setSystemTime(Date.now() + 10000);
            player.emit('TIME_UPDATE');
            await vi.advanceTimersByTimeAsync(1000);

            for (const type of [
                'playbackprogress',
                'playbackstart',
                'playbackstop',
                'playstatechange',
                'repeatmodechange'
            ] as const) {
                expect(receiver.getMessages(type)).toEqual([]);
            }

            expect(server.reportPlaybackProgress).not.toHaveBeenCalled();
        });

        test('should tell the senders about the volume', async () => {
            receiver.setVolume(0.5);
            await settle();

            const [message] = receiver.getMessages('volumechange');

            expect(message.data.PlayState).toMatchObject({ VolumeLevel: 50 });
            expect(server.reportPlaybackProgress).not.toHaveBeenCalled();
        });
    });
});
