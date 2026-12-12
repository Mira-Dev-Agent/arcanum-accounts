import { describe, expect, it } from "vitest";
import { stateRefusal } from "./stateApi.js";

const request = (headers: Record<string, string>) => new Request("https://app.test/api/state", { headers });

describe("stateRefusal", () => {
  const check = { scopeId: "owner", minimum: [1, 8, 0] as const };

  it("lets a current app naming the signed-in scope through", () => {
    expect(stateRefusal(request({ "x-client-version": "1.8.0", "x-sync-scope": "owner" }), check)).toBeNull();
  });

  it("tells an outdated app to update before checking its scope", async () => {
    for (const headers of [
      { "x-sync-scope": "p-other" },
      { "x-client-version": "1.7.0", "x-sync-scope": "owner" },
    ]) {
      const refused = stateRefusal(request(headers), check);
      expect(refused?.status).toBe(426);
      expect(await refused?.json()).toEqual({ error: "update_required" });
    }
  });

  it("refuses a missing or different scope", async () => {
    for (const headers of [
      { "x-client-version": "1.8.0" },
      { "x-client-version": "1.8.0", "x-sync-scope": "p-x" },
    ]) {
      const refused = stateRefusal(request(headers), check);
      expect(refused?.status).toBe(409);
      expect(await refused?.json()).toEqual({ error: "scope_mismatch" });
    }
  });
});
