// The light build has no types of its own, but its API is that of the full one.
declare module 'hls.js/light' {
    export * from 'hls.js';
    export { default } from 'hls.js';
}
