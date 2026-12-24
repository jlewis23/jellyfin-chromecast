/**
 * Check whether a title played to its end, rather than being stopped
 * @param positionTicks - position it stopped at
 * @param runTimeTicks - its playing time
 * @returns `true` if it ended
 */
export function hasTitleEnded(
    positionTicks: number,
    runTimeTicks: number
): boolean {
    // Players rarely stop at the exact end, and a disc's own playing times are
    // approximate.
    const toleranceTicks = 30000000;

    return (
        positionTicks >=
        runTimeTicks - Math.min(toleranceTicks, runTimeTicks / 10)
    );
}
