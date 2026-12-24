import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { defer } from '../../__tests__/fakes/defer';
import {
    FakeBlurayMenu,
    FakeDvdMenu,
    type FakeMenu,
    menus
} from '../../__tests__/fakes/fakeMenus';
import type { FakePlayer } from '../../__tests__/fakes/fakePlayer';
import {
    type FakeReceiver,
    removeReceiver,
    settle,
    startReceiver
} from '../../__tests__/fakes/fakeReceiver';
import {
    bonus,
    createMediaSource,
    getMediaInfoApi,
    getPlaybackInfoQueries,
    getStopReports,
    items,
    movie,
    second,
    server,
    serverApi
} from '../../__tests__/fakes/fakeServer';

vi.mock('@jellyfin/sdk/lib/utils/api', () => serverApi);
vi.mock('../blurayMenu', () => ({ BlurayMenu: FakeBlurayMenu }));
vi.mock('../dvdMenu', () => ({ DvdMenu: FakeDvdMenu }));

// The menus and the server are fake here, and everything between is real.
describe('DiscMenuController', () => {
    const lateAnswer = {
        data: {
            MediaSources: [createMediaSource({ MediaSourceId: 'late' })],
            PlaySessionId: 'late'
        }
    };
    // How a title ends that never played: it is still where it was to start.
    const notPlayed = { hasEnded: false, positionTicks: 30 * second };
    let player: FakePlayer;
    let receiver: FakeReceiver;

    beforeEach(async () => {
        receiver = await startReceiver();
        player = receiver.player;
    });

    afterEach(() => {
        removeReceiver();
    });

    describe('menu', () => {
        test.each([
            ['dvd', FakeDvdMenu],
            ['bluray', FakeBlurayMenu]
        ] as const)('should open for a disc (%s)', async (id, type) => {
            const menu = await receiver.openMenu(id);

            expect(menu).toBeInstanceOf(type);
            expect(menu.item).toBe(items[id]);
            expect(menu.language).toBe('de');
            expect(menu.run).toHaveBeenCalledTimes(1);
            expect(receiver.getScreen()).toBe('disc-menu');
            // Without a receiver, a message goes to all senders.
            expect(receiver.getMessages('discmenuchange')).toEqual([
                { data: { State: 'Menu' }, receiver: undefined }
            ]);
        });

        test('should close when the disc ends', async () => {
            const menu = await receiver.openMenu();

            menu.onEnd.resolve(undefined);
            await settle();

            expect(receiver.getStates()).toEqual([
                { State: 'Menu' },
                { State: 'Closed' }
            ]);
            expect(receiver.getScreen()).toBe('waiting');
            // The backdrops change again.
            expect(server.getItems).toHaveBeenCalled();
        });

        test.each([
            [{ response: { status: 503 } }, 'Busy'],
            [{ response: { status: 404 } }, 'Failed'],
            [new Error('Network Error'), 'Failed']
        ])(
            'should tell why a menu had to close (%j)',
            async (reason, error) => {
                const menu = await receiver.openMenu();

                menu.onEnd.reject(reason);
                await settle();

                expect(receiver.getStates()).toEqual([
                    { State: 'Menu' },
                    { Error: error, State: 'Closed' }
                ]);
            }
        );

        test('should tell about a failure that a menu survives', async () => {
            const menu = await receiver.openMenu();

            menu.host.reportFailure();
            expect(receiver.getStates()).toEqual([
                { State: 'Menu' },
                { Error: 'Failed', State: 'Menu' }
            ]);

            receiver.send('Stop');
            menu.host.reportFailure();
            expect(receiver.getStates()).toHaveLength(3);
        });

        test('should fail without a disc', async () => {
            receiver.send('ShowDiscMenu');
            await settle();

            expect(receiver.getStates()).toEqual([
                { State: 'Menu' },
                { Error: 'Failed', State: 'Closed' }
            ]);
        });

        test('should not open on a device without a screen', async () => {
            removeReceiver();
            receiver = await startReceiver({ hasScreen: false });
            receiver.send('Identify');
            expect(receiver.getStates()).toEqual([]);

            await receiver.openMenu();
            expect(menus).toHaveLength(0);
            expect(receiver.getStates()).toEqual([
                { Error: 'Failed', State: 'Closed' }
            ]);
        });

        test('should replace another menu without a word', async () => {
            const menu = await receiver.openMenu('bluray');
            const nextMenu = await receiver.openMenu('dvd');

            expect(menu.close).toHaveBeenCalledTimes(1);
            expect(nextMenu.close).not.toHaveBeenCalled();
            expect(receiver.getScreen()).toBe('disc-menu');
            expect(receiver.getStates()).toEqual([
                { State: 'Menu' },
                { State: 'Menu' }
            ]);
        });

        test('should stop the backdrops of the waiting screen', async () => {
            receiver.send('Identify');
            await settle();
            expect(server.getItems).toHaveBeenCalledTimes(1);

            await receiver.openMenu();
            await vi.advanceTimersByTimeAsync(120000);
            expect(server.getItems).toHaveBeenCalledTimes(1);

            receiver.send('Stop');
            await settle();
            expect(server.getItems).toHaveBeenCalledTimes(2);
        });

        test('should close with the app', async () => {
            const menu = await receiver.openMenu();

            await receiver.startTitle(menu);
            await player.start(30);
            receiver.shutDown();
            expect(menu.close).toHaveBeenCalledTimes(1);
        });

        test('should not open if it was closed meanwhile', async () => {
            const answer = defer<unknown>();

            server.getItem.mockReturnValueOnce(answer.promise);
            await receiver.openMenu();
            receiver.send('Stop');
            answer.resolve({ data: items.bluray });
            await settle();

            expect(menus).toHaveLength(0);
            expect(receiver.getStates()).toEqual([
                { State: 'Menu' },
                { State: 'Closed' }
            ]);
        });
    });

    describe('titles', () => {
        test('should play for the user who has opened the menu', async () => {
            const menu = await receiver.openMenu();

            // Another viewer connects, and the disc goes on by itself.
            receiver.send('Identify', {}, 'other');
            await receiver.startTitle(menu);

            expect(getMediaInfoApi.mock.lastCall?.[0].accessToken).toBe(
                'token'
            );
        });

        test('should end the work on one that was left too early', async () => {
            server.getPostedPlaybackInfo.mockResolvedValueOnce({
                data: {
                    MediaSources: [
                        createMediaSource({ MediaSourceId: 'bonus' })
                    ],
                    PlaySessionId: 'left'
                }
            });
            await receiver.startTitle(await receiver.openMenu());
            receiver.send('Stop');
            await settle();
            // The player goes on loading, and asks for more of the video.
            expect(server.stopEncodingProcess).not.toHaveBeenCalled();

            await player.start();
            await settle();
            expect(server.stopEncodingProcess).toHaveBeenCalledExactlyOnceWith(
                expect.objectContaining({ playSessionId: 'left' })
            );
            expect(receiver.getScreen()).toBe('disc-menu');
        });

        test('should play in the normal player', async () => {
            await receiver.startTitle(await receiver.openMenu());

            expect(getPlaybackInfoQueries()).toEqual([
                expect.objectContaining({
                    AudioStreamIndex: 2,
                    MediaSourceId: 'bonus',
                    StartTimeTicks: 30 * second,
                    SubtitleStreamIndex: -1
                })
            ]);
            expect(player.load).toHaveBeenCalledExactlyOnceWith(
                expect.objectContaining({ currentTime: 30 })
            );

            await player.start(30);
            expect(receiver.getScreen()).toBe('playing-with-controls');
            expect(server.reportPlaybackStart).toHaveBeenCalledTimes(1);
            expect(receiver.getStates()).toEqual([
                { State: 'Menu' },
                { State: 'Title' }
            ]);
        });

        test('should leave the tracks to the server if none are chosen', async () => {
            await receiver.startTitle(await receiver.openMenu(), {
                ...movie,
                AudioStreamIndex: null,
                SubtitleStreamIndex: null
            });

            const [query] = getPlaybackInfoQueries();

            expect(query).not.toHaveProperty('AudioStreamIndex');
            expect(query).not.toHaveProperty('SubtitleStreamIndex');
        });

        test('should play with the first tracks', async () => {
            await receiver.startTitle(await receiver.openMenu(), {
                ...movie,
                AudioStreamIndex: 0,
                SubtitleStreamIndex: 0
            });

            expect(getPlaybackInfoQueries()).toEqual([
                expect.objectContaining({
                    AudioStreamIndex: 0,
                    SubtitleStreamIndex: 0
                })
            ]);
        });

        test.each([
            [['PAUSE', 'ENDED', 'MEDIA_FINISHED']],
            [['MEDIA_FINISHED', 'ENDED']],
            [['MEDIA_FINISHED']],
            [['ENDED']],
            [['ABORT', 'ENDED', 'MEDIA_FINISHED', 'ABORT']]
        ])('should lead back to the menu at the end (%j)', async (events) => {
            const menu = await receiver.openMenu();
            const onEnd = await receiver.startTitle(menu);

            await player.start(30);
            player.playTo(599.9);
            player.end(events);
            await vi.advanceTimersByTimeAsync(120000);

            expect(onEnd).toHaveBeenCalledExactlyOnceWith({
                hasEnded: true,
                positionTicks: 600 * second
            });
            expect(getStopReports()).toEqual([
                expect.objectContaining({
                    ItemId: 'bluray',
                    MediaSourceId: 'bonus',
                    PositionTicks: 600 * second
                })
            ]);
            expect(receiver.getMessages('playbackstop')).toHaveLength(1);
            expect(receiver.getStates()).toEqual([
                { State: 'Menu' },
                { State: 'Title' },
                { State: 'Menu' }
            ]);
            expect(receiver.getScreen()).toBe('disc-menu');
            // No backdrops change behind it.
            expect(server.getItems).not.toHaveBeenCalled();
            expect(menu.close).not.toHaveBeenCalled();
        });

        test('should not keep the server busy after their end', async () => {
            await receiver.startTitle(await receiver.openMenu());
            await player.start(30);
            await vi.advanceTimersByTimeAsync(5000);
            expect(server.pingPlaybackSession).toHaveBeenCalled();

            receiver.send('Stop');
            await settle();
            server.pingPlaybackSession.mockClear();
            await vi.advanceTimersByTimeAsync(60000);
            expect(server.pingPlaybackSession).not.toHaveBeenCalled();
        });

        test('should lead back to the menu on Stop', async () => {
            const onEnd = await receiver.startTitle(await receiver.openMenu());

            await player.start(30);
            player.playTo(100);
            receiver.send('Stop');
            await vi.advanceTimersByTimeAsync(0);

            // The player still has to stop.
            expect(player.state).toBe('PLAYING');
            expect(receiver.getScreen()).toBe('disc-menu');
            expect(onEnd).toHaveBeenCalledTimes(1);

            await settle();
            expect(player.state).toBe('IDLE');
            expect(onEnd).toHaveBeenCalledExactlyOnceWith({
                hasEnded: false,
                positionTicks: 100 * second
            });
            expect(getStopReports()).toEqual([
                expect.objectContaining({
                    MediaSourceId: 'bonus',
                    PositionTicks: 100 * second
                })
            ]);
            expect(receiver.getStates()).toEqual([
                { State: 'Menu' },
                { State: 'Title' },
                { State: 'Menu' }
            ]);
        });

        test('should lead back to the menu if the player stops', async () => {
            const onEnd = await receiver.startTitle(await receiver.openMenu());

            await player.start(30);
            player.playTo(100);
            // An empty player has no time.
            player.playTo(0);
            player.finish('STOPPED');
            await settle();

            expect(onEnd).toHaveBeenCalledExactlyOnceWith({
                hasEnded: false,
                positionTicks: 100 * second
            });
        });

        test('should count as ended if left in the last moment', async () => {
            const onEnd = await receiver.startTitle(await receiver.openMenu());

            await player.start(30);
            player.playTo(598);
            receiver.send('Stop');
            await settle();

            expect(onEnd).toHaveBeenCalledExactlyOnceWith({
                hasEnded: true,
                positionTicks: 598 * second
            });
        });

        test.each(['RepeatOne', 'RepeatAll'])(
            'should not repeat (%s)',
            async (repeatMode) => {
                const onEnd = await receiver.startTitle(
                    await receiver.openMenu()
                );

                receiver.send('SetRepeatMode', { RepeatMode: repeatMode });
                await player.start(30);
                player.end();
                await settle();

                expect(onEnd).toHaveBeenCalledTimes(1);
                expect(player.load).toHaveBeenCalledTimes(1);
                expect(receiver.getScreen()).toBe('disc-menu');

                const [message] = receiver.getMessages('playbackstop');

                // The senders don't wait for another video either.
                expect(message.data.NextMediaType).toBeUndefined();
            }
        );

        test('should follow each other', async () => {
            const menu = await receiver.openMenu();

            await receiver.startTitle(menu);
            await player.start(30);
            player.end();
            await settle();

            const onEnd = await receiver.startTitle(menu, movie);

            await player.start();
            player.playTo(50);
            receiver.send('Stop');
            await settle();

            expect(receiver.getLoadedSources()).toEqual(['bonus', 'bluray']);
            expect(onEnd).toHaveBeenCalledExactlyOnceWith({
                hasEnded: false,
                positionTicks: 50 * second
            });
        });

        test('should not wait for a video that takes long to stop', async () => {
            await receiver.playItem('file');
            player.stopTime = 60000;

            const onEnd = await receiver.startTitle(await receiver.openMenu());

            await player.start(30);
            await vi.advanceTimersByTimeAsync(60000);

            expect(receiver.getLoadedSources()).toEqual(['file', 'bonus']);
            expect(onEnd).not.toHaveBeenCalled();
            expect(receiver.getScreen()).toBe('playing-with-controls');
        });

        test.each(['a video', 'a title'])(
            'should not fail because of %s that was still loading',
            async (last) => {
                if (last === 'a video') {
                    receiver.send('PlayNow', { items: [items.file] });
                    await settle();
                }

                const menu = await receiver.openMenu();

                if (last === 'a title') {
                    await receiver.startTitle(menu);
                    receiver.send('Stop');
                    await settle();
                }

                // The player says that the last one failed.
                const onEnd = await receiver.startTitle(menu, movie);

                expect(receiver.getLoadedSources()).toHaveLength(2);
                expect(onEnd).not.toHaveBeenCalled();

                await player.start();
                expect(receiver.getScreen()).toBe('playing-with-controls');
                expect(receiver.getStates().slice(-1)).toEqual([
                    { State: 'Title' }
                ]);

                player.end();
                await settle();
                expect(onEnd).toHaveBeenCalledExactlyOnceWith(
                    expect.objectContaining({ hasEnded: true })
                );
            }
        );

        test('should tell the senders about the right video', async () => {
            await receiver.startTitle(await receiver.openMenu());
            await player.start(30);
            vi.setSystemTime(Date.now() + 10000);
            player.playTo(40);

            const [message] = receiver
                .getMessages('playbackprogress')
                .slice(-1);

            expect(message.data).toMatchObject({
                NowPlayingItem: {
                    Chapters: [],
                    Id: 'bluray',
                    MediaStreams: [{ Index: 2, Title: 'Track of bonus' }],
                    RunTimeTicks: 600 * second
                },
                PlayState: {
                    MediaSourceId: 'bonus',
                    PositionTicks: 40 * second
                }
            });
        });
    });

    describe('titles that can not be played', () => {
        test.each([
            [{ MediaSources: [], PlaySessionId: 'playSession' }],
            [{ ErrorCode: 'NotAllowed' }],
            // There is no session to play it in.
            [{ MediaSources: [createMediaSource({})] }]
        ])('should lead back to the menu (%j)', async (data) => {
            const menu = await receiver.openMenu();

            server.getPostedPlaybackInfo.mockResolvedValueOnce({ data });

            const onEnd = await receiver.startTitle(menu);

            expect(onEnd).toHaveBeenCalledExactlyOnceWith(notPlayed);
            expect(player.load).not.toHaveBeenCalled();
            expect(getStopReports()).toEqual([]);
            expect(receiver.getStates()[2]).toEqual({ State: 'Menu' });
            expect(receiver.getScreen()).toBe('disc-menu');
        });

        test('should lead back if the server can not be asked', async () => {
            const menu = await receiver.openMenu();

            server.getPostedPlaybackInfo.mockRejectedValueOnce(
                new Error('Network Error')
            );

            const onEnd = await receiver.startTitle(menu);

            expect(onEnd).toHaveBeenCalledExactlyOnceWith(notPlayed);
            // The senders hear why, as for any other video.
            expect(receiver.getMessages('connectionerror')).toHaveLength(1);
            expect(receiver.getMessages('playbackerror')).toHaveLength(1);
            expect(receiver.getStates()[2]).toEqual({ State: 'Menu' });
        });

        test('should tell about a failure that nobody else reports', async () => {
            const menu = await receiver.openMenu();

            server.getItem.mockRejectedValueOnce(new Error('Network Error'));

            const onEnd = await receiver.startTitle(menu);

            expect(onEnd).toHaveBeenCalledExactlyOnceWith(notPlayed);
            expect(receiver.getStates()[2]).toEqual({
                Error: 'Failed',
                State: 'Menu'
            });
        });

        test('should not count as ended if they never played', async () => {
            const menu = await receiver.openMenu();

            server.getPostedPlaybackInfo.mockRejectedValueOnce(
                new Error('Network Error')
            );

            const onEnd = await receiver.startTitle(menu, {
                ...bonus,
                StartPositionTicks: 599 * second
            });

            expect(onEnd).toHaveBeenCalledExactlyOnceWith({
                hasEnded: false,
                positionTicks: 599 * second
            });
        });

        test('should not end the next title if they fail late', async () => {
            const answer = defer<unknown>();
            const menu = await receiver.openMenu();

            server.getPostedPlaybackInfo.mockReturnValueOnce(answer.promise);
            await receiver.startTitle(menu);
            receiver.send('Stop');

            const onEnd = await receiver.startTitle(menu, movie);

            answer.reject(new Error('Network Error'));
            await settle();

            expect(onEnd).not.toHaveBeenCalled();
            expect(receiver.getLoadedSources()).toEqual(['bluray']);
        });

        test('should lead back if the player only tells of an error', async () => {
            const onEnd = await receiver.startTitle(await receiver.openMenu());

            player.emit('ERROR', { detailedErrorCode: 905 });
            await settle();

            expect(onEnd).toHaveBeenCalledExactlyOnceWith(notPlayed);
        });

        test('should lead back if the player does not even begin', async () => {
            const menu = await receiver.openMenu();

            player.load.mockImplementationOnce(async () => {
                player.emit('MEDIA_FINISHED', { endedReason: 'ERROR' });
                player.emit('ERROR', { detailedErrorCode: 905 });
            });

            const onEnd = await receiver.startTitle(menu);

            expect(onEnd).toHaveBeenCalledExactlyOnceWith(notPlayed);
            expect(receiver.getStates()[2]).toEqual({
                Error: 'Failed',
                State: 'Menu'
            });
        });

        test('should lead back once if the player fails', async () => {
            const onEnd = await receiver.startTitle(await receiver.openMenu());

            player.fail();
            await settle();

            expect(onEnd).toHaveBeenCalledExactlyOnceWith(notPlayed);
            // Position 0 would make the server forget where the viewer was.
            expect(getStopReports()).toEqual([
                expect.objectContaining({
                    MediaSourceId: 'bonus',
                    PositionTicks: 30 * second
                })
            ]);
            expect(receiver.getStates()).toEqual([
                { State: 'Menu' },
                { State: 'Title' },
                { Error: 'Failed', State: 'Menu' }
            ]);
            expect(receiver.getScreen()).toBe('disc-menu');
        });

        test('should keep the position if the player fails later', async () => {
            const onEnd = await receiver.startTitle(await receiver.openMenu());

            await player.start(30);
            player.playTo(100);
            player.finish('ERROR');
            await settle();

            expect(onEnd).toHaveBeenCalledExactlyOnceWith({
                hasEnded: false,
                positionTicks: 100 * second
            });
        });

        test('should work the next time', async () => {
            const menu = await receiver.openMenu();

            await receiver.startTitle(menu);
            player.fail();
            await settle();

            const onEnd = await receiver.startTitle(menu);

            await player.start(30);
            player.end();
            await settle();

            expect(onEnd).toHaveBeenCalledExactlyOnceWith(
                expect.objectContaining({ hasEnded: true })
            );
        });
    });

    describe('changes of tracks', () => {
        test('should not end a title', async () => {
            const onEnd = await receiver.startTitle(await receiver.openMenu());

            await player.start(30);
            player.playTo(100);
            receiver.send('SetAudioStreamIndex', { index: 5 });
            await settle();

            expect(onEnd).not.toHaveBeenCalled();
            expect(getPlaybackInfoQueries()[1]).toMatchObject({
                AudioStreamIndex: 5,
                MediaSourceId: 'bonus',
                StartTimeTicks: 100 * second,
                SubtitleStreamIndex: -1
            });

            await player.start(100);
            player.end();
            await settle();
            expect(onEnd).toHaveBeenCalledExactlyOnceWith(
                expect.objectContaining({ hasEnded: true })
            );
            expect(receiver.getStates()).toHaveLength(3);
        });

        test('should keep the position until the new stream plays', async () => {
            const onEnd = await receiver.startTitle(await receiver.openMenu());

            await player.start(30);
            player.playTo(100);
            receiver.send('SetAudioStreamIndex', { index: 5 });
            await settle();
            player.playTo(0.1);
            player.fail();
            await settle();

            expect(onEnd).toHaveBeenCalledExactlyOnceWith({
                hasEnded: false,
                positionTicks: 100 * second
            });
        });

        test('should keep where the viewer has gone to', async () => {
            const menu = await receiver.openMenu();

            server.getPostedPlaybackInfo.mockResolvedValue({
                data: {
                    MediaSources: [
                        {
                            ...createMediaSource({ MediaSourceId: 'bonus' }),
                            // The player can't seek in this one by itself.
                            TranscodingSubProtocol: 'http'
                        }
                    ],
                    PlaySessionId: 'playSession'
                }
            });

            const onEnd = await receiver.startTitle(menu);

            await player.start();
            receiver.send('Seek', { position: 300 });
            await settle();
            expect(player.load).toHaveBeenCalledTimes(2);

            // The new stream has yet to play.
            receiver.send('Stop');
            expect(getStopReports()).toEqual([
                expect.objectContaining({ PositionTicks: 300 * second })
            ]);

            await settle();
            expect(onEnd).toHaveBeenCalledExactlyOnceWith({
                hasEnded: false,
                positionTicks: 300 * second
            });
        });

        test('should not end a title whose last stream ends first', async () => {
            const answer = defer<unknown>();
            const onEnd = await receiver.startTitle(await receiver.openMenu());

            await player.start(30);
            server.getPostedPlaybackInfo.mockReturnValueOnce(answer.promise);
            receiver.send('SetAudioStreamIndex', { index: 5 });
            await settle();
            player.end();
            answer.resolve(lateAnswer);
            await settle();
            expect(onEnd).not.toHaveBeenCalled();

            await player.start(30);
            player.end();
            await settle();
            expect(onEnd).toHaveBeenCalledTimes(1);
        });

        test('should not end the next title if they fail late', async () => {
            const answer = defer<unknown>();
            const menu = await receiver.openMenu();

            await receiver.startTitle(menu);
            await player.start(30);
            server.getPostedPlaybackInfo.mockReturnValueOnce(answer.promise);
            receiver.send('SetAudioStreamIndex', { index: 5 });
            await settle();
            receiver.send('Stop');
            await settle();

            // This one still loads, so the player is idle.
            server.getPostedPlaybackInfo.mockReturnValueOnce(defer().promise);

            const onEnd = await receiver.startTitle(menu, movie);

            answer.reject(new Error('Network Error'));
            await settle();
            expect(onEnd).not.toHaveBeenCalled();
        });

        test('should not hide the end of a title if they fail', async () => {
            const onEnd = await receiver.startTitle(await receiver.openMenu());

            await player.start(30);
            server.getPostedPlaybackInfo.mockRejectedValueOnce(
                new Error('Network Error')
            );
            receiver.send('SetAudioStreamIndex', { index: 5 });
            await settle();
            expect(onEnd).not.toHaveBeenCalled();

            player.end();
            await settle();
            expect(onEnd).toHaveBeenCalledTimes(1);
        });

        test('should notice a title that ended before they failed', async () => {
            const answer = defer<unknown>();
            const onEnd = await receiver.startTitle(await receiver.openMenu());

            await player.start(30);
            player.playTo(599);
            server.getPostedPlaybackInfo.mockReturnValueOnce(answer.promise);
            receiver.send('SetAudioStreamIndex', { index: 5 });
            await settle();
            player.end();
            await settle();
            expect(onEnd).not.toHaveBeenCalled();

            answer.reject(new Error('Network Error'));
            await settle();
            expect(onEnd).toHaveBeenCalledExactlyOnceWith({
                hasEnded: true,
                positionTicks: 599 * second
            });
        });

        test('should come to nothing after Stop', async () => {
            const answer = defer<unknown>();
            const onEnd = await receiver.startTitle(await receiver.openMenu());

            await player.start(30);
            server.getPostedPlaybackInfo.mockReturnValueOnce(answer.promise);
            receiver.send('SetAudioStreamIndex', { index: 5 });
            await settle();
            receiver.send('Stop');
            await settle();
            answer.reject(new Error('Network Error'));
            await settle();

            expect(onEnd).toHaveBeenCalledTimes(1);
            expect(receiver.getMessages('connectionerror')).toHaveLength(0);
            expect(receiver.getStates()).toHaveLength(3);
        });
    });

    describe('queue', () => {
        const queue = async (): Promise<void> => {
            receiver.send('PlayLast', { items: [items.file] });
            await settle();
        };

        const finishTitle = async (): Promise<void> => {
            await player.start(30);
            player.end();
            await settle();
        };

        test('should go on when the disc is back at its menu', async () => {
            const menu = await receiver.openMenu();

            await queue();
            await receiver.startTitle(menu);
            await finishTitle();
            // The disc isn't done yet, such as after a logo.
            await receiver.startTitle(menu, movie);
            await finishTitle();
            expect(receiver.getLoadedSources()).toEqual(['bonus', 'bluray']);

            menu.host.onMenu();
            await settle();
            await player.start();

            expect(receiver.getLoadedSources()).toEqual([
                'bonus',
                'bluray',
                'file'
            ]);
            expect(menu.close).toHaveBeenCalledTimes(1);
            expect(receiver.getStates().slice(-2)).toEqual([
                { State: 'Menu' },
                { State: 'Closed' }
            ]);
            expect(receiver.getScreen()).toBe('playing-with-controls');
            expect(getStopReports()).toHaveLength(2);
        });

        test.each<[string, (menu: FakeMenu) => void]>([
            ['ends', (menu): void => menu.onEnd.resolve(undefined)],
            ['fails', (menu): void => menu.onEnd.reject(new Error('gone'))],
            ['repeats it', (menu): unknown => menu.host.playTitle(bonus)]
        ])('should go on if the disc %s after a title', async (_, onDone) => {
            const menu = await receiver.openMenu();

            await receiver.startTitle(menu);
            await queue();
            await finishTitle();
            onDone(menu);
            await settle();

            expect(receiver.getLoadedSources()).toEqual(['bonus', 'file']);
            expect(receiver.getStates().slice(-1)).toEqual([
                { State: 'Closed' }
            ]);
        });

        test('should leave the viewer alone in the menu', async () => {
            const menu = await receiver.openMenu();

            await queue();
            menu.host.onMenu();

            // The viewer goes back to the menu,
            await receiver.startTitle(menu);
            await player.start(30);
            receiver.send('Stop');
            await settle();
            menu.host.onMenu();

            // or uses it already when it tells that it is there.
            await receiver.startTitle(menu);
            await finishTitle();
            receiver.send('MoveDown');
            menu.host.onMenu();
            await settle();

            expect(receiver.getLoadedSources()).toEqual(['bonus', 'bonus']);
            expect(menu.close).not.toHaveBeenCalled();

            // It is still the next after a title that comes to its end.
            await receiver.startTitle(menu);
            await finishTitle();
            menu.host.onMenu();
            await settle();
            expect(receiver.getLoadedSources().slice(-1)).toEqual(['file']);
        });

        test('should not follow a title that the disc has left behind', async () => {
            const menu = await receiver.openMenu();

            await receiver.startTitle(menu);
            await finishTitle();
            menu.host.onMenu();
            await queue();
            menu.host.onMenu();
            await settle();

            expect(receiver.getLoadedSources()).toEqual(['bonus']);
            expect(receiver.getScreen()).toBe('disc-menu');
        });

        test.each(['RepeatNone', 'RepeatOne', 'RepeatAll'])(
            'should go on with NextTrack (%s)',
            async (repeatMode) => {
                receiver.send('SetRepeatMode', { RepeatMode: repeatMode });

                const onEnd = await receiver.startTitle(
                    await receiver.openMenu()
                );

                await player.start(30);
                player.playTo(100);
                await queue();
                receiver.send('NextTrack');
                await settle();
                await player.start();

                expect(onEnd).toHaveBeenCalledExactlyOnceWith(null);
                expect(receiver.getLoadedSources()).toEqual(['bonus', 'file']);
                expect(receiver.getScreen()).toBe('playing-with-controls');
                expect(receiver.getStates().slice(-1)).toEqual([
                    { State: 'Closed' }
                ]);
                expect(getStopReports()).toEqual([
                    expect.objectContaining({
                        MediaSourceId: 'bonus',
                        PositionTicks: 100 * second
                    })
                ]);
            }
        );

        test('should not start when the viewer closes the menu', async () => {
            await receiver.openMenu();
            await queue();
            receiver.send('Stop');
            await settle();
            expect(player.load).not.toHaveBeenCalled();
            expect(receiver.getScreen()).toBe('waiting');

            // As after any other video that was stopped.
            receiver.send('NextTrack');
            await settle();
            expect(receiver.getLoadedSources()).toEqual(['file']);
        });

        test('should go on after a title whose menu has failed', async () => {
            const menu = await receiver.openMenu();

            await receiver.startTitle(menu);
            await player.start(30);
            await queue();
            menu.onEnd.reject(new Error('Network Error'));
            await settle();
            player.end();
            await settle();

            expect(receiver.getLoadedSources()).toEqual(['bonus', 'file']);
        });
    });

    describe('changes at any moment', () => {
        test('should go back to the menu from a title that loads', async () => {
            const answer = defer<unknown>();
            const menu = await receiver.openMenu();

            server.getPostedPlaybackInfo.mockReturnValueOnce(answer.promise);

            const onEnd = await receiver.startTitle(menu);

            receiver.send('Stop');
            answer.resolve(lateAnswer);
            await settle();

            expect(onEnd).toHaveBeenCalledExactlyOnceWith(notPlayed);
            expect(player.load).not.toHaveBeenCalled();
            expect(getStopReports()).toEqual([]);
            expect(receiver.getStates()).toEqual([
                { State: 'Menu' },
                { State: 'Title' },
                { State: 'Menu' }
            ]);
        });

        test('should let a title play on if its menu fails', async () => {
            const menu = await receiver.openMenu();

            await receiver.startTitle(menu);
            await player.start(30);
            player.stop.mockClear();
            menu.onEnd.reject(new Error('Network Error'));
            await settle();

            expect(player.stop).not.toHaveBeenCalled();
            expect(receiver.getScreen()).toBe('playing-with-controls');
            expect(receiver.getStates().slice(-1)).toEqual([
                { Error: 'Failed', State: 'Closed' }
            ]);

            // From here on, it is a video like any other.
            receiver.send('Stop');
            await settle();
            expect(receiver.getScreen()).toBe('waiting');
            expect(getStopReports()).toEqual([
                expect.objectContaining({ MediaSourceId: 'bonus' })
            ]);
        });

        test('should open another menu instead of a title', async () => {
            const menu = await receiver.openMenu('bluray');
            const onEnd = await receiver.startTitle(menu);

            await player.start(30);
            player.playTo(100);

            const nextMenu = await receiver.openMenu('dvd');

            expect(onEnd).toHaveBeenCalledExactlyOnceWith(null);
            expect(menu.close).toHaveBeenCalledTimes(1);
            expect(nextMenu.close).not.toHaveBeenCalled();
            expect(player.state).toBe('IDLE');
            expect(getStopReports()).toEqual([
                expect.objectContaining({
                    MediaSourceId: 'bonus',
                    PositionTicks: 100 * second
                })
            ]);
            expect(receiver.getStates()).toEqual([
                { State: 'Menu' },
                { State: 'Title' },
                { State: 'Menu' }
            ]);
            expect(receiver.getScreen()).toBe('disc-menu');
        });

        test('should not play a title of a closed menu', async () => {
            const menu = await receiver.openMenu();

            receiver.send('Stop');

            const onEnd = await receiver.startTitle(menu);

            expect(onEnd).toHaveBeenCalledExactlyOnceWith(null);
            expect(player.load).not.toHaveBeenCalled();
            expect(receiver.getStates()).toHaveLength(2);
        });

        test('should end another video when a menu opens', async () => {
            await receiver.playItem('file');
            player.playTo(100);
            await receiver.openMenu();

            expect(player.state).toBe('IDLE');
            expect(getStopReports()).toEqual([
                expect.objectContaining({
                    ItemId: 'file',
                    PositionTicks: 100 * second
                })
            ]);
            expect(receiver.getMessages('playbackstop')).toHaveLength(1);
            expect(receiver.getScreen()).toBe('disc-menu');
        });

        test('should keep where a video was to start', async () => {
            receiver.send('PlayNow', {
                items: [items.file],
                startPositionTicks: 100 * second
            });
            await settle();
            await receiver.openMenu();

            expect(getStopReports()).toEqual([
                expect.objectContaining({
                    ItemId: 'file',
                    PositionTicks: 100 * second
                })
            ]);
        });

        test('should forget the queue when a menu opens', async () => {
            await receiver.playItem('file');
            receiver.send('PlayNext', { items: [items.file] });
            await settle();
            await receiver.openMenu();
            receiver.send('Stop');
            receiver.send('NextTrack');
            await settle();

            expect(receiver.getLoadedSources()).toEqual(['file']);
            expect(receiver.getScreen()).toBe('waiting');
        });

        test('should not let a video start over a menu', async () => {
            receiver.send('PlayNow', { items: [items.file] });
            await settle();
            // It is too early for the player to stop it.
            player.stop.mockImplementationOnce(async () => undefined);
            await receiver.openMenu();
            await player.start();
            await settle();

            expect(player.state).toBe('IDLE');
            expect(server.reportPlaybackStart).not.toHaveBeenCalled();
            expect(receiver.getMessages('playbackstart')).toHaveLength(0);
            expect(receiver.getScreen()).toBe('disc-menu');
        });

        test.each([
            ['PlayNow', 'episode', 'getEpisodes', { Items: [items.episode] }],
            ['PlayNow', 'episode', 'getItem', items.episode],
            ['PlayNow', 'episode', 'getPostedPlaybackInfo', lateAnswer.data],
            [
                'InstantMix',
                'song',
                'getInstantMixFromSong',
                { Items: [items.song] }
            ],
            ['Shuffle', 'file', 'getItems', { Items: [items.file] }]
        ] as const)(
            'should not load a video over a menu (%s, %s, %s)',
            async (command, id, request, data) => {
                const answer = defer<unknown>();

                server[request].mockReturnValueOnce(answer.promise);
                receiver.send(command, { items: [items[id]] });
                await settle();
                expect(server[request]).toHaveBeenCalledTimes(1);

                await receiver.openMenu();
                answer.resolve({ data });
                await settle();
                expect(player.load).not.toHaveBeenCalled();
                expect(receiver.getScreen()).toBe('disc-menu');
            }
        );

        test('should not tell about a video that nobody waits for', async () => {
            const answer = defer<unknown>();

            server.getPostedPlaybackInfo.mockReturnValueOnce(answer.promise);
            receiver.send('PlayNow', { items: [items.file] });
            await settle();
            await receiver.openMenu();
            answer.reject(new Error('Network Error'));
            await settle();

            expect(receiver.getMessages('connectionerror')).toEqual([]);
            expect(receiver.getMessages('playbackerror')).toEqual([]);
        });

        test('should play another video instead of a title', async () => {
            const onEnd = await receiver.startTitle(await receiver.openMenu());

            await player.start(30);
            player.playTo(100);
            await receiver.playItem('file');

            expect(onEnd).toHaveBeenCalledExactlyOnceWith(null);
            expect(receiver.getLoadedSources()).toEqual(['bonus', 'file']);
            expect(receiver.getScreen()).toBe('playing-with-controls');
            expect(receiver.getStates()).toEqual([
                { State: 'Menu' },
                { State: 'Title' },
                { State: 'Closed' }
            ]);
            expect(getStopReports()).toEqual([
                expect.objectContaining({
                    MediaSourceId: 'bonus',
                    PositionTicks: 100 * second
                })
            ]);

            // From here on, everything is as always.
            player.end();
            await settle();
            expect(receiver.getScreen()).toBe('waiting');
            expect(receiver.getStates()).toHaveLength(3);
        });

        test('should play another video instead of one that loads', async () => {
            const answer = defer<unknown>();
            const menu = await receiver.openMenu();

            server.getPostedPlaybackInfo.mockReturnValueOnce(answer.promise);

            const onEnd = await receiver.startTitle(menu);

            await receiver.playItem('file');
            answer.resolve(lateAnswer);
            await settle();

            expect(onEnd).toHaveBeenCalledExactlyOnceWith(null);
            expect(receiver.getLoadedSources()).toEqual(['file']);
        });

        test('should not repeat a title whose menu is closed', async () => {
            await receiver.startTitle(await receiver.openMenu());
            receiver.send('SetRepeatMode', { RepeatMode: 'RepeatOne' });
            await player.start(30);
            // The answer never comes, so the title plays to its end.
            server.getEpisodes.mockReturnValueOnce(defer().promise);
            receiver.send('PlayNow', { items: [items.episode] });
            await settle();
            player.end();
            await settle();

            expect(player.load).toHaveBeenCalledTimes(1);
            expect(receiver.getScreen()).toBe('waiting');
        });
    });
});
