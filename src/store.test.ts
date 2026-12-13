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
  readonly accepted: string[] = [];
  set(key: string, text: string, at?: number) {
    this.add([{ id: this.newId(), key, text, ...(at === undefined ? {} : { at }) }]);
  }
  protected override onAccepted(change: SetNote): void {
    this.accepted.push(change.id);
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
    const acceptedBefore = book.accepted.length;
    worker.state.answer = (path) =>
      path.endsWith("/bad")
        ? new Response(null, { status: 422, headers: { "x-sync-scope": "owner" } })
        : null;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    book.set("bad", "x");
    await vi.waitFor(() => {
      expect(book.getView()).toEqual({});
    });
    // A dropped change is not reported as accepted.
    expect(book.accepted).toHaveLength(acceptedBefore);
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
    expect(book.accepted).toContain(id);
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

  it("schedules no retry once stopped, even for a request that fails after cleanup", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("document", {
      visibilityState: "visible",
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    });
    vi.stubGlobal("addEventListener", () => undefined);
    vi.stubGlobal("removeEventListener", () => undefined);
    try {
      let release: (r: Response) => void = () => undefined;
      let calls = 0;
      const fetchImpl: typeof fetch = () => {
        calls++;
        return new Promise<Response>((resolve) => {
          release = resolve;
        });
      };
      const book = notebook(fetchImpl);
      const stop = book.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toBe(1);
      stop();
      release(new Response(null, { status: 503 }));
      await vi.advanceTimersByTimeAsync(120_000);
      expect(calls).toBe(1);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it("starts no follow-up sync once stopped, even after a request that succeeds after cleanup", async () => {
    vi.stubGlobal("document", {
      visibilityState: "visible",
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    });
    vi.stubGlobal("addEventListener", () => undefined);
    vi.stubGlobal("removeEventListener", () => undefined);
    try {
      const worker = server();
      let hold = false;
      let release: () => void = () => undefined;
      let calls = 0;
      const fetchImpl: typeof fetch = (input, init) => {
        calls++;
        if (!hold) return worker.fetchImpl(input, init);
        return new Promise<Response>((resolve) => {
          release = () => void worker.fetchImpl(input, init).then(resolve);
        });
      };
      const book = notebook(fetchImpl);
      const stop = book.start();
      // The first sync adopts the account (a 409, then a pull under it) before anything is held.
      await vi.waitFor(() => {
        expect(worker.requests.filter((r) => r.headers["x-sync-scope"] === "owner")).toHaveLength(1);
      });
      hold = true;
      const before = calls;
      void book.sync();
      await vi.waitFor(() => {
        expect(calls).toBe(before + 1);
      });
      // A change made while the pull is in flight would normally be sent right after it.
      book.set("a", "late");
      await new Promise((resolve) => setTimeout(resolve, 10));
      stop();
      release();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(calls).toBe(before + 1);
      // A sync the app asks for still runs.
      hold = false;
      await book.sync();
      expect(calls).toBeGreaterThan(before + 1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("sends nothing for an automatic sync that was waiting on the gate when cleanup ran", async () => {
    vi.stubGlobal("document", {
      visibilityState: "visible",
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    });
    vi.stubGlobal("addEventListener", () => undefined);
    vi.stubGlobal("removeEventListener", () => undefined);
    try {
      const worker = server();
      let calls = 0;
      let open: () => void = () => undefined;
      const ready = new Promise<void>((resolve) => {
        open = resolve;
      });
      const book = notebook(
        (input, init) => {
          calls++;
          return worker.fetchImpl(input, init);
        },
        {
          gate: () => ({
            ready: () => ready,
            isBlocked: () => false,
            subscribe: () => () => undefined,
            stamp: () => 0,
            reportDenied: () => undefined,
            confirmAuthorised: () => undefined,
          }),
        },
      );
      const stop = book.start();
      stop();
      open();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(calls).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps a change that couldn't be saved and saves it on the next attempt", async () => {
    const worker = server();
    const storage = memoryStorage();
    let full = true;
    const flaky = {
      getItem: storage.getItem,
      setItem: (k: string, v: string) => {
        if (full) throw new Error("quota");
        storage.setItem(k, v);
      },
    };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const book = notebook(worker.fetchImpl, {}, flaky as ReturnType<typeof memoryStorage>);
    book.set("a", "kept");
    await vi.waitFor(() => {
      expect(warn).toHaveBeenCalled();
    });
    expect(book.hasUnsaved()).toBe(true);
    expect(book.isPending(`m-${String(ids)}`)).toBe(true);
    expect(book.getView()).toEqual({ a: "kept" });
    full = false;
    await book.sync();
    await vi.waitFor(() => {
      expect(worker.stores.get("owner")).toEqual({ a: "kept" });
    });
    expect(book.hasUnsaved()).toBe(false);
    warn.mockRestore();
  });

  it("drops changes older than 30 days instead of sending them, and ignores a malformed saved copy", async () => {
    const worker = server();
    const storage = memoryStorage();
    const old = { id: "m-old", at: Date.now() - 31 * 24 * 60 * 60 * 1000, key: "a", text: "stale" };
    storage.setItem(
      "test:sync",
      JSON.stringify({ v: 1, scope: "owner", snapshot: { notes: {} }, acked: [], outbox: [old] }),
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const book = notebook(worker.fetchImpl, {}, storage);
    await book.sync();
    warn.mockRestore();
    expect(worker.requests.map((r) => r.method)).toEqual(["GET"]);
    expect(book.getView()).toEqual({});
    storage.setItem(
      "test:sync",
      JSON.stringify({ v: 1, scope: "owner", snapshot: { notes: {} }, acked: [], outbox: [{ id: 1 }] }),
    );
    const broken = notebook(worker.fetchImpl, {}, storage);
    expect(broken.scope()).toBeNull();
  });

  it("resends a timed-out push with its original mutation id", async () => {
    const bodies: unknown[] = [];
    let first = true;
    const fetchImpl: typeof fetch = (_input, init) => {
      if (init?.method === "PUT") bodies.push(JSON.parse(typeof init.body === "string" ? init.body : "{}"));
      if (first && init?.method === "PUT") {
        first = false;
        return new Promise<Response>(() => undefined);
      }
      const headers = { "x-sync-scope": "owner" };
      return Promise.resolve(
        init?.method === "PUT"
          ? new Response(null, { status: 204, headers })
          : Response.json({ notes: {} }, { headers }),
      );
    };
    const storage = memoryStorage();
    storage.setItem(
      "test:sync",
      JSON.stringify({ v: 1, scope: "owner", snapshot: { notes: {} }, acked: [], outbox: [] }),
    );
    const book = notebook(fetchImpl, { timeoutMs: 20 }, storage);
    book.set("a", "x");
    await vi.waitFor(() => {
      expect(bodies.length).toBeGreaterThanOrEqual(1);
    });
    await book.sync();
    await vi.waitFor(() => {
      expect(bodies).toHaveLength(2);
    });
    expect(bodies[0]).toEqual(bodies[1]);
  });

  describe("outbox cap", () => {
    // Notes keep only their latest text, so the unsent changes combine like the accepted ones.
    const combining: SyncSpec<Notes, SetNote, View> = {
      ...spec,
      compactOutbox: (outbox) => spec.compact(outbox),
    };
    function heldBook(
      withSpec: SyncSpec<Notes, SetNote, View>,
      fetchImpl: typeof fetch,
      storage = memoryStorage(),
      // The test storage stands for one shared record, as localStorage under Web Locks is.
      extra: Partial<SyncOptions> = { outboxIsOnlyCopy: true },
    ) {
      const gate = { blocked: true, listeners: new Set<() => void>() };
      const book = new Notebook(withSpec, {
        fetch: fetchImpl,
        storage,
        newId: () => `m-${String(++ids)}`,
        withLock: (_name, task) => task(),
        onUpdateRequired: () => undefined,
        outboxCap: 3,
        gate: () => ({
          ready: () => Promise.resolve(),
          isBlocked: () => gate.blocked,
          subscribe: (listener) => {
            gate.listeners.add(listener);
            return () => gate.listeners.delete(listener);
          },
          stamp: () => 0,
          reportDenied: () => undefined,
          confirmAuthorised: () => undefined,
        }),
        ...extra,
      });
      const outbox = () =>
        (JSON.parse(storage.data.get("test:sync") ?? "{}") as { outbox: SetNote[] }).outbox;
      return { book, gate, outbox };
    }

    it("combines unsent changes past the cap, keeps the oldest as it is, and sends the combined result", async () => {
      const worker = server();
      const sent = new Set<string>();
      const { book, gate, outbox } = heldBook(combining, (input, init) => {
        if (init?.method === "PUT")
          sent.add(
            (JSON.parse(typeof init.body === "string" ? init.body : "{}") as { mutationId: string })
              .mutationId,
          );
        return worker.fetchImpl(input, init);
      });
      const edits: [string, string][] = [
        ["a", "1"],
        ["b", "1"],
        ["a", "2"],
        ["b", "2"],
        ["c", "1"],
        ["a", "3"],
        ["b", "3"],
      ];
      for (const [key, text] of edits) book.set(key, text);
      await book.sync();
      const queued = outbox();
      expect(queued[0]).toMatchObject({ key: "a", text: "1" });
      expect(queued.length).toBeLessThanOrEqual(4);
      expect(new Set(queued.map((m) => m.id)).size).toBe(queued.length);
      expect(queued.every((m) => typeof m.at === "number")).toBe(true);
      expect(book.getView()).toEqual({ a: "3", b: "3", c: "1" });
      gate.blocked = false;
      await book.sync();
      // The first send also adopts the account for this browser and is resent once under it, so changes are counted by id.
      expect([...sent].sort()).toEqual(queued.map((m) => m.id).sort());
      expect(book.getView()).toEqual({ a: "3", b: "3", c: "1" });
      expect(outbox()).toHaveLength(0);
    });

    function expectUncombined(outbox: () => SetNote[]) {
      // Every change keeps its own id, so the server can skip one that another copy already sent.
      const first = ids - 4;
      expect(outbox().map((m) => `${m.id}:${m.text}`)).toEqual(
        [0, 1, 2, 3, 4].map((i) => `m-${String(first + i)}:${String(i + 1)}`),
      );
    }

    it("doesn't combine an outbox kept in sessionStorage, which a duplicated tab may hold a copy of", async () => {
      const worker = server();
      const storage = memoryStorage();
      vi.stubGlobal("sessionStorage", storage);
      try {
        const { book, outbox } = heldBook(combining, worker.fetchImpl, storage, {});
        for (const text of ["1", "2", "3", "4", "5"]) book.set("a", text);
        await book.sync();
        expectUncombined(outbox);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("doesn't combine an outbox in custom storage unless told it holds the only copy", async () => {
      const worker = server();
      const { book, outbox } = heldBook(combining, worker.fetchImpl, memoryStorage(), {});
      for (const text of ["1", "2", "3", "4", "5"]) book.set("a", text);
      await book.sync();
      expectUncombined(outbox);
    });

    it("combines only changes made on the same day and drops expired ones first", async () => {
      const worker = server();
      const { book, outbox } = heldBook(combining, worker.fetchImpl);
      const day = 24 * 60 * 60 * 1000;
      const today = Date.now();
      book.set("first", "kept", today);
      book.set("a", "expired", today - 31 * day);
      book.set("a", "old", today - 20 * day);
      book.set("b", "old", today - 20 * day);
      book.set("a", "new", today);
      book.set("b", "new", today);
      await book.sync();
      expect(outbox().map((m) => `${m.key}=${m.text}`)).toEqual([
        "first=kept",
        "a=old",
        "b=old",
        "a=new",
        "b=new",
      ]);
      expect(book.getView()).toEqual({ first: "kept", a: "new", b: "new" });
    });

    it("gives a combined change that isn't one of the inputs a fresh id and its run's latest time", async () => {
      const worker = server();
      const copying: SyncSpec<Notes, SetNote, View> = {
        ...spec,
        compactOutbox: (changes) => spec.compact(changes).map((m) => ({ ...m, at: undefined })),
      };
      const { book, outbox } = heldBook(copying, worker.fetchImpl);
      // Times within today (UTC), so the changes are one run and none has expired.
      const base = Math.floor(Date.now() / 86_400_000) * 86_400_000;
      // The six changes take the next six ids; combining them must not reuse any of those.
      const inputIds = new Set(Array.from({ length: 6 }, (_, k) => `m-${String(ids + 1 + k)}`));
      for (let i = 0; i < 5; i++) book.set("a", String(i), base + i);
      book.set("a", "5", base + 5);
      await book.sync();
      const [head, combined, ...others] = outbox();
      expect(others).toEqual([]);
      expect(head).toMatchObject({ text: "0" });
      expect(combined).toMatchObject({ key: "a", text: "5", at: base + 5 });
      expect(inputIds.has(combined?.id ?? "")).toBe(false);
    });

    it("leaves the outbox as it is when the app supplies no outbox compaction", async () => {
      const worker = server();
      const { book, outbox } = heldBook(spec, worker.fetchImpl);
      for (let i = 0; i < 6; i++) book.set("a", String(i));
      await book.sync();
      expect(outbox()).toHaveLength(6);
    });

    it("never combines the change a send has in flight", async () => {
      const worker = server();
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let first = true;
      const slowFirstPut: typeof fetch = async (input, init) => {
        if (init?.method === "PUT" && first) {
          first = false;
          await held;
        }
        return worker.fetchImpl(input, init);
      };
      const { book, gate, outbox } = heldBook(combining, slowFirstPut);
      book.set("a", "1");
      await book.sync();
      gate.blocked = false;
      const sending = book.sync();
      await vi.waitFor(() => {
        expect(first).toBe(false);
      });
      // Further edits of the same note arrive while its first change is being sent, and pass the cap.
      for (let i = 2; i <= 6; i++) book.set("a", String(i));
      await new Promise((r) => setTimeout(r, 0));
      expect(outbox()[0]).toMatchObject({ key: "a", text: "1" });
      release();
      await sending;
      await book.sync();
      expect(outbox()).toHaveLength(0);
      expect(book.getView()).toEqual({ a: "6" });
      const puts = worker.requests.filter((r) => r.method === "PUT");
      expect(puts.length).toBeLessThanOrEqual(3);
    });
  });
});
