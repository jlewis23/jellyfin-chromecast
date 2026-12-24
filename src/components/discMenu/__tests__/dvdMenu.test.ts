import type { Api } from '@jellyfin/sdk';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { DiscTitleResult } from '../discMenu';
import { DvdMenu } from '../dvdMenu';
import type { DvdMenuButton, DvdMenuState } from '../dvdMenuState';
import { defer } from '../../__tests__/fakes/defer';
import { FakeElement } from '../../__tests__/fakes/fakeElement';

const { addDiscMenuScreen } = vi.hoisted(() => ({
    addDiscMenuScreen: vi.fn()
}));

vi.mock('../../documentManager', () => ({
    DocumentManager: { addDiscMenuScreen }
}));

describe('DvdMenu', () => {
    const request = vi.fn();
    const api = {
        accessToken: 'token',
        authorizationHeader: 'authorization',
        axiosInstance: { request },
        getUri: (path: string, params?: Record<string, string>): string =>
            `${path}?${new URLSearchParams(params)}`
    } as unknown as Api;
    const onMenu = vi.fn();
    const playTitle = vi.fn<() => Promise<DiscTitleResult | null>>();
    let images: FakeElement[];
    let screen: FakeElement;

    const createButton = (
        button: Partial<DvdMenuButton>
    ): Partial<DvdMenuButton> => ({
        ButtonDown: 0,
        ButtonLeft: 0,
        ButtonRight: 0,
        ButtonUp: 0,
        PressOnSelect: false,
        ...button
    });

    // Three buttons below each other. The last is pressed by going there.
    const menu = {
        AspectRatio: 4 / 3,
        Buttons: [
            createButton({ ButtonDown: 2 }),
            createButton({ ButtonDown: 3, ButtonUp: 1 }),
            createButton({ ButtonUp: 2, PressOnSelect: true })
        ],
        Number: 1,
        ScreenId: 'main',
        SelectedButton: 1,
        SessionId: 'session',
        Type: 'Menu'
    } as DvdMenuState;
    const stopped = { SessionId: 'session', Type: 'Stopped' } as DvdMenuState;

    const createTitle = (mediaSourceId: string): DvdMenuState =>
        ({
            MediaSourceId: mediaSourceId,
            Number: 2,
            SessionId: 'session',
            Type: 'Title'
        }) as DvdMenuState;

    // Without a status, the server couldn't be reached.
    const createError = (status?: number): Error =>
        Object.assign(new Error('failed'), {
            response: status ? { status } : undefined
        });

    const getRequests = (method: string): string[] =>
        request.mock.calls
            .map(([config]) => config)
            .filter((config) => config.method === method)
            .map((config) => config.url);

    const getPictureUrl = (path: string, params = ''): string =>
        `DvdMenus/session/Screens/${path}?${params}ApiKey=token`;

    const getOverlayUrl = (screenId: string, params: string): string =>
        getPictureUrl(`${screenId}/Overlay`, `${params}&`);

    const getOverlay = (): string => images[1].src;

    /**
     * Run a disc that answers each request with the next of these states
     * @param states - the states
     * @returns the menu, and a function that is called with how it ended
     */
    const open = async (
        ...states: DvdMenuState[]
    ): Promise<{ disc: DvdMenu; onEnd: ReturnType<typeof vi.fn> }> => {
        const disc = new DvdMenu(
            api,
            { Id: 'item' },
            { onMenu, playTitle, reportFailure: vi.fn() },
            'de'
        );
        const onEnd = vi.fn();

        request.mockImplementation(async ({ method }) => ({
            data: method === 'POST' ? states.shift() : undefined
        }));

        const run = async (): Promise<void> => {
            try {
                await disc.run();
                onEnd();
            } catch (err) {
                onEnd(err);
            }
        };

        run();
        await vi.advanceTimersByTimeAsync(0);

        return { disc, onEnd };
    };

    beforeEach(() => {
        vi.useFakeTimers();
        // For the last request, which the browser completes in any case.
        vi.stubGlobal('fetch', async (url: string, options: object) => {
            await request({ ...options, url });

            return { ok: true };
        });
        images = [];
        request.mockReset();
        onMenu.mockReset();
        playTitle.mockReset();
        addDiscMenuScreen.mockReset().mockImplementation(() => {
            screen = new FakeElement();
            screen.classes.add('loading');

            return screen;
        });

        class FakeImage extends FakeElement {
            constructor() {
                super();
                images.push(this);
            }
        }

        vi.stubGlobal('document', { createElement: () => new FakeImage() });
        vi.stubGlobal('Image', FakeImage);
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
    });

    test('should show a menu with its selected button', async () => {
        await open(menu);

        expect(getRequests('POST')).toEqual([
            'Videos/item/DvdMenu?language=de&skipToMenu=true'
        ]);
        expect(request).toHaveBeenCalledWith(
            expect.objectContaining({
                headers: { Authorization: 'authorization' }
            })
        );
        expect(addDiscMenuScreen).toHaveBeenCalledWith(images[0], images[1]);
        expect(images[0].src).toBe(getPictureUrl('main/Background'));
        expect(getOverlay()).toBe(getOverlayUrl('main', 'button=1'));
    });

    test('should load all highlights up front', async () => {
        await open(menu);

        expect(images.slice(2).map((image) => image.src)).toEqual(
            [0, 1, 2, 3].map((button) =>
                getOverlayUrl('main', `button=${button}`)
            )
        );
    });

    test.each(['load', 'error'])(
        'should wait for the background (%s)',
        async (event) => {
            await open(menu);
            expect(screen.classes).toContain('loading');

            images[0].dispatchEvent(new Event(event));
            expect(screen.classes).not.toContain('loading');
        }
    );

    test('should know the shapes of the screen', async () => {
        const { disc } = await open(menu, { ...menu, AspectRatio: 16 / 9 });

        expect(screen.classes).not.toContain('wide');

        disc.press('Enter');
        await vi.advanceTimersByTimeAsync(200);
        expect(screen.classes).toContain('wide');
    });

    test('should move without asking the server', async () => {
        const { disc } = await open(menu);

        disc.press('Down');
        expect(getOverlay()).toBe(getOverlayUrl('main', 'button=2'));

        // This leads nowhere.
        disc.press('Left');
        expect(getOverlay()).toBe(getOverlayUrl('main', 'button=2'));
        expect(getRequests('POST')).toHaveLength(1);
    });

    test('should show for a moment that a button was pressed', async () => {
        const { disc } = await open(menu, { ...menu, ScreenId: 'next' });

        disc.press('Enter');
        await vi.advanceTimersByTimeAsync(199);
        expect(getRequests('POST')[1]).toBe(
            'DvdMenus/session/Buttons/1?number=1'
        );
        expect(getOverlay()).toBe(
            getOverlayUrl('main', 'button=1&pressed=true')
        );

        // The disc has yet to go on.
        disc.press('Down');
        disc.press('Enter');
        await vi.advanceTimersByTimeAsync(1);
        expect(images[0].src).toBe(getPictureUrl('next/Background'));
        expect(getOverlay()).toBe(getOverlayUrl('next', 'button=1'));
        expect(getRequests('POST')).toHaveLength(2);

        disc.press('Down');
        expect(getOverlay()).toBe(getOverlayUrl('next', 'button=2'));
    });

    test('should press a button that the disc presses on arrival', async () => {
        const { disc } = await open(menu, menu);

        disc.press('Down');
        disc.press('Down');

        expect(getRequests('POST')[1]).toBe(
            'DvdMenus/session/Buttons/3?number=1'
        );
    });

    test('should have nothing to press in a menu without buttons', async () => {
        const { disc, onEnd } = await open({
            ...menu,
            Buttons: [],
            SelectedButton: 0
        });

        disc.press('Down');
        disc.press('Enter');
        await vi.advanceTimersByTimeAsync(200);

        expect(getRequests('POST')).toHaveLength(1);
        expect(onEnd).not.toHaveBeenCalled();
    });

    test('should play what the disc goes on with', async () => {
        playTitle
            .mockResolvedValueOnce({ hasEnded: false, positionTicks: 5 })
            .mockResolvedValueOnce({ hasEnded: true, positionTicks: 9 });

        const { disc, onEnd } = await open(
            menu,
            createTitle('trailer'),
            createTitle('movie'),
            stopped
        );
        const menuScreen = screen;

        expect(playTitle).not.toHaveBeenCalled();
        disc.press('Enter');
        await vi.advanceTimersByTimeAsync(200);

        expect(menuScreen.isRemoved).toBe(true);
        expect(playTitle.mock.calls).toEqual([
            [createTitle('trailer')],
            [createTitle('movie')]
        ]);
        expect(getRequests('POST').slice(2)).toEqual([
            'DvdMenus/session/Menu?positionTicks=5&number=2',
            'DvdMenus/session/TitleEnded?number=2'
        ]);
        expect(onEnd).toHaveBeenCalledExactlyOnceWith();
        expect(getRequests('DELETE')).toEqual(['DvdMenus/session?']);
    });

    test('should show the menu again after a title', async () => {
        playTitle.mockResolvedValue({ hasEnded: false, positionTicks: 5 });

        const { disc } = await open(createTitle('movie'), menu);

        expect(addDiscMenuScreen).toHaveBeenCalledTimes(1);
        disc.press('Down');
        expect(getOverlay()).toBe(getOverlayUrl('main', 'button=2'));
    });

    test('should tell when the disc comes to a menu', async () => {
        playTitle.mockImplementation(async () => {
            expect(onMenu).not.toHaveBeenCalled();

            return { hasEnded: true, positionTicks: 9 };
        });
        await open(createTitle('logo'), createTitle('movie'), menu);

        expect(playTitle).toHaveBeenCalledTimes(2);
        expect(onMenu).toHaveBeenCalledTimes(1);
    });

    test('should not show a menu that something else replaces', async () => {
        playTitle.mockImplementation(async () => {
            onMenu.mockImplementationOnce(() => disc.close());

            return { hasEnded: true, positionTicks: 9 };
        });

        const { disc, onEnd } = await open(menu, createTitle('movie'), menu);

        disc.press('Enter');
        await vi.advanceTimersByTimeAsync(200);

        expect(addDiscMenuScreen).toHaveBeenCalledTimes(1);
        expect(onEnd).toHaveBeenCalledExactlyOnceWith();
        expect(getRequests('DELETE')).toHaveLength(1);
    });

    test('should ignore keys until the next menu is there', async () => {
        playTitle.mockImplementation(async () => {
            // The answer to how the title ended takes its time.
            request.mockReturnValueOnce(defer().promise);

            return { hasEnded: true, positionTicks: 9 };
        });

        const { disc } = await open(menu, createTitle('movie'));

        disc.press('Enter');
        await vi.advanceTimersByTimeAsync(200);
        disc.press('Enter');
        await vi.advanceTimersByTimeAsync(200);

        expect(getRequests('POST').slice(1)).toEqual([
            'DvdMenus/session/Buttons/1?number=1',
            'DvdMenus/session/TitleEnded?number=2'
        ]);
    });

    test('should end if there is no menu to go back to', async () => {
        playTitle.mockResolvedValue({ hasEnded: false, positionTicks: 5 });

        const { onEnd } = await open(
            createTitle('movie'),
            createTitle('movie')
        );

        expect(playTitle).toHaveBeenCalledTimes(1);
        expect(onEnd).toHaveBeenCalledExactlyOnceWith();
        expect(getRequests('DELETE')).toHaveLength(1);
    });

    test('should end when a title was left for good', async () => {
        playTitle.mockResolvedValue(null);

        const { onEnd } = await open(createTitle('movie'));

        expect(onEnd).toHaveBeenCalledExactlyOnceWith();
        expect(getRequests('POST')).toHaveLength(1);
        expect(getRequests('DELETE')).toHaveLength(1);
    });

    test('should end when it gets closed', async () => {
        const { disc, onEnd } = await open(menu);

        disc.close();
        await vi.advanceTimersByTimeAsync(0);

        expect(screen.isRemoved).toBe(true);
        expect(onEnd).toHaveBeenCalledExactlyOnceWith();
        expect(getRequests('DELETE')).toHaveLength(1);
    });

    test.each([{ ...menu, ScreenId: 'next' }, createTitle('movie')])(
        'should ignore a late answer after it was closed ($Type)',
        async (state) => {
            const { disc, onEnd } = await open(menu, state);

            disc.press('Enter');
            disc.close();
            await vi.advanceTimersByTimeAsync(200);

            expect(images[0].src).toBe(getPictureUrl('main/Background'));
            expect(playTitle).not.toHaveBeenCalled();
            expect(onEnd).toHaveBeenCalledExactlyOnceWith();
            expect(getRequests('DELETE')).toHaveLength(1);
        }
    );

    test('should end a session that starts after it was closed', async () => {
        const disc = new DvdMenu(
            api,
            { Id: 'item' },
            { onMenu, playTitle, reportFailure: vi.fn() }
        );
        const answer = defer<{ data: DvdMenuState }>();

        request.mockReturnValueOnce(answer.promise);

        const run = disc.run();

        disc.close();
        answer.resolve({ data: menu });
        await run;

        expect(addDiscMenuScreen).not.toHaveBeenCalled();
        expect(getRequests('DELETE')).toEqual(['DvdMenus/session?']);
    });

    test('should fail when the server fails', async () => {
        const { disc, onEnd } = await open(menu);
        const error = createError(404);

        request.mockRejectedValue(error);
        disc.press('Enter');
        await vi.advanceTimersByTimeAsync(200);

        expect(screen.isRemoved).toBe(true);
        expect(onEnd).toHaveBeenCalledExactlyOnceWith(error);
    });

    test('should try again after a title if the network is gone', async () => {
        playTitle.mockImplementation(async () => {
            request
                .mockRejectedValueOnce(createError())
                .mockRejectedValueOnce(createError(502));

            return { hasEnded: true, positionTicks: 9 };
        });
        await open(createTitle('movie'), menu);
        expect(addDiscMenuScreen).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(2000);

        expect(getRequests('POST').slice(1)).toEqual(
            Array(3).fill('DvdMenus/session/TitleEnded?number=2')
        );
        expect(addDiscMenuScreen).toHaveBeenCalledTimes(1);
    });

    test('should try again after a key if the network is gone', async () => {
        playTitle.mockReturnValue(defer<null>().promise);

        const { disc } = await open(menu, createTitle('movie'));

        request.mockRejectedValueOnce(createError());
        disc.press('Enter');
        await vi.advanceTimersByTimeAsync(1000);

        expect(getRequests('POST').slice(1)).toEqual(
            Array(2).fill('DvdMenus/session/Buttons/1?number=1')
        );
        expect(playTitle).toHaveBeenCalledTimes(1);
    });

    test('should give up if the network stays away', async () => {
        const { disc, onEnd } = await open(menu);
        const error = createError();

        request.mockRejectedValue(error);
        disc.press('Enter');
        await vi.advanceTimersByTimeAsync(29000);

        expect(onEnd).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(3000);

        expect(onEnd).toHaveBeenCalledExactlyOnceWith(error);
    });

    test('should stop trying when it gets closed', async () => {
        playTitle.mockImplementation(async () => {
            request.mockRejectedValueOnce(createError());

            return { hasEnded: true, positionTicks: 9 };
        });

        const { disc, onEnd } = await open(createTitle('movie'), menu);

        disc.close();
        await vi.advanceTimersByTimeAsync(1000);

        expect(getRequests('POST')).toHaveLength(2);
        expect(onEnd).toHaveBeenCalledExactlyOnceWith();
        expect(getRequests('DELETE')).toHaveLength(1);
    });
});
