/**
 * App versions on per-account state requests. Every request names the app version that sent it (MAJOR.MINOR.PATCH
 * in `x-client-version`). A Worker refuses versions below its configured minimum, and requests naming no valid
 * version, so an outdated app reloads into the current build before it changes any state.
 */
/** Header naming the app version (MAJOR.MINOR.PATCH) that sent a state request. */
export const CLIENT_VERSION_HEADER = "x-client-version";
/** Parses MAJOR.MINOR.PATCH (surrounding spaces ignored); null for anything else. */
export function parseVersion(version) {
    const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version.trim());
    return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}
/** Negative, zero or positive as `a` is older than, the same as or newer than `b`. */
export function compareVersions(a, b) {
    return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}
/**
 * The minimum in force: `configured`, but never above `deployed` (the version of the app the Worker serves), so
 * a minimum set too high can't refuse the current app. Unset, blank or malformed sets none; a malformed value
 * is reported through `warn`.
 */
export function effectiveMinimum(configured, deployed, warn = (message, value) => {
    console.warn(message, value);
}) {
    if (!configured?.trim())
        return null;
    const minimum = parseVersion(configured);
    if (!minimum) {
        warn("The minimum client version is not MAJOR.MINOR.PATCH; no minimum applied", configured);
        return null;
    }
    const current = parseVersion(deployed);
    return current && compareVersions(minimum, current) > 0 ? current : minimum;
}
/**
 * Whether a request naming `sent` as its version must update first: it names no valid version, or one below
 * `minimum` (from `effectiveMinimum`).
 */
export function mustUpdate(sent, minimum) {
    const version = parseVersion(sent ?? "");
    if (!version)
        return true;
    return minimum !== null && compareVersions(version, minimum) < 0;
}
