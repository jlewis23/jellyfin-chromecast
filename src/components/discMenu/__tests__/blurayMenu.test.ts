import type { Api } from '@jellyfin/sdk';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { BlurayMenu } from '../blurayMenu';
import type { DiscTitleResult } from '../discMenu';
import { defer } from '../../__tests__/fakes/defer';
import { FakeElement } from '../../__tests__/fakes/fakeElement';

interface FakeVideo {
    IsTitle: boolean;
    MediaSourceId: string;
}

const { addDiscMenuScreen, backgrounds, playBackground } = vi.hoisted(() => ({
    addDiscMenuScreen: vi.fn(),
    backgrounds: [] as { isStopped: boolean; onSettled: () => void }[],
    playBackground: vi.fn()
}));

vi.mock('../../documentManager', () => ({
    DocumentManager: { addDiscMenuScreen }
}));
vi.mock('../blurayMenuBackground', () => ({
    BlurayMenuBackground: class {
        readonly element = 'video';
        isStopped = false;
        play = playBackground;

        constructor(
            _api: unknown,
            _item: unknown,
            readonly onSettled: () => void
        ) {
            backgrounds.push(this);
        }

        stop(): void {
            this.isStopped = true;
        }
    }
}));

/**
 * A server that runs a disc's menu. Like the real one, it repeats the last
 * video or error, and the picture, for every new connection.
 */
class FakeServer {
    connections = 0;
    /** Whether it answers the connections that it accepts. */
    isAnswering = true;
    isReachable = true;
    openConnections = 0;
    status = 200;
    private readonly encoder = new TextEncoder();
    private controller?: ReadableStreamDefaultController<Uint8Array>;
    private number = 0;
    private picture?: Uint8Array;
    private shown?: Uint8Array;

    readonly fetch = async (
        _url: string,
        { signal }: { signal: AbortSignal }
    ): Promise<unknown> => {
        if (!this.isReachable) {
            throw new TypeError('Failed to fetch');
        }

        this.connections++;
        this.openConnections++;
        signal.addEventListener('abort', () => this.openConnections--);

        if (!this.isAnswering) {
            return new Promise((_resolve, reject) => {
                signal.addEventListener('abort', () => reject(signal.reason));
            });
        }

        const body = new ReadableStream<Uint8Array>({
            start: (controller): void => {
                this.controller = controller;
                signal.addEventListener('abort', () => {
                    this.controller = undefined;
                    controller.error(signal.reason);
                });

                for (const message of [this.shown, this.picture]) {
                    if (message) {
                        controller.enqueue(message);
                    }
                }
            }
        });

        return { body, ok: this.status === 200, status: this.status };
    };

    showVideo(video: FakeVideo): void {
        this.number++;
        this.show('V', JSON.stringify({ ...video, Number: this.number }));
    }

    showError(): void {
        this.show('E', 'why');
    }

    showPicture(): void {
        this.picture = this.createMessage('O', '\u0005\0\u0007\0png');
        this.controller?.enqueue(this.picture);
    }

    setSize(): void {
        this.controller?.enqueue(this.createMessage('S', '\u0040\0\u0020\0'));
    }

    keepAlive(): void {
        this.controller?.enqueue(this.createMessage('K', ''));
    }

    disconnect(): void {
        this.controller?.error(new TypeError('network error'));
    }

    private show(type: string, text: string): void {
        this.shown = this.createMessage(type, text);
        this.controller?.enqueue(this.shown);
    }

    private createMessage(type: string, text: string): Uint8Array {
        const content = this.encoder.encode(text);
        const message = new Uint8Array(5 + content.length);

        message[0] = type.charCodeAt(0);
        new DataView(message.buffer).setUint32(1, content.length, true);
        message.set(content, 5);

        return message;
    }
}

describe('BlurayMenu', () => {
    const movie = { IsTitle: true, MediaSourceId: 'movie' };
    const menu = { IsTitle: false, MediaSourceId: 'menu' };
    const trailer = { IsTitle: true, MediaSourceId: 'trailer' };
    const context = { clearRect: vi.fn(), drawImage: vi.fn() };
    const closePicture = vi.fn();
    const decode = vi.fn();
    const onMenu = vi.fn();
    const playTitle = vi.fn<() => Promise<DiscTitleResult | null>>();
    const reportFailure = vi.fn();
    const request = vi.fn();
    const api = {
        authorizationHeader: 'authorization',
        axiosInstance: { request },
        getUri: (path: string, params?: Record<string, string>): string =>
            `${path}?${new URLSearchParams(params)}`
    } as unknown as Api;
    let canvas: { height: number; width: number };
    let screen: FakeElement;
    let server: FakeServer;

    /**
     * Run a disc that shows these videos: first some at once, and then more
     * whenever a title ends or is left
     * @param steps - the videos
     * @returns the menu, and a function that is called with how it ended
     */
    const open = async (
        ...steps: FakeVideo[][]
    ): Promise<{ disc: BlurayMenu; onEnd: ReturnType<typeof vi.fn> }> => {
        const show = (): void => {
            for (const video of steps.shift() ?? []) {
                server.showVideo(video);
            }
        };

        request.mockImplementation(async ({ url }) => {
            if (/\/(Menu|TitleEnded)\?/.test(url)) {
                show();
            }

            return { data: { SessionId: 'session' } };
        });

        const disc = new BlurayMenu(
            api,
            { Id: 'item' },
            { onMenu, playTitle, reportFailure },
            'de'
        );
        const onEnd = vi.fn();
        const run = async (): Promise<void> => {
            try {
                await disc.run();
                onEnd();
            } catch (err) {
                onEnd(err);
            }
        };

        run();
        // The videos come one after the other once it is connected.
        await vi.advanceTimersByTimeAsync(0);
        show();
        await vi.advanceTimersByTimeAsync(0);

        return { disc, onEnd };
    };

    const getRequests = (method: string): string[] =>
        request.mock.calls
            .map(([config]) => config)
            .filter((config) => config.method === method)
            .map((config) => config.url);

    beforeEach(() => {
        vi.useFakeTimers();
        server = new FakeServer();
        backgrounds.length = 0;

        for (const mock of [
            closePicture,
            context.clearRect,
            context.drawImage,
            decode,
            onMenu,
            playBackground,
            playTitle,
            reportFailure,
            request
        ]) {
            mock.mockReset();
        }

        playBackground.mockResolvedValue(undefined);
        decode.mockResolvedValue({
            close: closePicture,
            height: 20,
            width: 30
        });
        addDiscMenuScreen.mockReset().mockImplementation(() => {
            screen = new FakeElement();
            screen.classes.add('loading');

            return screen;
        });
        canvas = Object.assign(new FakeElement(), {
            getContext: () => context,
            height: 0,
            width: 0
        });
        vi.stubGlobal('document', { createElement: () => canvas });
        vi.stubGlobal(
            'fetch',
            async (
                url: string,
                options: { method?: string; signal: AbortSignal }
            ) => {
                if (!options.method) {
                    return server.fetch(url, options);
                }

                // The browser completes this request in any case.
                await request({ ...options, url });

                return { ok: true };
            }
        );
        vi.stubGlobal('createImageBitmap', decode);
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
    });

    test('should show the graphics over the video', async () => {
        await open([menu]);
        server.setSize();
        server.showPicture();
        await vi.advanceTimersByTimeAsync(0);

        expect(addDiscMenuScreen).toHaveBeenCalledExactlyOnceWith(
            'video',
            canvas
        );
        expect(screen.classes).toContain('wide');
        expect(canvas).toMatchObject({ height: 32, width: 64 });
        expect(context.clearRect).toHaveBeenCalledWith(5, 7, 30, 20);
        expect(context.drawImage).toHaveBeenCalledWith(expect.anything(), 5, 7);
        // Otherwise the pictures would fill up the memory.
        expect(closePicture).toHaveBeenCalledTimes(1);
        expect(playBackground).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining(menu)
        );
    });

    test('should show the spinner until the video plays', async () => {
        await open([menu]);
        server.showPicture();
        await vi.advanceTimersByTimeAsync(0);
        expect(screen.classes).toContain('loading');

        backgrounds[0].onSettled();
        expect(screen.classes).not.toContain('loading');
    });

    test('should not wait for a video that a menu does not have', async () => {
        await open();
        expect(screen.classes).toContain('loading');

        server.showPicture();
        await vi.advanceTimersByTimeAsync(0);
        expect(screen.classes).not.toContain('loading');
    });

    test('should tell how long a video of the menu still plays', async () => {
        const minute = 60 * 10000000;
        const { disc } = await open([
            {
                ...menu,
                RunTimeTicks: 45 * minute,
                StartPositionTicks: 5 * minute
            } as FakeVideo
        ]);

        await vi.advanceTimersByTimeAsync(20 * 60000);
        expect(disc.getVideo()).toEqual({
            id: menu.MediaSourceId,
            remainingTime: 20 * 60000
        });

        // Loops have no end.
        server.showVideo({ ...menu, LoopPositionTicks: 0 } as FakeVideo);
        await vi.advanceTimersByTimeAsync(0);
        expect(disc.getVideo()).toBeNull();
    });

    test('should end the session even if the app closes', async () => {
        const { disc } = await open([menu]);

        disc.close();
        await vi.advanceTimersByTimeAsync(0);
        expect(request).toHaveBeenLastCalledWith(
            expect.objectContaining({ keepalive: true, method: 'DELETE' })
        );
    });

    test('should work without a background that fails', async () => {
        playBackground.mockRejectedValueOnce(new Error('no stream'));

        const { onEnd } = await open([menu]);

        expect(screen.classes).not.toContain('loading');
        expect(onEnd).not.toHaveBeenCalled();

        // A new connection is another chance for it.
        server.disconnect();
        await vi.advanceTimersByTimeAsync(2000);
        expect(playBackground).toHaveBeenCalledTimes(2);
    });

    test('should not start a video again if the last one fails', async () => {
        const answer = defer<unknown>();

        playBackground.mockReturnValueOnce(answer.promise);
        await open([menu]);
        server.showVideo(menu);
        await vi.advanceTimersByTimeAsync(0);
        answer.reject(new Error('no stream'));
        server.disconnect();
        await vi.advanceTimersByTimeAsync(2000);

        expect(server.connections).toBe(2);
        expect(playBackground).toHaveBeenCalledTimes(2);
    });

    test.each([[[movie]], [[menu, movie]]])(
        'should end if there is no menu to go back to (%j)',
        async (videos) => {
            playTitle.mockResolvedValue({ hasEnded: false, positionTicks: 5 });

            const { onEnd } = await open(videos, [movie]);

            expect(playTitle).toHaveBeenCalledTimes(1);
            expect(onEnd).toHaveBeenCalledExactlyOnceWith();
            expect(getRequests('DELETE')).toEqual(['BlurayMenus/session?']);
            expect(server.openConnections).toBe(0);
        }
    );

    test('should play another title after one that was left', async () => {
        playTitle
            .mockResolvedValueOnce({ hasEnded: false, positionTicks: 5 })
            .mockResolvedValueOnce(null);
        await open([trailer], [movie]);

        expect(playTitle).toHaveBeenLastCalledWith(
            expect.objectContaining(movie)
        );
    });

    test('should play a title again if its menu has no video', async () => {
        playTitle
            .mockResolvedValueOnce({ hasEnded: false, positionTicks: 5 })
            .mockResolvedValueOnce(null);

        const { disc } = await open([movie]);

        disc.press('Enter');
        server.showVideo(movie);
        await vi.advanceTimersByTimeAsync(0);

        expect(playTitle).toHaveBeenCalledTimes(2);
    });

    test('should play a title again if its menu showed in between', async () => {
        playTitle
            .mockResolvedValueOnce({ hasEnded: false, positionTicks: 5 })
            .mockResolvedValueOnce(null);
        await open([menu, movie], [menu, movie]);

        expect(playTitle).toHaveBeenCalledTimes(2);
    });

    test('should play a title that the disc repeats after its end', async () => {
        playTitle
            .mockResolvedValueOnce({ hasEnded: true, positionTicks: 9 })
            .mockResolvedValueOnce(null);
        await open([movie], [movie]);

        expect(playTitle).toHaveBeenCalledTimes(2);
    });

    test('should tell when the disc comes to a menu', async () => {
        playTitle.mockImplementation(async () => {
            expect(onMenu).not.toHaveBeenCalled();

            return { hasEnded: true, positionTicks: 9 };
        });
        await open([trailer], [movie], [menu]);

        expect(playTitle).toHaveBeenCalledTimes(2);
        expect(onMenu).toHaveBeenCalledTimes(1);

        // The next menu is not the one that the title led to.
        server.showVideo(menu);
        await vi.advanceTimersByTimeAsync(0);
        expect(onMenu).toHaveBeenCalledTimes(2);
    });

    test('should not show a menu that something else replaces', async () => {
        const { disc, onEnd } = await open();

        onMenu.mockImplementationOnce(() => disc.close());
        server.showVideo(menu);
        await vi.advanceTimersByTimeAsync(0);

        expect(playBackground).not.toHaveBeenCalled();
        expect(onEnd).toHaveBeenCalledExactlyOnceWith();
        expect(server.openConnections).toBe(0);
    });

    test('should give the decoder back before a title starts', async () => {
        playTitle.mockImplementation(async () => {
            expect(backgrounds).toHaveLength(1);
            expect(backgrounds[0].isStopped).toBe(true);
            expect(screen.isRemoved).toBe(true);

            return null;
        });

        const { onEnd } = await open([menu, movie]);

        expect(onEnd).toHaveBeenCalledExactlyOnceWith();
        expect(playTitle).toHaveBeenCalledTimes(1);
    });

    test('should tell the disc the language, and how titles ended', async () => {
        playTitle
            .mockResolvedValueOnce({ hasEnded: true, positionTicks: 9 })
            .mockResolvedValueOnce({ hasEnded: false, positionTicks: 5 })
            .mockResolvedValueOnce(null);
        await open([movie], [menu, movie], [menu, movie]);

        expect(getRequests('POST')).toEqual([
            'Videos/item/BlurayMenu?language=de',
            'BlurayMenus/session/TitleEnded?number=1',
            'BlurayMenus/session/Menu?number=3&positionTicks=5'
        ]);
    });

    test('should follow a disc that goes on during a title', async () => {
        const result = defer<DiscTitleResult>();

        playTitle.mockReturnValueOnce(result.promise);
        await open([movie]);
        server.showVideo(menu);
        await vi.advanceTimersByTimeAsync(0);
        // The device may only be able to decode the title.
        expect(playBackground).not.toHaveBeenCalled();

        result.resolve({ hasEnded: true, positionTicks: 9 });
        await vi.advanceTimersByTimeAsync(0);
        expect(playBackground).toHaveBeenCalledTimes(1);
        // The disc knows nothing of this title anymore.
        expect(getRequests('POST')).toHaveLength(1);
    });

    test('should go on after a network failure', async () => {
        const { onEnd } = await open([menu]);

        server.disconnect();
        server.isReachable = false;
        await vi.advanceTimersByTimeAsync(20000);
        server.isReachable = true;
        await vi.advanceTimersByTimeAsync(2000);

        // The video that it repeats is still playing.
        expect(server.connections).toBe(2);
        expect(playBackground).toHaveBeenCalledTimes(1);

        server.showVideo(menu);
        await vi.advanceTimersByTimeAsync(0);
        expect(playBackground).toHaveBeenCalledTimes(2);
        expect(onEnd).not.toHaveBeenCalled();
        expect(reportFailure).not.toHaveBeenCalled();

        // The next failure may last as long.
        await vi.advanceTimersByTimeAsync(30000);
        server.disconnect();
        await vi.advanceTimersByTimeAsync(2000);
        expect(server.connections).toBe(3);
        expect(onEnd).not.toHaveBeenCalled();
    });

    test('should try again after an error of the server', async () => {
        server.status = 500;
        await open([menu]);
        expect(server.connections).toBe(1);
        expect(playBackground).not.toHaveBeenCalled();

        server.status = 200;
        await vi.advanceTimersByTimeAsync(2000);
        expect(playBackground).toHaveBeenCalledTimes(1);
    });

    test('should try again if there is no answer', async () => {
        server.isAnswering = false;
        await open();
        await vi.advanceTimersByTimeAsync(9000);
        expect(server.connections).toBe(1);

        server.isAnswering = true;
        await vi.advanceTimersByTimeAsync(3000);
        expect(server.connections).toBe(2);
        expect(server.openConnections).toBe(1);
    });

    test('should give a menu time that has yet to show something', async () => {
        await open();
        await vi.advanceTimersByTimeAsync(15000);

        expect(server.connections).toBe(1);
    });

    test('should not start a repeated title again', async () => {
        playTitle.mockResolvedValueOnce({ hasEnded: true, positionTicks: 9 });
        await open([movie]);
        server.disconnect();
        await vi.advanceTimersByTimeAsync(2000);

        expect(server.connections).toBe(2);
        expect(playTitle).toHaveBeenCalledTimes(1);
    });

    test('should keep the connection while a title plays', async () => {
        playTitle.mockReturnValue(new Promise(() => undefined));
        await open([movie]);
        server.disconnect();
        await vi.advanceTimersByTimeAsync(2000);

        expect(server.connections).toBe(2);
        expect(playTitle).toHaveBeenCalledTimes(1);
    });

    test('should notice a connection that has gone silent', async () => {
        await open([menu]);
        await vi.advanceTimersByTimeAsync(30000);
        server.keepAlive();
        await vi.advanceTimersByTimeAsync(30000);
        expect(server.connections).toBe(1);

        await vi.advanceTimersByTimeAsync(12000);
        expect(server.connections).toBe(2);
    });

    test('should get a picture again that could not be drawn', async () => {
        const { onEnd } = await open([menu]);

        decode.mockRejectedValueOnce(new Error('out of memory'));
        server.showPicture();
        await vi.advanceTimersByTimeAsync(5000);

        expect(server.connections).toBe(2);
        expect(server.openConnections).toBe(1);
        expect(context.drawImage).toHaveBeenCalledTimes(1);
        expect(onEnd).not.toHaveBeenCalled();
    });

    test('should fail if pictures still can not be drawn', async () => {
        const { onEnd } = await open([menu]);

        decode.mockRejectedValue(new Error('out of memory'));
        server.showPicture();
        await vi.advanceTimersByTimeAsync(60000);

        expect(server.connections).toBe(4);
        expect(onEnd).toHaveBeenCalledExactlyOnceWith(expect.any(Error));
    });

    test('should fail once the menu has ended', async () => {
        const { onEnd } = await open([menu]);

        server.status = 404;
        server.disconnect();
        await vi.advanceTimersByTimeAsync(2000);

        expect(onEnd).toHaveBeenCalledExactlyOnceWith(expect.any(Error));
        expect(backgrounds[0].isStopped).toBe(true);
        expect(screen.isRemoved).toBe(true);
    });

    describe('without a connection during a title', () => {
        let onEnd: ReturnType<typeof vi.fn>;
        let result: ReturnType<typeof defer<DiscTitleResult>>;

        beforeEach(async () => {
            result = defer<DiscTitleResult>();
            playTitle.mockReturnValueOnce(result.promise);
            ({ onEnd } = await open([movie]));
            server.isReachable = false;
            server.disconnect();
            await vi.advanceTimersByTimeAsync(3600000);
        });

        test('should still have the menu once the device is back', async () => {
            server.isReachable = true;
            await vi.advanceTimersByTimeAsync(5000);
            expect(server.connections).toBe(2);

            result.resolve({ hasEnded: false, positionTicks: 5 });
            server.showVideo(menu);
            await vi.advanceTimersByTimeAsync(0);

            expect(playBackground).toHaveBeenCalledTimes(1);
            expect(onEnd).not.toHaveBeenCalled();
        });

        test('should wait for the server as in any menu once the title is over', async () => {
            result.resolve({ hasEnded: true, positionTicks: 9 });
            await vi.advanceTimersByTimeAsync(29000);
            expect(onEnd).not.toHaveBeenCalled();

            await vi.advanceTimersByTimeAsync(8000);
            expect(onEnd).toHaveBeenCalledExactlyOnceWith(expect.any(Error));
        });
    });

    test('should fail if the server stays away', async () => {
        const { onEnd } = await open([menu]);

        server.isReachable = false;
        server.disconnect();
        await vi.advanceTimersByTimeAsync(29000);
        expect(onEnd).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(5000);
        expect(onEnd).toHaveBeenCalledExactlyOnceWith(expect.any(Error));
    });

    test('should fail after a title if the menu has ended by then', async () => {
        const result = defer<DiscTitleResult>();

        playTitle.mockReturnValueOnce(result.promise);

        const { onEnd } = await open([movie]);

        server.status = 404;
        server.disconnect();
        await vi.advanceTimersByTimeAsync(2000);
        expect(onEnd).not.toHaveBeenCalled();

        result.resolve({ hasEnded: true, positionTicks: 9 });
        await vi.advanceTimersByTimeAsync(0);
        expect(onEnd).toHaveBeenCalledExactlyOnceWith(expect.any(Error));
    });

    test('should tell once about a video that can not be shown', async () => {
        const { onEnd } = await open();

        server.showError();
        server.disconnect();
        await vi.advanceTimersByTimeAsync(2000);

        expect(server.connections).toBe(2);
        expect(reportFailure).toHaveBeenCalledTimes(1);
        expect(screen.classes).not.toContain('loading');
        expect(onEnd).not.toHaveBeenCalled();

        server.showVideo(menu);
        await vi.advanceTimersByTimeAsync(0);
        expect(playBackground).toHaveBeenCalledTimes(1);

        server.showError();
        await vi.advanceTimersByTimeAsync(0);
        expect(reportFailure).toHaveBeenCalledTimes(2);
    });

    test('should send keys in the order they were pressed', async () => {
        const { disc } = await open([menu]);
        const answer = defer<unknown>();

        request.mockReturnValueOnce(answer.promise);
        disc.press('Up');
        disc.press('Enter');
        await vi.advanceTimersByTimeAsync(0);
        expect(getRequests('POST').slice(1)).toEqual([
            'BlurayMenus/session/Keys/Up?'
        ]);
        // One that hangs must not hold up the others for long.
        expect(request).toHaveBeenLastCalledWith(
            expect.objectContaining({ timeout: 10000 })
        );

        answer.resolve({});
        await vi.advanceTimersByTimeAsync(0);
        expect(getRequests('POST').slice(1)).toEqual([
            'BlurayMenus/session/Keys/Up?',
            'BlurayMenus/session/Keys/Enter?'
        ]);
    });

    test('should leave out a key that does not arrive', async () => {
        const { disc, onEnd } = await open([menu]);

        request.mockRejectedValueOnce(new Error('Network Error'));
        disc.press('Up');
        disc.press('Enter');
        await vi.advanceTimersByTimeAsync(0);

        expect(getRequests('POST').slice(1)).toEqual([
            'BlurayMenus/session/Keys/Up?',
            'BlurayMenus/session/Keys/Enter?'
        ]);
        expect(onEnd).not.toHaveBeenCalled();
    });

    test('should fail if a key arrives after the menu has ended', async () => {
        const { disc, onEnd } = await open([menu]);

        request.mockRejectedValueOnce(
            Object.assign(new Error('failed'), { response: { status: 404 } })
        );
        disc.press('Up');
        await vi.advanceTimersByTimeAsync(0);

        expect(onEnd).toHaveBeenCalledExactlyOnceWith(expect.any(Error));
    });

    test('should ignore keys before there is a menu', async () => {
        const disc = new BlurayMenu(
            api,
            { Id: 'item' },
            { onMenu, playTitle, reportFailure }
        );

        request.mockReturnValueOnce(defer().promise);
        disc.run();
        disc.press('Up');
        await vi.advanceTimersByTimeAsync(0);

        // That is the one that starts the menu.
        expect(getRequests('POST')).toHaveLength(1);
    });

    test('should forget the keys when it gets closed', async () => {
        const { disc } = await open([menu]);
        const answer = defer<unknown>();

        request.mockReturnValueOnce(answer.promise);
        disc.press('Up');
        disc.press('Enter');
        await vi.advanceTimersByTimeAsync(0);
        disc.close();
        answer.resolve({});
        await vi.advanceTimersByTimeAsync(0);

        expect(getRequests('POST').slice(1)).toEqual([
            'BlurayMenus/session/Keys/Up?'
        ]);
    });

    test.each([
        [true, 'TitleEnded?number=1'],
        [false, 'Menu?number=1&positionTicks=9']
    ])(
        'should insist on telling how a title ended (%s)',
        async (hasEnded, path) => {
            playTitle.mockImplementationOnce(async () => {
                request
                    .mockRejectedValueOnce(new Error('Network Error'))
                    .mockRejectedValueOnce(new Error('timeout'));

                return { hasEnded, positionTicks: 9 };
            });

            const { onEnd } = await open([movie]);

            // It doesn't flood the network while that is down.
            expect(getRequests('POST')).toHaveLength(2);

            await vi.advanceTimersByTimeAsync(5000);
            expect(getRequests('POST').slice(1)).toEqual(
                Array(3).fill(`BlurayMenus/session/${path}`)
            );
            expect(onEnd).not.toHaveBeenCalled();
        }
    );

    test('should fail if it can not tell how a title ended', async () => {
        playTitle.mockImplementationOnce(async () => {
            request.mockRejectedValue(new Error('Network Error'));

            return { hasEnded: true, positionTicks: 9 };
        });

        const { onEnd } = await open([movie]);

        await vi.advanceTimersByTimeAsync(29000);
        expect(onEnd).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(5000);
        expect(onEnd).toHaveBeenCalledExactlyOnceWith(expect.any(Error));
    });

    test('should end when it gets closed', async () => {
        const { disc, onEnd } = await open([menu]);

        // The menu starts a title in the same moment.
        server.showVideo(movie);
        disc.close();
        await vi.advanceTimersByTimeAsync(0);

        expect(playTitle).not.toHaveBeenCalled();
        expect(onEnd).toHaveBeenCalledExactlyOnceWith();
        expect(backgrounds[0].isStopped).toBe(true);
        expect(screen.isRemoved).toBe(true);
        expect(server.openConnections).toBe(0);
        expect(getRequests('DELETE')).toHaveLength(1);

        // Nothing connects to it anymore, or passes on keys.
        disc.press('Up');
        await vi.advanceTimersByTimeAsync(60000);
        expect(server.connections).toBe(1);
        expect(getRequests('POST')).toHaveLength(1);
    });

    test('should end a session that starts after it was closed', async () => {
        const disc = new BlurayMenu(
            api,
            { Id: 'item' },
            { onMenu, playTitle, reportFailure }
        );
        const answer = defer<unknown>();

        request.mockReturnValueOnce(answer.promise);

        const run = disc.run();

        disc.close();
        answer.resolve({ data: { SessionId: 'session' } });
        await run;

        expect(addDiscMenuScreen).not.toHaveBeenCalled();
        expect(server.connections).toBe(0);
        expect(getRequests('DELETE')).toEqual(['BlurayMenus/session?']);
    });
});
