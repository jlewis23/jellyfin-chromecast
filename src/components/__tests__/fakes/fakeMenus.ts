import type { BaseItemDto } from '@jellyfin/sdk/lib/generated-client';
import { vi } from 'vitest';
import type {
    DiscMenu,
    DiscMenuHost,
    DiscMenuVideo
} from '../../discMenu/discMenu';
import { defer } from './defer';

/** The menus that were opened, in order. */
export const menus: FakeMenu[] = [];

/** A menu that does what a test tells it. */
export class FakeMenu implements DiscMenu {
    readonly host: DiscMenuHost;
    readonly item: BaseItemDto;
    readonly language: string | undefined;
    readonly onEnd = defer<undefined>();
    readonly close = vi.fn(() => this.onEnd.resolve(undefined));
    readonly press = vi.fn();
    readonly run = vi.fn(() => this.onEnd.promise);
    getVideo?: () => DiscMenuVideo | null;

    constructor(
        _api: unknown,
        item: BaseItemDto,
        host: DiscMenuHost,
        language?: string
    ) {
        this.host = host;
        this.item = item;
        this.language = language;
        menus.push(this);
    }
}

export class FakeBlurayMenu extends FakeMenu {}
export class FakeDvdMenu extends FakeMenu {}
