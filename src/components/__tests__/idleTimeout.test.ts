import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { DiscMenuVideo } from '../discMenu/discMenu';
import { FakeBlurayMenu, FakeDvdMenu, type FakeMenu } from './fakes/fakeMenus';
import type { FakePlayer } from './fakes/fakePlayer';
import {
    type FakeReceiver,
    removeReceiver,
    startReceiver
} from './fakes/fakeReceiver';
import { serverApi } from './fakes/fakeServer';

vi.mock('@jellyfin/sdk/lib/utils/api', () => serverApi);
vi.mock('../discMenu/blurayMenu', () => ({ BlurayMenu: FakeBlurayMenu }));
vi.mock('../discMenu/dvdMenu', () => ({ DvdMenu: FakeDvdMenu }));

describe('IdleTimeout', () => {
    const minute = 60000;
    let player: FakePlayer;
    let receiver: FakeReceiver;

    const start = async (
        options: Parameters<typeof startReceiver>[0]
    ): Promise<void> => {
        removeReceiver();
        receiver = await startReceiver(options);
        player = receiver.player;
    };

    const pass = async (time: number): Promise<void> => {
        await vi.advanceTimersByTimeAsync(time);
    };

    /**
     * Check that the app stops after some time, and not sooner
     * @param time - how long that is
     * @param startTime - what it counts from
     */
    const expectStopAfter = async (
        time: number,
        startTime = Date.now()
    ): Promise<void> => {
        await pass(startTime + time - Date.now() - 1);
        expect(receiver.stop).not.toHaveBeenCalled();

        await pass(1);
        expect(receiver.stop).toHaveBeenCalledTimes(1);
    };

    beforeEach(() => start({ isProduction: true }));

    afterEach(() => {
        removeReceiver();
    });

    // These are the rules of the Cast framework.
    describe('videos', () => {
        test('should replace the timer of the framework', () => {
            expect(receiver.start).toHaveBeenCalledExactlyOnceWith(
                expect.objectContaining({ disableIdleTimeout: true })
            );
        });

        test('should stop the app if nothing was ever played', async () => {
            await expectStopAfter(5 * minute);
        });

        test.each([
            ['ERROR', 5],
            ['MEDIA_FINISHED', 5],
            ['PAUSE', 20],
            ['PLAYER_LOADING', 5]
        ])('should count from %s', async (event, minutes) => {
            await pass(4 * minute);
            player.emit(event);
            await expectStopAfter(minutes * minute);
        });

        test('should count from the load of a paused video', async () => {
            player.emit('PLAYER_LOADING');
            player.state = 'PAUSED';
            player.emit('PLAYER_LOAD_COMPLETE');
            await expectStopAfter(20 * minute);
        });

        test('should not count anew if a video has only loaded', async () => {
            player.emit('PLAYER_LOADING');
            await pass(minute);
            player.state = 'BUFFERING';
            player.emit('PLAYER_LOAD_COMPLETE');
            await expectStopAfter(4 * minute);
        });

        test('should not stop the app while a video plays', async () => {
            await receiver.playItem('file');
            await pass(180 * minute);
            expect(receiver.stop).not.toHaveBeenCalled();

            player.end();
            await expectStopAfter(5 * minute);
        });

        test('should not count an event anew that repeats', async () => {
            player.emit('ERROR');
            await pass(4 * minute);
            player.emit('ERROR');
            await expectStopAfter(minute);
        });

        test('should count an event anew after a video has played', async () => {
            player.emit('PAUSE');
            await pass(19 * minute);
            player.emit('TIME_UPDATE');
            player.emit('PAUSE');
            await expectStopAfter(20 * minute);
        });

        test('should never stop the app in development', async () => {
            await start({ isProduction: false });
            await pass(60 * minute);
            await receiver.openMenu();
            await pass(60 * minute);

            expect(receiver.start).toHaveBeenCalledExactlyOnceWith(
                expect.objectContaining({ disableIdleTimeout: true })
            );
            expect(receiver.stop).not.toHaveBeenCalled();
            expect(receiver.getScreen()).toBe('disc-menu');
        });

        test('should never stop a remote control', async () => {
            await start({ isProduction: true, isRemoteControl: true });
            await pass(60 * minute);

            expect(receiver.stop).not.toHaveBeenCalled();
        });
    });

    describe('menus of discs', () => {
        const limit = 20 * minute;
        // The server and the senders hear about it before the app stops.
        const closeLimit = 5000;
        let menu: FakeMenu;
        let openTime: number;

        /**
         * Check that the menu closes after some time, and not sooner, and that
         * the app stops then
         * @param time - how long that is
         * @param startTime - what it counts from
         */
        const expectCloseAfter = async (
            time: number,
            startTime = Date.now()
        ): Promise<void> => {
            await pass(startTime + time - Date.now() - 1);
            expect(menu.close).not.toHaveBeenCalled();

            await pass(1);
            expect(menu.close).toHaveBeenCalledTimes(1);
            expect(receiver.getStates().slice(-1)).toEqual([
                { State: 'Closed' }
            ]);
            await expectStopAfter(closeLimit);
        };

        beforeEach(async () => {
            await pass(4 * minute);
            openTime = Date.now();
            menu = await receiver.openMenu();
        });

        // Nothing else does that if there are no senders anymore.
        test('should close a menu that nobody uses', async () => {
            await expectCloseAfter(limit, openTime);
        });

        test('should not count what the player does', async () => {
            await pass(minute);

            // Such as the end of a title that led back to the menu.
            for (const event of [
                'PLAYER_LOADING',
                'TIME_UPDATE',
                'PAUSE',
                'MEDIA_FINISHED',
                'TIME_UPDATE'
            ]) {
                player.emit(event);
            }

            await expectCloseAfter(limit, openTime);
        });

        test('should count from the last key', async () => {
            await pass(openTime + limit - Date.now() - 1);
            receiver.send('MoveDown');
            await pass(limit - 1);
            receiver.send('Select');
            await expectCloseAfter(limit);
        });

        describe('that play something long', () => {
            // An episode that has begun with the menu
            const play = (id: string, length: number): void => {
                const end = Date.now() + length;

                menu.getVideo = (): DiscMenuVideo => ({
                    id,
                    remainingTime: end - Date.now()
                });
            };

            test('should stay open until some time after its end', async () => {
                play('first', 45 * minute);
                await expectCloseAfter(45 * minute + limit);
            });

            test('should stay open for what comes next', async () => {
                play('first', 45 * minute);
                await pass(45 * minute);
                play('second', 60 * minute);
                await expectCloseAfter(60 * minute + limit);
            });

            test('should not stay open for a menu that repeats itself', async () => {
                play('first', minute);

                // It starts over each time.
                const timer = setInterval(() => play('first', minute), minute);

                await pass(45 * minute);
                clearInterval(timer);
                expect(menu.close).toHaveBeenCalledTimes(1);
            });

            test('should count from the last key if that is later', async () => {
                play('first', 15 * minute);
                await pass(10 * minute);
                receiver.send('MoveDown');
                await expectCloseAfter(limit);
            });
        });

        test('should not count keys without a menu', async () => {
            receiver.send('Stop');
            await pass(4 * minute);
            receiver.send('MoveDown');
            await expectStopAfter(minute);
        });

        test('should count as always after Stop in the last moment', async () => {
            await pass(openTime + limit - Date.now() - 1);
            receiver.send('Stop');
            await expectStopAfter(5 * minute);

            expect(menu.close).toHaveBeenCalledTimes(1);
            expect(receiver.getStates()).toEqual([
                { State: 'Menu' },
                { State: 'Closed' }
            ]);
        });

        test('should not mind a Stop that comes too late', async () => {
            await pass(openTime + limit - Date.now());
            receiver.send('Stop');
            await expectStopAfter(closeLimit);

            expect(menu.close).toHaveBeenCalledTimes(1);
            expect(receiver.getStates()).toHaveLength(2);
        });

        test('should not limit a title that plays', async () => {
            const onEnd = await receiver.startTitle(menu);

            await player.start(30);
            await pass(180 * minute);
            expect(menu.close).not.toHaveBeenCalled();
            expect(onEnd).not.toHaveBeenCalled();

            // The viewer has the whole time again after it.
            player.end();
            await expectCloseAfter(limit);
        });

        test('should count anew after Stop in a title', async () => {
            await receiver.startTitle(menu);
            await player.start(30);
            await pass(minute);
            receiver.send('Stop');
            await expectCloseAfter(limit);
        });

        test('should close the menu of a paused title', async () => {
            await receiver.startTitle(menu);
            await player.start(30);
            receiver.send('Pause');
            await expectCloseAfter(limit);
        });

        test('should close the menu of a title that never loads', async () => {
            await receiver.startTitle(menu);
            player.emit('ERROR');
            await expectCloseAfter(5 * minute);
        });

        test('should stay if the viewer opens a menu in the last moment', async () => {
            await pass(openTime + limit + closeLimit - Date.now() - 1);
            expect(menu.close).toHaveBeenCalledTimes(1);

            openTime = Date.now();
            menu = await receiver.openMenu();
            await expectCloseAfter(limit, openTime);
        });

        test('should count an event anew after a menu', async () => {
            receiver.send('Stop');
            player.emit('PLAYER_LOADING');
            await receiver.openMenu();
            receiver.send('Stop');
            await pass(4 * minute);
            player.emit('PLAYER_LOADING');
            await expectStopAfter(5 * minute);
        });

        test('should count as always if a menu fails', async () => {
            menu.onEnd.reject(new Error('Network Error'));
            await pass(0);
            await expectStopAfter(5 * minute);
        });

        test('should count as always for a video after a menu', async () => {
            await receiver.playItem('file');
            await pass(180 * minute);
            expect(receiver.stop).not.toHaveBeenCalled();

            player.end();
            await expectStopAfter(5 * minute);
        });
    });
});
