/**
 * Deadlines for network requests. A request that stalls (a connection that stays open but sends nothing, or
 * a body that stops arriving halfway) never fails on its own, so every request the app waits on runs under a
 * deadline that covers sending it and reading its whole body.
 */
/** The deadline passed before the request and its body finished. */
export declare class DeadlineError extends Error {
    constructor();
}
/**
 * Runs `work` with a signal of its own that aborts once `ms` have passed or `outer` aborts, whichever comes
 * first. `work` passes the signal to `fetch`, so it covers both the request and reading the body.
 *
 * The internal controller is kept apart from `outer` (a download's own cancel or skip signal), so the two
 * outcomes stay distinct: when `outer` aborted, the rejection is the abort itself, never a timeout; when only
 * the deadline passed, it is a DeadlineError. `work` is also raced against both, so a body read that doesn't
 * react to the abort can't hold the caller past the deadline.
 */
export declare function withDeadline<T>(ms: number, outer: AbortSignal | undefined, work: (signal: AbortSignal) => Promise<T>): Promise<T>;
