/**
 * App versions on per-account state requests. Every request names the app version that sent it (MAJOR.MINOR.PATCH
 * in `x-client-version`). A Worker refuses versions below its configured minimum, and requests naming no valid
 * version, so an outdated app reloads into the current build before it changes any state.
 */
/** Header naming the app version (MAJOR.MINOR.PATCH) that sent a state request. */
export declare const CLIENT_VERSION_HEADER = "x-client-version";
export type Version = readonly [number, number, number];
/** Parses MAJOR.MINOR.PATCH (surrounding spaces ignored); null for anything else. */
export declare function parseVersion(version: string): Version | null;
/** Negative, zero or positive as `a` is older than, the same as or newer than `b`. */
export declare function compareVersions(a: Version, b: Version): number;
/**
 * The minimum in force: `configured`, but never above `deployed` (the version of the app the Worker serves), so
 * a minimum set too high can't refuse the current app. Unset, blank or malformed sets none; a malformed value
 * is reported through `warn`.
 */
export declare function effectiveMinimum(configured: string | undefined, deployed: string, warn?: (message: string, value: string) => void): Version | null;
/**
 * Whether a request naming `sent` as its version must update first: it names no valid version, or one below
 * `minimum` (from `effectiveMinimum`).
 */
export declare function mustUpdate(sent: string | null, minimum: Version | null): boolean;
