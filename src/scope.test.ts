import { describe, expect, it } from "vitest";
import { OWNER_SCOPE, stateScope } from "./scope.js";

describe("stateScope", () => {
  it("maps every owner email to the owner object", async () => {
    const owners = " First@example.test, second@example.test ";
    for (const email of ["first@example.test", "second@example.test"])
      expect(await stateScope({ kind: "person", email }, owners)).toEqual({
        name: OWNER_SCOPE,
        id: OWNER_SCOPE,
      });
  });

  it("gives other people and service tokens their own opaque scopes", async () => {
    const person = await stateScope({ kind: "person", email: "reader@example.test" }, "owner@example.test");
    const service = await stateScope({ kind: "service", id: "agent-tests.access" }, "owner@example.test");
    expect(person.name).toBe("person:reader@example.test");
    expect(person.id).toMatch(/^p-[0-9a-f]{32}$/);
    expect(service.name).toBe("service:agent-tests.access");
    expect(service.id).toMatch(/^s-[0-9a-f]{32}$/);
    expect(person.id).not.toContain("reader");
  });

  it("is stable for the same identity", async () => {
    const a = await stateScope({ kind: "person", email: "reader@example.test" }, undefined);
    const b = await stateScope({ kind: "person", email: "reader@example.test" }, undefined);
    expect(a).toEqual(b);
  });
});
