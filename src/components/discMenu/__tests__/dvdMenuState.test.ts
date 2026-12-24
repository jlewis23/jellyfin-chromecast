import { describe, expect, test } from 'vitest';
import {
    type DvdMenuButton,
    type DvdMenuState,
    getNextButton
} from '../dvdMenuState';

describe('getNextButton', () => {
    const createButton = (
        up: number,
        down: number,
        left: number,
        right: number
    ): DvdMenuButton => ({
        ButtonDown: down,
        ButtonLeft: left,
        ButtonRight: right,
        ButtonUp: up,
        Height: 10,
        Left: 0,
        PressOnSelect: false,
        Top: 0,
        Width: 10
    });

    const menu: DvdMenuState = {
        AspectRatio: 16 / 9,
        Buttons: [createButton(2, 2, 1, 5), createButton(1, 1, 0, 2)],
        Height: 480,
        Number: 1,
        RunTimeTicks: 0,
        SelectedButton: 1,
        SessionId: 'session',
        StartPositionTicks: 0,
        TitleNumber: 0,
        Type: 'Menu',
        Width: 720
    };

    test("should follow the disc's links between buttons", () => {
        expect(getNextButton(menu, 1, 'Down')).toBe(2);
        expect(getNextButton(menu, 2, 'Up')).toBe(1);
        expect(getNextButton(menu, 1, 'Left')).toBe(1);
    });

    test('should stay put when a link leads nowhere', () => {
        expect(getNextButton(menu, 1, 'Right')).toBe(1);
        expect(getNextButton(menu, 2, 'Left')).toBe(2);
    });

    test('should stay put for the key that presses a button', () => {
        expect(getNextButton(menu, 2, 'Enter')).toBe(2);
    });

    test('should stay put in a menu without buttons', () => {
        expect(getNextButton({ ...menu, Buttons: [] }, 0, 'Down')).toBe(0);
    });
});
