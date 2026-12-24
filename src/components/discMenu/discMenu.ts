/** The keys of a remote control that the menus of discs know. */
export type DiscMenuKey = 'Down' | 'Enter' | 'Left' | 'Right' | 'Up';

/** A title that the menu of a disc starts, such as the movie. */
export interface DiscTitle {
    /** The media source to play. The disc's main title has the item's id. */
    MediaSourceId?: string | null;
    RunTimeTicks: number;
    StartPositionTicks: number;
    /** The tracks chosen in the disc's menus, if any were. */
    AudioStreamIndex?: number | null;
    /** A track of -1 means no subtitles. */
    SubtitleStreamIndex?: number | null;
}

/** Where and how a title came to its end. */
export interface DiscTitleResult {
    /** Whether it played to the end, rather than being stopped. */
    hasEnded: boolean;
    positionTicks: number;
}

/** What a menu needs from the app around it. */
export interface DiscMenuHost {
    /**
     * Takes note that the disc has come to a menu, where it waits for the
     * viewer. This closes the disc if something else is to come next.
     */
    onMenu: () => void;
    /** Plays a title. The result is null if the menu was closed meanwhile. */
    playTitle: (title: DiscTitle) => Promise<DiscTitleResult | null>;
    /** Tells the viewer about a failure that the menu survives. */
    reportFailure: () => void;
}

/** A video that is part of a menu, and comes to an end by itself. */
export interface DiscMenuVideo {
    /** Tells it apart from the menu's other videos. */
    id: string;
    /** How long it still plays, in milliseconds. */
    remainingTime: number;
}

/** The menu of a disc, which the server runs. */
export interface DiscMenu {
    /** Shows the menu and plays its titles, until it ends or gets closed. */
    run: () => Promise<void>;
    press: (key: DiscMenuKey) => void;
    /** Gets what plays in the menu. That can be as long as a movie. */
    getVideo?: () => DiscMenuVideo | null;
    close: () => void;
}
