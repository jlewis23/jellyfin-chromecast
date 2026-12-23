import { describe, expect, test } from 'vitest';
import { hasTitleEnded } from '../hasTitleEnded';

describe('hasTitleEnded', () => {
    const second = 10000000;

    test('should accept a stop close to the end', () => {
        expect(hasTitleEnded(60 * second, 60 * second)).toBe(true);
        expect(hasTitleEnded(58 * second, 60 * second)).toBe(true);
    });

    test('should not take an early stop for the end', () => {
        expect(hasTitleEnded(30 * second, 60 * second)).toBe(false);
        expect(hasTitleEnded(0, 60 * second)).toBe(false);
    });

    test('should not allow more for long titles', () => {
        expect(hasTitleEnded(7190 * second, 7200 * second)).toBe(false);
    });

    test('should allow less for short titles', () => {
        expect(hasTitleEnded(3 * second, 5 * second)).toBe(false);
    });
});
