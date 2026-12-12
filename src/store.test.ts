import { describe, expect, it, vi } from "vitest";
import { SyncCore, type Change, type SyncOptions, type SyncSpec } from "./store.js";

/** A small example app: the server state is a map of notes; a change sets one note. */
interface Notes {
  notes: Record<string, string>;
}
interface SetNote extends Change {
  key: string;
  text: string;
}
type View = Record<string, string>;

const spec: SyncSpec<Notes, SetNote, View> = {
  storageKey: "test:sync",
  lockPrefix: "test",
  statePath: "/api/state",
  appVersion: "1.2.3",
  emptyState: () => ({ notes: {} }),
  parseState: (raw) =>
    typeof raw === "object" && raw !== null && typeof (raw as Notes).notes === "object"
      ? (raw as Notes)
      : null,
  parseChange: (raw) => {
    if (typeof raw !== "object" || raw === null) return null;
    const m = raw as Partial<SetNote>;
    return typeof m.id === "string" && typeof m.key === "string" && typeof m.text === "string"
      ? (m as SetNote)
      : null;
  },
  request: (m) => ({
    method: "PUT",
    path: `/api/state/notes/${m.key}`,
    body: { mutationId: m.id, text: m.text },
  }),
  compact: (acked) => [...new Map(acked.map((m) => [m.key, m])).values()],
  view: (state, changes) => {
    const out = { ...state.notes };
    for (const m of changes) out[m.key] = m.text;
    return out;
  },
};

class Notebook extends SyncCore<Notes, SetNote, View> {
  set(key: string, text: string) {
    this.add([{ id: this.newId(), key, text }]);
  }
}

/** A fake Worker: per-account notes, a scope check and a minimum version; records every request. */
function server(signedIn = { scope: "owner" }) {
  const stores = new Map<string, Record<string, string>>();
  const requests: { method: string; path: string; headers: Record<string, string> }[] = [];
  const state = { minimum: "0.0.0", answer: null as null | ((path: string) => Response | null) };
  const fetchImpl: typeof fetch = (input, init) =>
    Promise.resolve(
      answer(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, init),
    );
  function answer(path: string, init?: RequestInit): Response {
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const method = init?.method ?? "GET";
    requests.push({ method, path, headers });
    const scopeHeader = { "x-sync-scope": signedIn.scope };
    const special = state.answer?.(path);
    if (special) return special;
    if ((headers["x-client-version"] ?? "0") < state.minimum)
      return Response.json({ error: "update_required" }, { status: 426, headers: scopeHeader });
    if (headers["x-sync-scope"] !== signedIn.scope)
      return Response.json({ error: "scope_mismatch" }, { status: 409, headers: scopeHeader });
    const notes = stores.get(signedIn.scope) ?? {};
    stores.set(signedIn.scope, notes);
    if (method === "GET") return Response.json({ notes }, { headers: scopeHeader });
    const key = path.split("/").at(-1) ?? "";
    notes[key] = (JSON.parse(typeof init?.body === "string" ? init.body : "{}") as { text: string }).text;
    return new Response(null, { status: 204, headers: scopeHeader });
  }
  return { fetchImpl, requests, stores, state, signedIn };
}

function memoryStorage() {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
  };
}

let ids = 0;
function notebook(fetchImpl: typeof fetch, extra: Partial<SyncOptions> = {}, storage = memoryStorage()) {
  return new Notebook(spec, {
    fetch: fetchImpl,
    storage,
    newId: () => `m-${String(++ids)}`,
    withLock: (_name, task) => task(),
    onUpdateRequired: () => undefined,
    ...extra,
  });
}

describe("SyncCore", () => {
  it("shows a change at once, sends it with version and scope, then pulls the server state", async () => {
    const worker = server();
    const book = notebook(worker.fetchImpl);
    book.set("a", "hello");
    expect(book.getView()).toEqual({ a: "hello" });
    await book.sync();
    // The first request names no account; the 409 names the signed-in one, which the empty copy adopts.
    expect(worker.requests[0]?.headers["x-sync-scope"]).toBeUndefined();
    expect(worker.requests.at(-1)).toMatchObject({
      method: "GET",
      headers: { "x-client-version": "1.2.3", "x-sync-scope": "owner" },
    });
    expect(worker.stores.get("owner")).toEqual({ a: "hello" });
    expect(book.scope()).toBe("owner");
    expect(book.getView()).toEqual({ a: "hello" });
  });

  it("discards another account's copy when a different account signs in", async () => {
    const worker = server();
    const storage = memoryStorage();
    const book = notebook(worker.fetchImpl, {}, storage);
    book.set("a", "mine");
    await book.sync();
    await vi.waitFor(() => {
      expect(worker.stores.get("owner")).toEqual({ a: "mine" });
    });
    worker.signedIn.scope = "p-other";
    await book.sync();
    await vi.waitFor(() => {
      expect(book.scope()).toBe("p-other");
    });
    expect(book.getView()).toEqual({});
    expect(worker.stores.get("p-other")).toEqual({});
  });

  it("copies saved without a scope belong to the legacy account", () => {
    const storage = memoryStorage();
    storage.setItem(
      "test:sync",
      JSON.stringify({ v: 1, snapshot: { notes: { a: "x" } }, acked: [], outbox: [] }),
    );
    const legacy = new Notebook(
      { ...spec, legacyScope: "owner" },
      { storage, onUpdateRequired: () => undefined },
    );
    expect(legacy.scope()).toBe("owner");
    expect(legacy.getView()).toEqual({ a: "x" });
    expect(new Notebook(spec, { storage, onUpdateRequired: () => undefined }).scope()).toBeNull();
  });

  it("keeps a change queued and asks for an update on 426", async () => {
    const worker = server();
    worker.state.minimum = "9.0.0";
    const update = vi.fn();
    const storage = memoryStorage();
    const book = notebook(worker.fetchImpl, { onUpdateRequired: update }, storage);
    book.set("a", "later");
    await book.sync();
    expect(update).toHaveBeenCalled();
    expect((JSON.parse(storage.data.get("test:sync") ?? "{}") as { outbox: unknown[] }).outbox).toHaveLength(
      1,
    );
    expect(book.getView()).toEqual({ a: "later" });
  });

  it("drops a change the server rejects as malformed, and reports an expired session without dropping", async () => {
    const worker = server();
    const report = vi.fn();
    const storage = memoryStorage();
    storage.setItem(
      "test:sync",
      JSON.stringify({ v: 1, scope: "owner", snapshot: { notes: {} }, acked: [], outbox: [] }),
    );
    const book = notebook(
      worker.fetchImpl,
      { connection: { report, authenticated: () => undefined, isNetworkFailure: () => false } },
      storage,
    );
    worker.state.answer = (path) =>
      path.endsWith("/bad")
        ? new Response(null, { status: 422, headers: { "x-sync-scope": "owner" } })
        : null;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    book.set("bad", "x");
    await vi.waitFor(() => {
      expect(book.getView()).toEqual({});
    });
    warn.mockRestore();
    worker.state.answer = () =>
      new Response(null, { status: 302, headers: { location: "https://team.example/login" } });
    book.set("b", "kept");
    await vi.waitFor(() => {
      expect(report).toHaveBeenCalledWith("session");
    });
    expect((JSON.parse(storage.data.get("test:sync") ?? "{}") as { outbox: unknown[] }).outbox).toHaveLength(
      1,
    );
  });

  it("tells whether a change is still waiting to be accepted", async () => {
    const worker = server();
    const book = notebook(worker.fetchImpl);
    book.set("a", "x");
    const id = `m-${String(ids)}`;
    expect(book.isPending(id)).toBe(true);
    await vi.waitFor(() => {
      expect(book.isPending(id)).toBe(false);
    });
    expect(worker.stores.get("owner")).toEqual({ a: "x" });
  });

  it("sends nothing while the gate is blocked", async () => {
    const worker = server();
    const book = notebook(worker.fetchImpl, {
      gate: () => ({
        ready: () => Promise.resolve(),
        isBlocked: () => true,
        subscribe: () => () => undefined,
        stamp: () => 0,
        reportDenied: () => undefined,
        confirmAuthorised: () => undefined,
      }),
    });
    book.set("a", "held");
    await book.sync();
    expect(worker.requests).toHaveLength(0);
    expect(book.getView()).toEqual({ a: "held" });
  });

  it("a change kept only in this page holds the update hook back", async () => {
    const worker = server();
    worker.state.minimum = "9.0.0";
    const update = vi.fn();
    // No storage: the outbox exists only in memory, so a reload would lose it.
    const book = notebook(worker.fetchImpl, {
      onUpdateRequired: update,
      storage: null,
    });
    book.set("a", "unsaved");
    await book.sync();
    expect(book.hasUnsaved()).toBe(true);
    expect(update).not.toHaveBeenCalled();
  });
});
