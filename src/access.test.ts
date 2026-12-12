import { beforeAll, describe, expect, it, vi } from "vitest";
import { AccessJwtVerifier, base64UrlEncode, verifyRequest, type AccessJwtConfig } from "./access.js";

const TEAM = "https://team.example.test";
const AUD = "aud-tag";
const SERVICE = "agent-tests.access";
const config: AccessJwtConfig = { teamOrigin: TEAM, audience: AUD, serviceClientIds: [SERVICE] };

let keys: CryptoKeyPair;
let jwk: JsonWebKey;

beforeAll(async () => {
  keys = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  jwk = { ...(await crypto.subtle.exportKey("jwk", keys.publicKey)), kid: "k1" } as JsonWebKey;
});

const b64 = (value: unknown) => base64UrlEncode(new TextEncoder().encode(JSON.stringify(value)));
const now = () => Math.floor(Date.now() / 1000);
const claims = (extra: Record<string, unknown> = {}) => ({
  iss: TEAM,
  aud: [AUD],
  exp: now() + 300,
  type: "app",
  email: "Reader@Example.test",
  ...extra,
});

async function token(payload: Record<string, unknown>, kid = "k1"): Promise<string> {
  const head = `${b64({ alg: "RS256", kid })}.${b64(payload)}`;
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    keys.privateKey,
    new TextEncoder().encode(head),
  );
  return `${head}.${base64UrlEncode(new Uint8Array(signature))}`;
}

const certs = () => vi.fn(() => Promise.resolve(Response.json({ keys: [jwk] })));

describe("AccessJwtVerifier", () => {
  it("accepts a person, normalizing the email", async () => {
    const result = await new AccessJwtVerifier(certs()).verify(await token(claims()), config);
    expect(result).toEqual({ ok: true, identity: { kind: "person", email: "reader@example.test" } });
  });

  it("accepts only listed service tokens", async () => {
    const verifier = new AccessJwtVerifier(certs());
    const service = (id: string) => token(claims({ email: "", common_name: id }));
    expect(await verifier.verify(await service(SERVICE), config)).toEqual({
      ok: true,
      identity: { kind: "service", id: SERVICE },
    });
    expect(await verifier.verify(await service("other.access"), config)).toEqual({
      ok: false,
      reason: "unauthenticated",
    });
  });

  it.each([
    ["another audience", { aud: ["other"] }],
    ["another issuer", { iss: "https://evil.example.test" }],
    ["an expired token", { exp: now() - 600 }],
    ["a token not yet valid", { nbf: now() + 600 }],
    ["no type", { type: undefined }],
    ["an organization token", { type: "org" }],
    ["no subject", { email: "" }],
    ["two subjects", { common_name: SERVICE }],
  ])("refuses %s", async (_name, extra) => {
    const result = await new AccessJwtVerifier(certs()).verify(await token(claims(extra)), config);
    expect(result).toEqual({ ok: false, reason: "unauthenticated" });
  });

  it("refuses a forged signature", async () => {
    const good = await token(claims());
    const [head, , signature] = good.split(".");
    const forged = `${head ?? ""}.${b64(claims({ email: "owner@example.test" }))}.${signature ?? ""}`;
    expect(await new AccessJwtVerifier(certs()).verify(forged, config)).toEqual({
      ok: false,
      reason: "unauthenticated",
    });
  });

  it("fetches signing keys without following redirects, treating a redirect as unavailable", async () => {
    const inits: (RequestInit | undefined)[] = [];
    const fetchImpl = (_url: RequestInfo | URL, init?: RequestInit) => {
      inits.push(init);
      return Promise.resolve(
        new Response(null, { status: 302, headers: { location: "https://elsewhere.test" } }),
      );
    };
    const result = await new AccessJwtVerifier(fetchImpl).verify(await token(claims()), config);
    expect(result).toEqual({ ok: false, reason: "unavailable" });
    expect(inits[0]?.redirect).toBe("manual");
  });

  it("reports unavailable when the keys can't be fetched", async () => {
    const verifier = new AccessJwtVerifier(() => Promise.reject(new TypeError("network")));
    expect(await verifier.verify(await token(claims()), config)).toEqual({
      ok: false,
      reason: "unavailable",
    });
  });

  it("caches keys between verifications", async () => {
    const fetchImpl = certs();
    const verifier = new AccessJwtVerifier(fetchImpl);
    await verifier.verify(await token(claims()), config);
    await verifier.verify(await token(claims()), config);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe("verifyRequest", () => {
  it("reads the assertion header, and treats a request without one as unauthenticated", async () => {
    const verifier = new AccessJwtVerifier(certs());
    const signed = new Request("https://app.test/", {
      headers: { "cf-access-jwt-assertion": await token(claims()) },
    });
    expect((await verifyRequest(verifier, signed, config)).ok).toBe(true);
    expect(await verifyRequest(verifier, new Request("https://app.test/"), config)).toEqual({
      ok: false,
      reason: "unauthenticated",
    });
  });
});

describe("AccessJwtVerifier clock", () => {
  it("reads the current time on every check", async () => {
    const verifier = new AccessJwtVerifier(certs());
    const issued = await token(claims({ exp: now() + 120 }));
    expect((await verifier.verify(issued, config)).ok).toBe(true);
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 10 * 60 * 1000);
    try {
      expect(await verifier.verify(issued, config)).toEqual({ ok: false, reason: "unauthenticated" });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("AccessJwtVerifier key rotation", () => {
  it("picks up a key Access starts using right after the last fetch, then limits further unknown keys", async () => {
    let clock = Date.now();
    const rotated: JsonWebKey = { ...jwk, kid: "k2" } as JsonWebKey;
    let served = [jwk];
    const fetchImpl = vi.fn(() => Promise.resolve(Response.json({ keys: served })));
    const verifier = new AccessJwtVerifier(fetchImpl, () => clock);
    expect((await verifier.verify(await token(claims()), config)).ok).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    // A second later Access signs with a new key: the first unknown key ID refreshes at once.
    served = [jwk, rotated];
    clock += 1000;
    expect((await verifier.verify(await token(claims(), "k2"), config)).ok).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(2);

    // Another unknown key ID within the minute: retried later, never reported as an expired sign-in.
    clock += 1000;
    expect(await verifier.verify(await token(claims(), "k3"), config)).toEqual({
      ok: false,
      reason: "unavailable",
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);

    // After the minute it refreshes again, and a key the team doesn't have is refused.
    clock += 60_000;
    expect(await verifier.verify(await token(claims(), "k3"), config)).toEqual({
      ok: false,
      reason: "unauthenticated",
    });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("doesn't share a refresh in progress between teams", async () => {
    const other = { ...config, teamOrigin: "https://other.example.test" };
    const [forTeam, forOther] = [await token(claims()), await token(claims({ iss: other.teamOrigin }))];
    const urls: string[] = [];
    // Team A's fetch stays open until team B's starts, so B can only finish by fetching its own keys.
    let releaseTeam: () => void = () => undefined;
    const teamHeld = new Promise<void>((resolve) => {
      releaseTeam = resolve;
    });
    const fetchImpl = async (url: RequestInfo | URL) => {
      const href = url instanceof Request ? url.url : url.toString();
      urls.push(href);
      if (href.startsWith(TEAM)) await teamHeld;
      else releaseTeam();
      return Response.json({ keys: [jwk] });
    };
    const verifier = new AccessJwtVerifier(fetchImpl);
    const results = await Promise.all([verifier.verify(forTeam, config), verifier.verify(forOther, other)]);
    expect(results.map((r) => r.ok)).toEqual([true, true]);
    expect(urls).toEqual([
      "https://team.example.test/cdn-cgi/access/certs",
      "https://other.example.test/cdn-cgi/access/certs",
    ]);
  });
});
