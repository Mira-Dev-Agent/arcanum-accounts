/**
 * Validation of Cloudflare Access assertions (`Cf-Access-Jwt-Assertion`), shared by each app's Worker and signer
 * so both accept exactly the same tokens:
 * - RS256 only, signed by a key from the team's `/cdn-cgi/access/certs`;
 * - the issuer equals the team origin (trailing slashes ignored on both sides);
 * - `aud` is a string or an array of strings and includes the application's audience tag;
 * - `exp` is required, `nbf` is honoured when present, both with 60 seconds of leeway;
 * - `type` is `"app"` (an Access application token);
 * - the token names exactly one subject: a non-empty `email` (a person, normalized lower-cased and trimmed),
 *   or a non-empty `common_name` that is one of the configured service client IDs (a service token). A
 *   token with both, or with neither, fails. Who may sign in is decided by the Access policy; this check
 *   only requires a well-formed, current application token for this application.
 * Any malformed value, including `null` where a number or string belongs, fails validation.
 *
 * Signing keys are cached per verifier for an hour. Refreshes are coalesced (concurrent callers for the same team
 * share one fetch), time-bounded, and rate-limited: an unknown key ID triggers at most one refresh a minute, and
 * after a failed fetch no new fetch starts for 10 seconds. A token is reported invalid for an unknown key only
 * after a refresh it triggered found usable keys without it; a failed, backed-off, rate-limited or empty refresh
 * reports `unavailable`.
 *
 * `checkClaims` holds the claim rules, for code that verifies signatures itself.
 *
 * Uses only `fetch`, Web Crypto, `TextDecoder` and `atob`, so it runs in Node and in workers alike.
 */
import { base64UrlDecode } from "./base64url.js";

export { base64UrlDecode, base64UrlEncode } from "./base64url.js";

const LEEWAY_SECONDS = 60;
const KEY_TTL_MS = 60 * 60 * 1000;
const UNKNOWN_KID_REFRESH_MS = 60 * 1000;
const FAILURE_BACKOFF_MS = 10 * 1000;
const FETCH_TIMEOUT_MS = 2000;

export interface AccessJwtConfig {
  /** Team origin with scheme, e.g. `https://<team>.cloudflareaccess.com`. */
  teamOrigin: string;
  /** The Access application's audience (AUD) tag. */
  audience: string;
  /** Client IDs of the Access service tokens accepted as a subject (`common_name`); none when empty. */
  serviceClientIds: readonly string[];
}

/** Who a valid token belongs to: a person by normalized email, or a service token by client ID. */
export type AccessIdentity = { kind: "person"; email: string } | { kind: "service"; id: string };

export type AccessJwtResult =
  { ok: true; identity: AccessIdentity } | { ok: false; reason: "unauthenticated" | "unavailable" };

interface KeySet {
  team: string;
  fetchedAt: number;
  keys: Map<string, CryptoKey>;
}

const UNAUTHENTICATED: AccessJwtResult = { ok: false, reason: "unauthenticated" };

/** Decodes a JWT header or payload: strict base64url, then strict UTF-8 JSON. Throws on anything else. */
export function decodeJwtJson(part: string): unknown {
  const bytes = base64UrlDecode(part);
  if (!bytes) throw new Error("bad base64url");
  return JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes));
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The claim rules, for a payload whose signature has already been verified. `team` is the normalized team
 * origin; `now` is in seconds.
 */
export function checkClaims(
  claims: unknown,
  team: string,
  config: { audience: string; serviceClientIds: readonly string[] },
  now: number,
): AccessJwtResult {
  if (!isRecord(claims)) return UNAUTHENTICATED;
  if (typeof claims.iss !== "string" || normalizeOrigin(claims.iss) !== team) return UNAUTHENTICATED;
  const audiences: unknown[] = Array.isArray(claims.aud) ? (claims.aud as unknown[]) : [claims.aud];
  if (!audiences.every((a) => typeof a === "string") || !audiences.includes(config.audience))
    return UNAUTHENTICATED;
  if (typeof claims.exp !== "number" || !Number.isFinite(claims.exp)) return UNAUTHENTICATED;
  if (claims.exp + LEEWAY_SECONDS < now) return UNAUTHENTICATED;
  if ("nbf" in claims) {
    if (typeof claims.nbf !== "number" || !Number.isFinite(claims.nbf)) return UNAUTHENTICATED;
    if (claims.nbf - LEEWAY_SECONDS > now) return UNAUTHENTICATED;
  }
  if (claims.type !== "app") return UNAUTHENTICATED;
  // A service token's assertion carries its client ID as `common_name` and an empty or missing email.
  if ("email" in claims && typeof claims.email !== "string") return UNAUTHENTICATED;
  if ("common_name" in claims && typeof claims.common_name !== "string") return UNAUTHENTICATED;
  const email = typeof claims.email === "string" ? claims.email.trim().toLowerCase() : "";
  const commonName = typeof claims.common_name === "string" ? claims.common_name.trim() : "";
  if (email && commonName) return UNAUTHENTICATED;
  if (email) return { ok: true, identity: { kind: "person", email } };
  const services = config.serviceClientIds.map((id) => id.trim()).filter(Boolean);
  if (commonName && services.includes(commonName))
    return { ok: true, identity: { kind: "service", id: commonName } };
  return UNAUTHENTICATED;
}

/** Splits a comma-separated setting into trimmed, non-empty entries. */
export const listSetting = (value: string | undefined): string[] =>
  (value ?? "")
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);

export const normalizeOrigin = (origin: string): string => origin.trim().replace(/\/+$/, "");

export class AccessJwtVerifier {
  private keySet: KeySet | null = null;
  private inFlight: { team: string; keys: Promise<KeySet> } | null = null;
  private lastFailure = 0;
  /** When an unknown key ID last caused a refresh; ordinary cache fills don't count. */
  private lastUnknownKidRefresh = 0;

  constructor(
    private readonly fetchImpl: typeof fetch = (input, init) => fetch(input, init),
    // Read on every call, so a clock replaced after construction (fake timers in tests) is honoured.
    private readonly now: () => number = () => Date.now(),
  ) {}

  private async fetchKeys(team: string): Promise<KeySet> {
    const response = await this.fetchImpl(`${team}/cdn-cgi/access/certs`, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      // "manual" rather than "error": Workers reject `redirect: "error"` with a TypeError before sending anything
      // unless the compatibility date is 2026-12-22 or later (or `fetch_redirect_error` is set). A redirect comes
      // back as its 3xx (or an opaque redirect), which is not `ok`, so it counts as a failed fetch and is never
      // followed.
      redirect: "manual",
    });
    if (!response.ok) throw new Error(`Access certs: HTTP ${String(response.status)}`);
    const body = (await response.json()) as unknown;
    const keys = new Map<string, CryptoKey>();
    const list = isRecord(body) && Array.isArray(body.keys) ? (body.keys as unknown[]) : [];
    for (const jwk of list) {
      if (!isRecord(jwk) || typeof jwk.kid !== "string" || jwk.kty !== "RSA") continue;
      try {
        const key = await crypto.subtle.importKey(
          "jwk",
          jwk as unknown as JsonWebKey,
          { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
          false,
          ["verify"],
        );
        keys.set(jwk.kid, key);
      } catch {
        // A key Web Crypto can't import is skipped; tokens signed with it fail as unknown keys.
      }
    }
    // A document without usable keys can't settle whether a key ID exists, so it counts as a failed fetch.
    if (keys.size === 0) throw new Error("Access certs: no usable keys");
    return { team, fetchedAt: this.now(), keys };
  }

  /** Starts a refresh, or joins the one already running. */
  private refresh(team: string): Promise<KeySet> {
    if (this.inFlight?.team === team) return this.inFlight.keys;
    const keys = this.fetchKeys(team)
      .then((set) => {
        this.keySet = set;
        return set;
      })
      .catch((error: unknown) => {
        this.lastFailure = this.now();
        throw error;
      })
      .finally(() => {
        if (this.inFlight?.keys === keys) this.inFlight = null;
      });
    this.inFlight = { team, keys };
    return keys;
  }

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
  private async signingKey(team: string, kid: string): Promise<CryptoKey | null> {
    const cached = this.keySet?.team === team ? this.keySet : null;
    const fresh = cached !== null && this.now() - cached.fetchedAt < KEY_TTL_MS;
    if (fresh && cached.keys.has(kid)) return cached.keys.get(kid) ?? null;
    if (this.inFlight?.team === team) return (await this.inFlight.keys).keys.get(kid) ?? null;
    if (fresh && this.now() - this.lastUnknownKidRefresh < UNKNOWN_KID_REFRESH_MS)
      throw new Error("Access certs: unknown key ID shortly after a refresh");
    if (this.now() - this.lastFailure < FAILURE_BACKOFF_MS)
      throw new Error("Access certs: backing off after a failed fetch");
    if (fresh) this.lastUnknownKidRefresh = this.now();
    return (await this.refresh(team)).keys.get(kid) ?? null;
  }

  /** Validates an assertion; succeeds with the token's identity. */
  async verify(token: string, config: AccessJwtConfig): Promise<AccessJwtResult> {
    const team = normalizeOrigin(config.teamOrigin);
    if (!team.startsWith("https://") || !config.audience) return UNAUTHENTICATED;
    const parts = token.split(".");
    if (parts.length !== 3) return UNAUTHENTICATED;
    const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];
    let header: unknown;
    try {
      header = decodeJwtJson(headerPart);
    } catch {
      return UNAUTHENTICATED;
    }
    if (!isRecord(header) || header.alg !== "RS256" || typeof header.kid !== "string") return UNAUTHENTICATED;
    let key: CryptoKey | null;
    try {
      key = await this.signingKey(team, header.kid);
    } catch {
      return { ok: false, reason: "unavailable" };
    }
    if (!key) return UNAUTHENTICATED;
    const signature = base64UrlDecode(signaturePart);
    if (!signature) return UNAUTHENTICATED;
    try {
      const valid = await crypto.subtle.verify(
        "RSASSA-PKCS1-v1_5",
        key,
        signature,
        new TextEncoder().encode(`${headerPart}.${payloadPart}`),
      );
      if (!valid) return UNAUTHENTICATED;
      return checkClaims(decodeJwtJson(payloadPart), team, config, this.now() / 1000);
    } catch {
      return UNAUTHENTICATED;
    }
  }
}

/** The header Access adds to every request it lets through. */
export const ACCESS_ASSERTION_HEADER = "cf-access-jwt-assertion";

/** Validates the Access assertion on `request`; a request without one is unauthenticated. */
export function verifyRequest(
  verifier: AccessJwtVerifier,
  request: Request,
  config: AccessJwtConfig,
): Promise<AccessJwtResult> {
  const token = request.headers.get(ACCESS_ASSERTION_HEADER);
  return token ? verifier.verify(token, config) : Promise.resolve(UNAUTHENTICATED);
}
