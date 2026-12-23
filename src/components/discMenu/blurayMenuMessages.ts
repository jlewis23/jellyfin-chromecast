/** The video that a Blu-ray menu wants to show. */
export interface BlurayMenuVideo {
    /** Goes up with each video that the menu shows. */
    Number: number;
    MediaSourceId: string;
    RunTimeTicks: number;
    StartPositionTicks: number;
    /** Where to go on after the end, if the video loops. */
    LoopPositionTicks?: number | null;
    /** The tracks that the disc chose, by its settings or in its menus. */
    AudioStreamIndex?: number | null;
    /** A track of -1 means no subtitles. */
    SubtitleStreamIndex?: number | null;
    /**
     * Whether this is a title to play by itself, such as the movie, and not
     * part of the menu.
     */
    IsTitle: boolean;
}

export type BlurayMenuMessage =
    /** The size of the menu's graphics, which start out transparent. */
    | { type: 'size'; width: number; height: number }
    /** The new picture of an area of the graphics. */
    | { type: 'picture'; left: number; top: number; picture: Blob }
    | { type: 'video'; video: BlurayMenuVideo }
    /** The menu, or the video that it wants to show, has failed. */
    | { type: 'error'; reason: string };

/** A letter for the type, and the content's length. */
const HEADER_SIZE = 5;

/**
 * Read one message
 * @param type - the letter it starts with
 * @param content - its content
 * @returns the message, or null if it only keeps the connection open
 */
function parseMessage(
    type: string,
    content: Uint8Array<ArrayBuffer>
): BlurayMenuMessage | null {
    const view = new DataView(content.buffer);

    switch (type) {
        case 'S':
            return {
                height: view.getUint16(2, true),
                type: 'size',
                width: view.getUint16(0, true)
            };
        case 'O':
            return {
                left: view.getUint16(0, true),
                picture: new Blob([content.subarray(4)], { type: 'image/png' }),
                top: view.getUint16(2, true),
                type: 'picture'
            };
        case 'V':
            return {
                type: 'video',
                video: JSON.parse(new TextDecoder().decode(content))
            };
        case 'E':
            return { reason: new TextDecoder().decode(content), type: 'error' };
        default:
            return null;
    }
}

/** Puts together the messages of a Blu-ray menu, which arrive in any pieces. */
export class BlurayMenuMessageReader {
    private data = new Uint8Array(0);

    /**
     * Take in what has arrived
     * @param piece - the next piece of what the server sends
     * @returns the messages that are complete now
     */
    read(piece: Uint8Array): BlurayMenuMessage[] {
        const messages: BlurayMenuMessage[] = [];
        const data = new Uint8Array(this.data.length + piece.length);

        data.set(this.data);
        data.set(piece, this.data.length);

        const view = new DataView(data.buffer);
        let start = 0;

        while (data.length >= start + HEADER_SIZE) {
            const contentStart = start + HEADER_SIZE;
            const end = contentStart + view.getUint32(start + 1, true);

            if (data.length < end) {
                break;
            }

            const message = parseMessage(
                String.fromCharCode(data[start]),
                // A copy, since pictures are decoded later.
                data.slice(contentStart, end)
            );

            if (message) {
                messages.push(message);
            }

            start = end;
        }

        this.data = data.subarray(start);

        return messages;
    }
}
