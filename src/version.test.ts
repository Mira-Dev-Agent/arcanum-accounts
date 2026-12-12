import { describe, expect, it, vi } from "vitest";
import { compareVersions, effectiveMinimum, mustUpdate, parseVersion } from "./version.js";

describe("versions", () => {
  it("parses MAJOR.MINOR.PATCH only", () => {
    expect(parseVersion(" 1.20.3 ")).toEqual([1, 20, 3]);
    for (const bad of ["1.2", "1.2.3.4", "v1.2.3", "1.2.x", ""]) expect(parseVersion(bad)).toBeNull();
  });

  it("compares numerically", () => {
    expect(compareVersions([1, 10, 0], [1, 9, 9])).toBeGreaterThan(0);
    expect(compareVersions([1, 2, 3], [1, 2, 3])).toBe(0);
    expect(compareVersions([0, 9, 9], [1, 0, 0])).toBeLessThan(0);
  });

  it("caps the minimum at the deployed version and ignores a malformed one", () => {
    const warn = vi.fn();
    expect(effectiveMinimum(undefined, "1.8.0", warn)).toBeNull();
    expect(effectiveMinimum("  ", "1.8.0", warn)).toBeNull();
    expect(effectiveMinimum("1.7.0", "1.8.0", warn)).toEqual([1, 7, 0]);
    expect(effectiveMinimum("2.0.0", "1.8.0", warn)).toEqual([1, 8, 0]);
    expect(warn).not.toHaveBeenCalled();
    expect(effectiveMinimum("soon", "1.8.0", warn)).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("requires an update for a missing, malformed or older version", () => {
    expect(mustUpdate(null, null)).toBe(true);
    expect(mustUpdate("1.8", null)).toBe(true);
    expect(mustUpdate("0.0.1", null)).toBe(false);
    expect(mustUpdate("1.7.9", [1, 8, 0])).toBe(true);
    expect(mustUpdate("1.8.0", [1, 8, 0])).toBe(false);
    expect(mustUpdate("1.10.0", [1, 8, 0])).toBe(false);
  });
});
