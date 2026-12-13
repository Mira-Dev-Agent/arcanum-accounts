/**
 * The browser side of per-account state sync, generic over an app's server state, change and view types. An app
 * describes its state API in a `SyncSpec` (paths, validation, how changes apply and compact) and extends `SyncCore`
 * with its own change methods.
 *
 * Saved in browser storage and shared by every tab of the app:
 * - `snapshot`: the state last received from the state API's `GET`;
 * - `acked`: changes the server has accepted since that snapshot was fetched;
 * - `outbox`: changes made here that the server hasn't accepted yet, oldest first.
 * What the app shows is the snapshot with `acked` and then `outbox` applied on top. A change therefore appears at
 * once, survives a reload while offline, and stays visible after the server accepts it until a fresh snapshot (which
 * includes it) replaces it.
 *
 * Every write to the saved state happens while holding a short cross-tab Web Lock and re-reads the state first, so
 * tabs add to one shared outbox instead of overwriting each other's; other tabs pick the change up from the `storage`
 * event. A new change shows at once from memory while it waits for that lock. Network requests never run under that
 * lock. A second lock lets only one tab send at a time, always the oldest change first. If a new change can't be saved
 * (storage full or blocked), it stays in this tab's pending list, which the view already shows, and every later save,
 * sync, retry or wake tries again; it is sent once it is saved. Accepted changes are compacted (`SyncSpec.compact`),
 * so the list stays bounded. The outbox grows only while nothing can be sent (offline, an expired sign-in, a closed
 * gate); an app that supplies `SyncSpec.compactOutbox` has it combined whenever it passes `OUTBOX_CAP`, leaving the
 * oldest change (the one a send may have in flight) untouched, but only while the outbox can have no other copy
 * (`holdsOnlyCopy`). A change the server rejects as malformed (400, 413, 422) is dropped; any other failure
 * leaves it queued and retries with a growing delay. Once the outbox is empty the store fetches the server state,
 * which also brings in other devices' changes.
 *
 * Requests use `redirect: "manual"`. With an expired sign-in session, Cloudflare Access redirects API requests to
 * its sign-in page; that redirect (or a 401) is reported as an expired session (`SyncConnection`). An app may add
 * its own refusals and a gate that pauses syncing (`SyncGate`); a refused request leaves the change queued.
 *
 * The saved state belongs to one account: the one named by `scope`, the opaque id the Worker sends in the
 * `x-sync-scope` header (`./stateApi.ts`). Every request names that scope and the app version, and the Worker
 * refuses a request for another account with 409, naming the signed-in account instead, so a change queued here is
 * never applied to anyone else's state. When a response names a different account (someone else signed in on this
 * browser), the saved copy and this tab's unsaved changes are discarded and syncing starts over for that account. A
 * browser with nothing saved yet has a null scope and adopts the first account named, keeping what was done
 * meanwhile. A 426 (app too old) leaves the change queued and calls the app's update hook.
 *
 * Every push and pull has its own deadline covering the response, the refusal check and the body, so a stalled
 * connection can't hold the send lock forever. A timed-out push is retried with the same mutation id; the Worker
 * applies a mutation and records its id in one transaction and answers a repeated id with success, so a push whose
 * response was lost is acknowledged without being applied twice.
 */
import { DeadlineError, withDeadline } from "./deadline.js";
import { SYNC_SCOPE_HEADER } from "./stateApi.js";
import { CLIENT_VERSION_HEADER } from "./version.js";
/** How long one push or pull, body included, may take before it is retried later. */
export const SYNC_TIMEOUT_MS = 15_000;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Outbox length past which unsent changes are combined (`SyncSpec.compactOutbox`). */
export const OUTBOX_CAP = 100;
const MIN_RETRY = 2_000;
const MAX_RETRY = 60_000;
/** Account switches allowed in one drain. */
const MAX_SWITCHES = 2;
/**
 * Changes older than this are dropped instead of sent, so a change queued on a device that was offline for a long
 * time doesn't overwrite what was done since. Replays are prevented separately: the server keeps every applied
 * mutation id and ignores a repeated one.
 */
const MAX_CHANGE_AGE = 30 * 24 * 60 * 60 * 1000;
/** Whether a change is past `MAX_CHANGE_AGE` and is dropped instead of sent. */
const isExpired = (m, now) => m.at !== undefined && now - m.at > MAX_CHANGE_AGE;
/** Whether a response means the sign-in session has expired: a redirect (only Access's sign-in) or a 401. */
export function sessionExpired(response) {
    return (response.type === "opaqueredirect" ||
        response.status === 401 ||
        (response.status >= 300 && response.status < 400 && response.status !== 304));
}
const defaultRefusal = (response) => Promise.resolve(sessionExpired(response) ? "session" : null);
const openGate = {
    ready: () => Promise.resolve(),
    isBlocked: () => false,
    subscribe: () => () => undefined,
    stamp: () => undefined,
    reportDenied: () => undefined,
    confirmAuthorised: () => undefined,
};
const quietConnection = {
    report: () => undefined,
    authenticated: () => undefined,
    isNetworkFailure: (error) => error instanceof TypeError,
};
function webLock(name, task) {
    if (typeof navigator !== "undefined" && "locks" in navigator)
        return navigator.locks.request(name, task);
    return task();
}
/**
 * localStorage, shared by all tabs, when Web Locks can serialize their writes. Without Web Locks, each tab keeps its
 * own state in sessionStorage instead (it still survives a reload of that tab), because unlocked tabs writing one
 * shared record could replace each other's newer state.
 */
export function defaultStorage() {
    try {
        const locks = typeof navigator !== "undefined" && "locks" in navigator;
        if (locks)
            return typeof localStorage === "undefined" ? null : localStorage;
        return typeof sessionStorage === "undefined" ? null : sessionStorage;
    }
    catch {
        return null;
    }
}
/**
 * Whether an outbox kept in `storage` is known to be the only copy: memory (null) belongs to one store, and
 * localStorage is one record that Web Locks serialize across tabs. Anything else may be copied: a duplicated tab
 * starts with a copy of sessionStorage, and a custom adapter's backing store is unknown.
 */
function holdsOnlyCopy(storage) {
    if (storage === null)
        return true;
    try {
        const locks = typeof navigator !== "undefined" && "locks" in navigator;
        return locks && typeof localStorage !== "undefined" && storage === localStorage;
    }
    catch {
        return false;
    }
}
export class SyncCore {
    spec;
    draining = false;
    /** Counts sync requests that arrived while one was already running. */
    requestsWhileBusy = 0;
    retryDelay = MIN_RETRY;
    retryTimer = null;
    /** Set by `start`'s cleanup: no new automatic sync, retry or follow-up starts until `start` runs again. */
    stopped = false;
    /** The state when there is no shared storage. */
    memory;
    /**
     * Changes made in this tab that aren't saved yet: waiting for the state lock, or kept after a failed save until a
     * save works. They are shown on top of the saved state.
     */
    pending = [];
    view;
    listeners = new Set();
    /** Account switches made in the current drain (`MAX_SWITCHES` at most). */
    switches = 0;
    /** The account of the copy last shown here, so a switch made by another tab is noticed. */
    shownScope = null;
    fetchImpl;
    onUpdateRequired;
    /** Storage shared with other tabs, or null when there is none. */
    storage;
    newId;
    withLock;
    timeoutMs;
    outboxCap;
    /**
     * False when the outbox may have independent copies (`holdsOnlyCopy`, `SyncOptions.outboxIsOnlyCopy`). Combining
     * then stays off: both copies may still send a change one of them already sent, and only an unchanged id lets the
     * server skip the repeat, while a combined change carries a fresh id the server has never seen.
     */
    combinesOutbox;
    refusalOf;
    gate;
    connection;
    sendLock;
    stateLock;
    constructor(spec, options) {
        this.spec = spec;
        this.timeoutMs = options.timeoutMs ?? SYNC_TIMEOUT_MS;
        this.outboxCap = options.outboxCap ?? OUTBOX_CAP;
        this.fetchImpl = options.fetch ?? ((...args) => fetch(...args));
        this.onUpdateRequired = options.onUpdateRequired;
        this.storage = options.storage === undefined ? defaultStorage() : options.storage;
        this.combinesOutbox = options.outboxIsOnlyCopy ?? holdsOnlyCopy(this.storage);
        this.newId = options.newId ?? (() => crypto.randomUUID());
        this.withLock = options.withLock ?? webLock;
        this.refusalOf = options.refusalOf ?? defaultRefusal;
        this.gate = options.gate ?? (() => openGate);
        this.connection = options.connection ?? quietConnection;
        this.sendLock = `${spec.lockPrefix}:send`;
        this.stateLock = `${spec.lockPrefix}:state`;
        this.memory = this.empty();
        const saved = this.load();
        this.shownScope = this.scopeOf(saved);
        this.view = spec.view(saved.snapshot, [...saved.acked, ...saved.outbox]);
    }
    subscribe = (listener) => {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    };
    getView = () => this.view;
    /** The account the saved copy belongs to: null while it isn't known yet. */
    scope() {
        return this.scopeOf(this.load());
    }
    /**
     * Whether a change is still waiting to be sent: in the saved outbox or not yet saved by this tab. False also once
     * it was dropped (rejected or expired); `onAccepted` reports acceptance.
     */
    isPending(id) {
        return this.pending.some((m) => m.id === id) || this.load().outbox.some((m) => m.id === id);
    }
    /** Called when this tab drops the changes and session marks of an account no longer shown. */
    onForget() { }
    // -----------------------------------------------------------------------------------------------------------------
    // Changes
    /** Shows changes at once, then saves them to the shared outbox under the state lock and syncs. */
    add(changes) {
        const now = Date.now();
        this.pending.push(...changes.map((m) => ({ ...m, at: m.at ?? now })));
        this.refresh();
        void this.savePending().then(() => this.run(true));
    }
    /**
     * Moves pending changes into the shared outbox under the state lock. If the save fails they stay pending, in order
     * and ahead of any changes made since, for the next attempt.
     */
    savePending() {
        return this.withLock(this.stateLock, () => {
            // Another tab may have switched the copy to a different account before this tab heard of it; refreshing first
            // drops the changes made for the previous account instead of queueing them on the new one.
            if (this.pending.length)
                this.refresh();
            const batch = this.pending;
            if (batch.length) {
                this.pending = [];
                if (!this.write((saved) => {
                    saved.outbox.push(...batch);
                    saved.outbox = this.capOutbox(saved.outbox);
                })) {
                    this.pending = [...batch, ...this.pending];
                    this.refresh();
                }
            }
            return Promise.resolve();
        });
    }
    /**
     * The outbox combined by `SyncSpec.compactOutbox` once it passes the cap. Callers hold the state lock.
     *
     * - The oldest change stays as it is: a send may have it in flight (only one tab sends, always the oldest change),
     *   and once answered it is removed by its id.
     * - Expired changes are dropped first, as a drain would drop them, so none is carried into a combined change.
     * - Only changes made on the same (UTC) day are combined, so a combined change, which expires 30 days after its
     *   latest part, sends no part more than a day past that part's own expiry.
     * - A combined change that isn't one of the input changes gets a fresh id, so the server never skips a payload
     *   that reused an id with more in it.
     * - Nothing is combined while the outbox may have copies (`combinesOutbox`).
     */
    capOutbox(outbox) {
        if (!this.spec.compactOutbox || !this.combinesOutbox || outbox.length <= this.outboxCap)
            return outbox;
        const combine = (run) => this.spec.compactOutbox?.(run) ?? [...run];
        const [head, ...rest] = outbox;
        const now = Date.now();
        const runs = [];
        let run = [];
        let runDay = null;
        for (const m of rest) {
            if (isExpired(m, now)) {
                console.warn("Sync change expired and dropped", m);
                continue;
            }
            const day = m.at === undefined ? null : Math.floor(m.at / DAY_MS);
            if (run.length && day !== runDay) {
                runs.push(run);
                run = [];
            }
            run.push(m);
            runDay = day;
        }
        if (run.length)
            runs.push(run);
        return [
            head,
            ...runs.flatMap((changes) => {
                const unused = new Set(changes);
                const latest = changes.reduce((t, m) => (m.at === undefined ? t : Math.max(t ?? 0, m.at)), undefined);
                return combine(changes).map((m) => {
                    // An input change returned as it is keeps its id and time; anything else is a new payload.
                    if (unused.delete(m))
                        return m;
                    return { ...m, id: this.newId(), ...(latest === undefined ? {} : { at: latest }) };
                });
            }),
        ];
    }
    // -----------------------------------------------------------------------------------------------------------------
    // Saved state
    empty(scope = null) {
        return { v: 1, scope, snapshot: this.spec.emptyState(), acked: [], outbox: [] };
    }
    /** The account a saved copy belongs to: absent means the legacy account (if any), null means not known yet. */
    scopeOf(saved) {
        return saved.scope === undefined ? (this.spec.legacyScope ?? null) : saved.scope;
    }
    /** The saved copy in `raw`, or null when any part of it doesn't validate. */
    parseSaved(raw) {
        if (typeof raw !== "object" || raw === null)
            return null;
        const value = raw;
        if (value.v !== 1)
            return null;
        if (value.scope !== undefined && value.scope !== null && typeof value.scope !== "string")
            return null;
        const snapshot = this.spec.parseState(value.snapshot);
        if (snapshot === null || !Array.isArray(value.acked) || !Array.isArray(value.outbox))
            return null;
        const changes = (list) => {
            const out = [];
            for (const item of list) {
                const change = this.spec.parseChange(item);
                if (change === null)
                    return null;
                out.push(change);
            }
            return out;
        };
        const acked = changes(value.acked);
        const outbox = changes(value.outbox);
        if (!acked || !outbox)
            return null;
        const saved = { v: 1, snapshot, acked, outbox };
        if (value.scope !== undefined)
            saved.scope = value.scope;
        return saved;
    }
    load() {
        if (!this.storage)
            return structuredClone(this.memory);
        try {
            const raw = this.storage.getItem(this.spec.storageKey);
            if (!raw)
                return this.empty();
            return this.parseSaved(JSON.parse(raw)) ?? this.empty();
        }
        catch {
            // Unreadable saved state starts from empty; the server state replaces it on the next pull.
            return this.empty();
        }
    }
    /**
     * Re-reads the saved state, changes it and writes it back, then refreshes the view. Callers hold the state lock, so
     * no other tab writes in between. Returns false, changing nothing, when the state can't be saved; callers decide
     * whether to retry.
     */
    write(change) {
        const saved = this.load();
        change(saved);
        if (this.storage) {
            try {
                this.storage.setItem(this.spec.storageKey, JSON.stringify(saved));
            }
            catch {
                console.warn("Couldn't save the synced state");
                return false;
            }
        }
        else
            this.memory = structuredClone(saved);
        this.refresh(saved);
        return true;
    }
    /** Runs `change` on the saved state while holding the state lock; false when it couldn't be saved. */
    locked(change) {
        return this.withLock(this.stateLock, () => Promise.resolve(this.write(change)));
    }
    /** Recomputes the view from the saved state (also called when another tab changed it). */
    refresh(saved = this.load()) {
        // Another tab switched the copy to a different account: this tab's unsaved changes were made for the previous
        // one and are discarded, like that account's saved copy.
        const scope = this.scopeOf(saved);
        if (this.shownScope !== null && scope !== null && scope !== this.shownScope)
            this.forget();
        this.shownScope = scope;
        this.view = this.spec.view(saved.snapshot, [...saved.acked, ...saved.outbox, ...this.pending]);
        for (const listener of this.listeners)
            listener();
    }
    /** Drops this tab's unsaved changes and session marks, which belong to the account no longer shown. */
    forget() {
        if (this.pending.length)
            console.warn("Discarded unsaved changes of the previous account", this.pending);
        this.pending = [];
        this.onForget();
    }
    /**
     * A response named `next` as the signed-in account while the saved copy is `asked`'s. A copy whose account isn't
     * known yet (nothing was saved before) is adopted with what was done meanwhile; another account's copy is replaced
     * by an empty one for `next`, and the next pull fills it. Changes are made under the state lock against the copy as
     * it is now, so a switch another tab already made isn't repeated.
     */
    switchTo(next, asked) {
        return this.locked((saved) => {
            const current = this.scopeOf(saved);
            if (current === next || current !== asked)
                return;
            if (current === null) {
                saved.scope = next;
                return;
            }
            console.warn("Another account signed in; starting over with its state");
            this.forget();
            Object.assign(saved, this.empty(next));
        });
    }
    // -----------------------------------------------------------------------------------------------------------------
    // Sync
    /**
     * Sends queued changes, then fetches the server state. Safe to call at any time, including after `start`'s cleanup.
     * A call made while a sync is already running is folded into it: that sync's follow-up covers it while the store is
     * started, and after cleanup no separate attempt is guaranteed.
     */
    sync() {
        return this.run(false);
    }
    /**
     * One sync. An automatic one (after a change, a retry, a wake-up or a follow-up) checks, after waiting for the gate
     * and again once it holds the send lock, that `start`'s cleanup hasn't run; a sync the app asked for runs regardless.
     * Entering `drain` is the cancellation point: a drain already sending finishes its remaining requests and the pull
     * even if cleanup runs meanwhile, sending whatever the outbox holds, including changes queued after cleanup, which
     * the next start would otherwise send.
     */
    async run(automatic) {
        const cancelled = () => automatic && this.stopped;
        // Changes a failed save left pending are saved first, whatever the network is doing, even while an earlier sync
        // is still waiting on a request.
        await this.savePending();
        const gate = this.gate();
        await gate.ready();
        if (cancelled())
            return;
        // Paused by the app's gate: nothing is sent and no retry is scheduled; `start` syncs again once it clears.
        if (gate.isBlocked())
            return;
        if (this.draining) {
            this.requestsWhileBusy += 1;
            return;
        }
        this.draining = true;
        const requestsBefore = this.requestsWhileBusy;
        this.clearRetry();
        let ok;
        try {
            const drained = await this.withLock(this.sendLock, () => cancelled() ? Promise.resolve(null) : this.drain());
            if (drained === null)
                return;
            ok = drained && !this.pending.length;
        }
        finally {
            this.draining = false;
        }
        if (!ok) {
            if (!this.gate().isBlocked())
                this.scheduleRetry();
            return;
        }
        this.retryDelay = MIN_RETRY;
        // Requests that arrived while this sync ran, and changes queued while the pull was in flight, are covered by one
        // follow-up sync, unless `start`'s cleanup has run since.
        if (this.stopped)
            return;
        if (this.requestsWhileBusy !== requestsBefore || this.load().outbox.length)
            void this.run(true);
    }
    /** Sends the outbox oldest first, then pulls; false when something must be retried later. */
    async drain() {
        this.switches = 0;
        return this.drainFrom();
    }
    async drainFrom() {
        for (let head = this.load().outbox[0]; head; head = this.load().outbox[0]) {
            if (this.gate().isBlocked())
                return false;
            const sent = head;
            const result = isExpired(sent, Date.now()) ? "drop" : await this.send(sent);
            if (result === "retry")
                return false;
            // Another account is signed in: its copy (now empty) is synced from the start.
            if (result === "switched")
                continue;
            if (result === "drop")
                console.warn("Sync change rejected and dropped", sent);
            const recorded = await this.locked((saved) => {
                saved.outbox = saved.outbox.filter((m) => m.id !== sent.id);
                if (result === "ok")
                    saved.acked = this.spec.compact([...saved.acked, sent]);
            });
            // The change stays queued; resending it later is harmless because the server applies each id once.
            if (!recorded)
                return false;
            if (result === "ok")
                this.onAccepted?.(sent);
        }
        // Accepted changes recorded before this request are in the state it returns.
        const included = new Set(this.load().acked.map((m) => m.id));
        if (this.gate().isBlocked())
            return false;
        const asked = this.scopeOf(this.load());
        const state = await this.pull(asked);
        if (state === "switched")
            return this.drainFrom();
        if (!state)
            return false;
        // If this can't be saved the stored snapshot and acked list stay as they were, still consistent with each other,
        // and the next pull tries again.
        return this.locked((saved) => {
            // The copy switched account while the pull was out: its state isn't saved into the other copy.
            if (this.scopeOf(saved) !== asked)
                return;
            saved.snapshot = state.value;
            saved.acked = saved.acked.filter((m) => !included.has(m.id));
        });
    }
    /** Headers every state request carries: the app version, and the account the saved copy belongs to once known. */
    headers(scope) {
        return {
            ...this.spec.headers,
            [CLIENT_VERSION_HEADER]: this.spec.appVersion,
            ...(scope === null ? {} : { [SYNC_SCOPE_HEADER]: scope }),
        };
    }
    async send(m) {
        const { method, path, body } = this.spec.request(m);
        const seen = this.gate().stamp();
        const asked = this.scopeOf(this.load());
        let answer;
        try {
            // The refusal check may read a 403's body, so it runs inside the deadline too: a body that stalls after the
            // headers fails the push like a stalled response, and can't hold the send lock.
            answer = await withDeadline(this.timeoutMs, undefined, async (signal) => {
                const response = await this.fetchImpl(path, {
                    method,
                    headers: { ...this.headers(asked), "content-type": "application/json" },
                    body: JSON.stringify(body),
                    credentials: "same-origin",
                    redirect: "manual",
                    signal,
                });
                return {
                    status: response.status,
                    ok: response.ok,
                    refusal: await this.refusalOf(response),
                    scope: response.headers.get(SYNC_SCOPE_HEADER),
                };
            });
        }
        catch (error) {
            if (this.connection.isNetworkFailure(error) || error instanceof DeadlineError)
                this.connection.report("offline");
            return "retry";
        }
        if (!this.report(answer, seen))
            return "retry";
        if (this.outdated(answer))
            return "retry";
        const switched = await this.switched(answer, asked);
        if (switched !== "no")
            return switched === "yes" ? "switched" : "retry";
        // Accepted only when the answer names the account the change was sent for.
        if (answer.ok)
            return answer.scope === asked ? "ok" : "retry";
        return [400, 413, 422].includes(answer.status) ? "drop" : "retry";
    }
    async pull(asked) {
        const seen = this.gate().stamp();
        let answer;
        try {
            // The refusal check and the body are both read inside the deadline, so a response whose body stalls is
            // retried as well.
            answer = await withDeadline(this.timeoutMs, undefined, async (signal) => {
                const response = await this.fetchImpl(this.spec.statePath, {
                    headers: { ...this.headers(asked), accept: "application/json" },
                    credentials: "same-origin",
                    redirect: "manual",
                    signal,
                });
                const refusal = await this.refusalOf(response);
                const body = refusal === null && response.ok ? await response.json() : undefined;
                return {
                    status: response.status,
                    ok: response.ok,
                    refusal,
                    body,
                    scope: response.headers.get(SYNC_SCOPE_HEADER),
                };
            });
        }
        catch (error) {
            if (this.connection.isNetworkFailure(error) || error instanceof DeadlineError)
                this.connection.report("offline");
            return null;
        }
        if (!this.report(answer, seen))
            return null;
        if (this.outdated(answer))
            return null;
        const switched = await this.switched(answer, asked);
        if (switched !== "no")
            return switched === "yes" ? "switched" : null;
        if (!answer.ok || answer.scope !== asked)
            return null;
        const value = this.spec.parseState(answer.body);
        if (value !== null)
            return { value };
        console.warn("Synced state failed its check");
        return null;
    }
    /**
     * Reports how the server answered; false when the request was refused (an expired session, a denial, which the
     * gate records, or another refusal). `seen` is the gate's stamp from when the request was sent. The gate's writes
     * run on their own and aren't waited for, so a slow gate can't hold the send lock.
     */
    report(answer, seen) {
        if (answer.refusal === "session") {
            this.connection.report("session");
            return false;
        }
        if (answer.refusal === "denied") {
            void this.gate().reportDenied();
            return false;
        }
        this.connection.report("online");
        // Another refusal, or one whose body couldn't be read: the change stays queued and is retried.
        if (answer.refusal === "refused" || answer.refusal === "unreadable")
            return false;
        if (answer.ok) {
            this.connection.authenticated();
            void this.gate().confirmAuthorised(seen);
        }
        return true;
    }
    /**
     * Whether the Worker refused this app version as too old (426). The change stays queued; the update hook switches
     * to the current build, which sends it again after the reload. A reload would lose changes that exist only in this
     * page, so the hook waits until they are saved; the next refusal after that asks again.
     */
    outdated(answer) {
        if (answer.status !== 426)
            return false;
        if (!this.hasUnsaved())
            this.onUpdateRequired();
        return true;
    }
    /** Whether changes exist only in this page: pending after a failed save, or queued without storage. */
    hasUnsaved() {
        return this.pending.length > 0 || (!this.storage && this.memory.outbox.length > 0);
    }
    /**
     * Whether the answer names another account than the copy's (a 409 refusal names the signed-in one); if so the copy
     * is switched to it (`switchTo`).
     */
    async switched(answer, asked) {
        if (!answer.scope || answer.scope === asked || !(answer.ok || answer.status === 409))
            return "no";
        // The switch is limited per drain, so a browser whose sign-in keeps changing can't keep it busy.
        if (++this.switches > MAX_SWITCHES)
            return "failed";
        return (await this.switchTo(answer.scope, asked)) ? "yes" : "failed";
    }
    scheduleRetry() {
        this.clearRetry();
        if (this.stopped)
            return;
        this.retryTimer = setTimeout(() => void this.run(true), this.retryDelay);
        this.retryDelay = Math.min(this.retryDelay * 2, MAX_RETRY);
    }
    clearRetry() {
        if (this.retryTimer !== null)
            clearTimeout(this.retryTimer);
        this.retryTimer = null;
    }
    /**
     * Drains the existing outbox now instead of at the next scheduled retry, starting the retry delay over; used once
     * the sign-in session has been renewed. Nothing new is queued, and the gate and single-drain checks still apply.
     */
    wake() {
        this.retryDelay = MIN_RETRY;
        return this.sync();
    }
    /**
     * Syncs now and again whenever the page becomes visible or the device comes back online, and follows changes other
     * tabs make to the saved state. The returned cleanup removes the listeners, cancels any scheduled retry and stops
     * new automatic syncs and follow-ups until `start` runs again; a drain already sending may still finish, and
     * explicit `sync` calls keep working.
     */
    start() {
        this.stopped = false;
        const wake = () => {
            if (document.visibilityState === "visible") {
                this.retryDelay = MIN_RETRY;
                void this.run(true);
            }
        };
        const onStorage = (e) => {
            if (e.key === this.spec.storageKey || e.key === null)
                this.refresh();
        };
        // Syncing paused by the gate resumes once it clears.
        const gate = this.gate();
        let wasBlocked = gate.isBlocked();
        const onGate = () => {
            const blocked = gate.isBlocked();
            if (wasBlocked && !blocked) {
                this.retryDelay = MIN_RETRY;
                void this.run(true);
            }
            wasBlocked = blocked;
        };
        const unsubscribe = gate.subscribe(onGate);
        document.addEventListener("visibilitychange", wake);
        addEventListener("online", wake);
        addEventListener("storage", onStorage);
        void this.run(true);
        return () => {
            document.removeEventListener("visibilitychange", wake);
            removeEventListener("online", wake);
            removeEventListener("storage", onStorage);
            unsubscribe();
            this.stopped = true;
            this.clearRetry();
        };
    }
}
