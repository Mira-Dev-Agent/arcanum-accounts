export { base64UrlDecode, base64UrlEncode } from "./base64url.js";
export interface AccessJwtConfig {
    /** Team origin with scheme, e.g. `https://<team>.cloudflareaccess.com`. */
    teamOrigin: string;
    /** The Access application's audience (AUD) tag. */
    audience: string;
    /** Client IDs of the Access service tokens accepted as a subject (`common_name`); none when empty. */
    serviceClientIds: readonly string[];
}
/** Who a valid token belongs to: a person by normalized email, or a service token by client ID. */
export type AccessIdentity = {
    kind: "person";
    email: string;
} | {
    kind: "service";
    id: string;
};
export type AccessJwtResult = {
    ok: true;
    identity: AccessIdentity;
} | {
    ok: false;
    reason: "unauthenticated" | "unavailable";
};
/** Decodes a JWT header or payload: strict base64url, then strict UTF-8 JSON. Throws on anything else. */
export declare function decodeJwtJson(part: string): unknown;
/**
 * The claim rules, for a payload whose signature has already been verified. `team` is the normalized team
 * origin; `now` is in seconds.
 */
export declare function checkClaims(claims: unknown, team: string, config: {
    audience: string;
    serviceClientIds: readonly string[];
}, now: number): AccessJwtResult;
/** Splits a comma-separated setting into trimmed, non-empty entries. */
export declare const listSetting: (value: string | undefined) => string[];
export declare const normalizeOrigin: (origin: string) => string;
export declare class AccessJwtVerifier {
    private readonly fetchImpl;
    private readonly now;
    private keySet;
    private inFlight;
    private lastFailure;
    /** When an unknown key ID last caused a refresh; ordinary cache fills don't count. */
    private lastUnknownKidRefresh;
    constructor(fetchImpl?: typeof fetch, now?: () => number);
    private fetchKeys;
    /** Starts a refresh, or joins the one already running. */
    private refresh;
    /**
     * The key for `kid`, or null when a successful refresh with usable keys shows the team doesn't have it.
     * Throws (the caller answers `unavailable`) when no authoritative answer is possible: a refresh failed, is
     * backing off after a failure, returned no usable keys, or was already spent on an unknown key ID this minute.
     * - A fresh set holding the key answers from the cache.
     * - A refresh already running for the team is joined, so concurrent requests for a newly rotated key all wait.
     * - The first unknown key ID refreshes at once, even right after a cache fill, so a key Access starts using just
     *   after the last fetch is picked up instead of refusing valid sessions. Further unknown key IDs within a minute
     *   of that refresh answer `unavailable` (retried by the app), never `unauthenticated`, so a burst of forged key
     *   IDs can't trigger a fetch per request and a real rotation is never mistaken for an expired sign-in.
     */
    private signingKey;
    /** Validates an assertion; succeeds with the token's identity. */
    verify(token: string, config: AccessJwtConfig): Promise<AccessJwtResult>;
}
/** The header Access adds to every request it lets through. */
export declare const ACCESS_ASSERTION_HEADER = "cf-access-jwt-assertion";
/** Validates the Access assertion on `request`; a request without one is unauthenticated. */
export declare function verifyRequest(verifier: AccessJwtVerifier, request: Request, config: AccessJwtConfig): Promise<AccessJwtResult>;
