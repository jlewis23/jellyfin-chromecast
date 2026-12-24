/**
 * Wait for some time
 * @param time - how long, in milliseconds
 * @returns promise that resolves then
 */
export function wait(time: number): Promise<void> {
    return new Promise((resolve) => {
        setTimeout(resolve, time);
    });
}
