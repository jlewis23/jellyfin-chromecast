export interface Deferred<T> {
    promise: Promise<T>;
    reject: (err: unknown) => void;
    resolve: (value: T) => void;
}

/**
 * Create a promise that a test settles by itself, such as a late answer
 * @returns the promise, and what settles it
 */
export function defer<T>(): Deferred<T> {
    const deferred: Partial<Deferred<T>> = {};

    deferred.promise = new Promise<T>((resolve, reject) => {
        deferred.reject = reject;
        deferred.resolve = resolve;
    });

    return deferred as Deferred<T>;
}
