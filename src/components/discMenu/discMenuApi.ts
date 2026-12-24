import type { Api } from '@jellyfin/sdk';

/**
 * Send a request that the SDK has no function for, such as those about the
 * menus of discs
 * @param api - connection to the server
 * @param method - method of the request
 * @param path - its path
 * @param params - its parameters
 * @param timeout - how long to wait for the answer, in milliseconds
 * @returns the answer
 */
export async function sendRequest<T>(
    api: Api,
    method: 'DELETE' | 'POST',
    path: string,
    params?: object,
    timeout?: number
): Promise<T> {
    const response = await api.axiosInstance.request<T>({
        headers: { Authorization: api.authorizationHeader },
        method,
        timeout,
        url: api.getUri(path, params)
    });

    return response.data;
}

/**
 * Send a request that may be the last one. The browser still completes it if
 * the app closes meanwhile.
 * @param api - connection to the server
 * @param method - method of the request
 * @param path - its path
 */
export async function sendLastRequest(
    api: Api,
    method: 'DELETE',
    path: string
): Promise<void> {
    const response = await fetch(api.getUri(path), {
        headers: { Authorization: api.authorizationHeader },
        keepalive: true,
        method
    });

    if (!response.ok) {
        throw new Error(`The server answered ${response.status}`);
    }
}

/**
 * Get the HTTP status that a request failed with
 * @param err - what the request threw
 * @returns the status, or undefined if the server didn't answer
 */
export function getErrorStatus(err: unknown): number | undefined {
    return (err as { response?: { status?: number } } | undefined)?.response
        ?.status;
}
