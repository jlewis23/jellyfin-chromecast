import type { DiscMenuKey } from './discMenu';

/** A button of a DVD menu. Buttons are numbered from 1. */
export interface DvdMenuButton {
    Left: number;
    Top: number;
    Width: number;
    Height: number;
    PressOnSelect: boolean;
    ButtonUp: number;
    ButtonDown: number;
    ButtonLeft: number;
    ButtonRight: number;
}

/** Where the server's DVD player is on the disc. */
export interface DvdMenuState {
    SessionId: string;
    /**
     * Goes up with each request that has the disc go on. The server counts only
     * one for each number.
     */
    Number: number;
    Type: 'Stopped' | 'Menu' | 'Title';
    /** The menu screen. Its pictures only change when this does. */
    ScreenId?: string | null;
    Width: number;
    Height: number;
    AspectRatio: number;
    Buttons: DvdMenuButton[];
    SelectedButton: number;
    /** The media source to play for a title. */
    MediaSourceId?: string | null;
    TitleNumber: number;
    RunTimeTicks: number;
    StartPositionTicks: number;
    /** The tracks chosen in the disc's menus, if any were. */
    AudioStreamIndex?: number | null;
    /** A track of -1 means no subtitles. */
    SubtitleStreamIndex?: number | null;
}

/**
 * Find the button that a key leads to. The disc says how its buttons connect.
 * @param state - the menu
 * @param selected - number of the selected button
 * @param key - the key
 * @returns number of the button to select, which is the same one if the key
 * leads nowhere
 */
export function getNextButton(
    state: DvdMenuState,
    selected: number,
    key: DiscMenuKey
): number {
    const button = state.Buttons[selected - 1];

    if (!button) {
        return selected;
    }

    const next = {
        Down: button.ButtonDown,
        Enter: selected,
        Left: button.ButtonLeft,
        Right: button.ButtonRight,
        Up: button.ButtonUp
    }[key];

    return next >= 1 && next <= state.Buttons.length ? next : selected;
}
