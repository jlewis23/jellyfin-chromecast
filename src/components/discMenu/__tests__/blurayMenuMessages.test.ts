import { describe, expect, test } from 'vitest';
import {
    type BlurayMenuMessage,
    BlurayMenuMessageReader
} from '../blurayMenuMessages';

describe('BlurayMenuMessageReader', () => {
    const createMessage = (type: string, content: number[]): number[] => [
        type.charCodeAt(0),
        content.length & 0xff,
        content.length >> 8,
        0,
        0,
        ...content
    ];

    const encode = (text: string): number[] => [
        ...new TextEncoder().encode(text)
    ];

    const read = (data: number[], pieceSize: number): BlurayMenuMessage[] => {
        const reader = new BlurayMenuMessageReader();
        const messages: BlurayMenuMessage[] = [];

        for (let i = 0; i < data.length; i += pieceSize) {
            messages.push(
                ...reader.read(new Uint8Array(data.slice(i, i + pieceSize)))
            );
        }

        return messages;
    };

    const video = {
        IsTitle: true,
        MediaSourceId: 'abc',
        Number: 1,
        RunTimeTicks: 20,
        StartPositionTicks: 10
    };
    const data = [
        ...createMessage('S', [0x80, 0x07, 0x38, 0x04]),
        ...createMessage('K', []),
        ...createMessage('O', [0x2c, 0x01, 0x05, 0x00, 1, 2, 3]),
        ...createMessage('V', encode(JSON.stringify(video))),
        ...createMessage('E', encode('Für Elise'))
    ];

    test.each([1, 7, 1000])(
        'should read messages that arrive in pieces of %i bytes',
        async (pieceSize) => {
            const messages = read(data, pieceSize);

            expect(messages).toEqual([
                { height: 1080, type: 'size', width: 1920 },
                expect.objectContaining({ left: 300, top: 5, type: 'picture' }),
                { type: 'video', video },
                { reason: 'Für Elise', type: 'error' }
            ]);

            const { picture } = messages[1] as { picture: Blob };

            expect([...new Uint8Array(await picture.arrayBuffer())]).toEqual([
                1, 2, 3
            ]);
        }
    );

    test('should wait for the rest of a message', () => {
        const messages = read(data.slice(0, -1), 1000);

        expect(messages.map((message) => message.type)).toEqual([
            'size',
            'picture',
            'video'
        ]);
    });
});
