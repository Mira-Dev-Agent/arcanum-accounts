/**
 * Deadlines for network requests. A request that stalls (a connection that stays open but sends nothing, or
 * a body that stops arriving halfway) never fails on its own, so every request the app waits on runs under a
 * deadline that covers sending it and reading its whole body.
 */
/** The deadline passed before the request and its body finished. */
export class DeadlineError extends Error {
    constructor() {
        super("The request took too long");
        this.name = "DeadlineError";
    }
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
export async function withDeadline(ms, outer, work) {
    const controller = new AbortController();
    // An object, so the check after the await isn't narrowed to its starting value.
    const state = { timedOut: false };
    let stop = () => undefined;
    const stopped = new Promise((_resolve, reject) => {
        stop = reject;
    });
    // Rejections of `stopped` are only seen through the race below; this keeps one that lands after the race
    // settled from being reported as unhandled.
    stopped.catch(() => undefined);
    const timer = setTimeout(() => {
        state.timedOut = true;
        controller.abort();
        stop(new DeadlineError());
    }, ms);
    const forward = () => {
        controller.abort();
        stop(outer?.reason ?? new DOMException("Aborted", "AbortError"));
    };
    if (outer?.aborted)
        forward();
    else
        outer?.addEventListener("abort", forward);
    try {
        return await Promise.race([work(controller.signal), stopped]);
    }
    catch (error) {
        if (outer?.aborted)
            throw error;
        if (state.timedOut)
            throw new DeadlineError();
        throw error;
    }
    finally {
        clearTimeout(timer);
        outer?.removeEventListener("abort", forward);
    }
}
