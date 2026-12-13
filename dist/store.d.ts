/** A queued change: a unique mutation id and when it was made on this device (milliseconds; absent in old entries). */
export interface Change {
    id: string;
    at?: number | undefined;
}
/** How a response refused a request, if it did (see `SyncGate`); null when the server answered the request itself. */
export type Refusal = "session" | "denied" | "refused" | "unreadable" | null;
/** What an app supplies to describe its state API and saved state. */
export interface SyncSpec<S, M extends Change, V> {
    /** Browser storage key of the saved state. */
    storageKey: string;
    /** Prefix of the two cross-tab lock names. */
    lockPrefix: string;
    /** Path of the state API's `GET`. */
    statePath: string;
    /** This app's version, sent with every request. */
    appVersion: string;
    /** Headers added to every request, such as one that tells API calls apart from navigations. */
    headers?: Record<string, string>;
    /** The server state before anything was fetched. */
    emptyState(): S;
    /** The server state in a response or saved copy, or null when it doesn't validate. */
    parseState(raw: unknown): S | null;
    /** A saved change, or null when it doesn't validate (the whole saved copy is then discarded). */
    parseChange(raw: unknown): M | null;
    /** The request that sends a change; its body must carry the change's id as `mutationId`. */
    request(change: M): {
        method: string;
        path: string;
        body: unknown;
    };
    /** Accepted changes reduced to their combined effect; the id kept for each is the newest contributing change's. */
    compact(acked: readonly M[]): M[];
    /**
     * Unsent changes reduced to their combined effect, for the outbox cap; without it the outbox isn't combined. The
     * store passes runs of changes made on the same day, oldest first. Sending the result in order must leave the
     * server where sending the input would, and every result must be a request the state API accepts (within its size
     * limits), or the server would drop it as malformed. A result may be one of the input changes, returned as it is;
     * the store gives every other result a fresh id and the run's latest time, so ids are never reused for a different
     * payload.
     */
    compactOutbox?(outbox: readonly M[]): M[];
    /** The view: the server state with the given changes applied, oldest first. Must not change its arguments. */
    view(state: S, changes: readonly M[]): V;
    /** The account a saved copy without a `scope` field belongs to (copies saved before accounts were named). */
    legacyScope?: string;
}
/**
 * An app's own pause on syncing (such as a denial record): while `isBlocked`, nothing is sent or pulled, and syncing
 * resumes when a subscriber is told it cleared. `stamp` is taken when a request is sent; `reportDenied` and
 * `confirmAuthorised` are told what a response said.
 */
export interface SyncGate<Stamp = unknown> {
    ready(): Promise<void>;
    isBlocked(): boolean;
    subscribe(listener: () => void): () => void;
    stamp(): Stamp;
    reportDenied(): void | Promise<void>;
    confirmAuthorised(seen: Stamp): void | Promise<void>;
}
/** Where the store reports what it learned about the connection and the sign-in. */
export interface SyncConnection {
    report(state: "online" | "offline" | "session"): void;
    /** A 2xx came back, which the Worker answers only after checking the sign-in. */
    authenticated(): void;
    /** Whether a fetch error means the network is unreachable. */
    isNetworkFailure(error: unknown): boolean;
}
type KeyValueStorage = Pick<Storage, "getItem" | "setItem">;
export interface SyncOptions {
    fetch?: typeof fetch;
    /** Shared saved state; null keeps it in memory only. Defaults to `defaultStorage()`. */
    storage?: KeyValueStorage | null;
    newId?: () => string;
    /** Runs `task` while holding the named cross-tab lock and returns its result. */
    withLock?: <T>(name: string, task: () => Promise<T>) => Promise<T>;
    /** Deadline for each push and pull; `SYNC_TIMEOUT_MS` by default. */
    timeoutMs?: number;
    /** Outbox length past which `SyncSpec.compactOutbox` combines it; `OUTBOX_CAP` by default. */
    outboxCap?: number;
    /**
     * Set only when `storage` holds the only copy of the outbox, so unsent changes may be combined. By default this is
     * true for memory and for localStorage under Web Locks, and false for any other storage (`holdsOnlyCopy`).
     */
    outboxIsOnlyCopy?: boolean;
    /** Called when the Worker refuses this app version as too old (426), once no change exists only in this page. */
    onUpdateRequired: () => void;
    /** Classifies refusals; by default a redirect or 401 is an expired session and nothing else is a refusal. */
    refusalOf?: (response: Response) => Promise<Refusal>;
    /** The app's pause on syncing; returned fresh on each use. None by default. */
    gate?: () => SyncGate;
    connection?: SyncConnection;
}
/** How long one push or pull, body included, may take before it is retried later. */
export declare const SYNC_TIMEOUT_MS = 15000;
/** Outbox length past which unsent changes are combined (`SyncSpec.compactOutbox`). */
export declare const OUTBOX_CAP = 100;
/** The saved copy: the account it belongs to, the last server state, accepted changes and the outbox. */
export interface SavedState<S, M> {
    v: 1;
    /** The account this copy belongs to; null while not known; absent in copies saved before accounts were named. */
    scope?: string | null;
    snapshot: S;
    acked: M[];
    outbox: M[];
}
/** Whether a response means the sign-in session has expired: a redirect (only Access's sign-in) or a 401. */
export declare function sessionExpired(response: {
    type: string;
    status: number;
}): boolean;
/**
 * localStorage, shared by all tabs, when Web Locks can serialize their writes. Without Web Locks, each tab keeps its
 * own state in sessionStorage instead (it still survives a reload of that tab), because unlocked tabs writing one
 * shared record could replace each other's newer state.
 */
export declare function defaultStorage(): Storage | null;
export declare class SyncCore<S, M extends Change, V> {
    protected readonly spec: SyncSpec<S, M, V>;
    private draining;
    /** Counts sync requests that arrived while one was already running. */
    private requestsWhileBusy;
    private retryDelay;
    private retryTimer;
    /** Set by `start`'s cleanup: no new automatic sync, retry or follow-up starts until `start` runs again. */
    private stopped;
    /** The state when there is no shared storage. */
    private memory;
    /**
     * Changes made in this tab that aren't saved yet: waiting for the state lock, or kept after a failed save until a
     * save works. They are shown on top of the saved state.
     */
    private pending;
    private view;
    private readonly listeners;
    /** Account switches made in the current drain (`MAX_SWITCHES` at most). */
    private switches;
    /** The account of the copy last shown here, so a switch made by another tab is noticed. */
    private shownScope;
    private readonly fetchImpl;
    private readonly onUpdateRequired;
    /** Storage shared with other tabs, or null when there is none. */
    private readonly storage;
    protected readonly newId: () => string;
    private readonly withLock;
    private readonly timeoutMs;
    private readonly outboxCap;
    /**
     * False when the outbox may have independent copies (`holdsOnlyCopy`, `SyncOptions.outboxIsOnlyCopy`). Combining
     * then stays off: both copies may still send a change one of them already sent, and only an unchanged id lets the
     * server skip the repeat, while a combined change carries a fresh id the server has never seen.
     */
    private readonly combinesOutbox;
    private readonly refusalOf;
    private readonly gate;
    private readonly connection;
    private readonly sendLock;
    private readonly stateLock;
    constructor(spec: SyncSpec<S, M, V>, options: SyncOptions);
    subscribe: (listener: () => void) => (() => void);
    getView: () => V;
    /** The account the saved copy belongs to: null while it isn't known yet. */
    scope(): string | null;
    /**
     * Whether a change is still waiting to be sent: in the saved outbox or not yet saved by this tab. False also once
     * it was dropped (rejected or expired); `onAccepted` reports acceptance.
     */
    isPending(id: string): boolean;
    /** Called in the tab that sent a change, once the server accepted it and the outbox records that. */
    protected onAccepted?(change: M): void;
    /** Called when this tab drops the changes and session marks of an account no longer shown. */
    protected onForget(): void;
    /** Shows changes at once, then saves them to the shared outbox under the state lock and syncs. */
    protected add(changes: M[]): void;
    /**
     * Moves pending changes into the shared outbox under the state lock. If the save fails they stay pending, in order
     * and ahead of any changes made since, for the next attempt.
     */
    private savePending;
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
    private capOutbox;
    private empty;
    /** The account a saved copy belongs to: absent means the legacy account (if any), null means not known yet. */
    private scopeOf;
    /** The saved copy in `raw`, or null when any part of it doesn't validate. */
    private parseSaved;
    private load;
    /**
     * Re-reads the saved state, changes it and writes it back, then refreshes the view. Callers hold the state lock, so
     * no other tab writes in between. Returns false, changing nothing, when the state can't be saved; callers decide
     * whether to retry.
     */
    private write;
    /** Runs `change` on the saved state while holding the state lock; false when it couldn't be saved. */
    private locked;
    /** Recomputes the view from the saved state (also called when another tab changed it). */
    refresh(saved?: SavedState<S, M>): void;
    /** Drops this tab's unsaved changes and session marks, which belong to the account no longer shown. */
    private forget;
    /**
     * A response named `next` as the signed-in account while the saved copy is `asked`'s. A copy whose account isn't
     * known yet (nothing was saved before) is adopted with what was done meanwhile; another account's copy is replaced
     * by an empty one for `next`, and the next pull fills it. Changes are made under the state lock against the copy as
     * it is now, so a switch another tab already made isn't repeated.
     */
    private switchTo;
    /**
     * Sends queued changes, then fetches the server state. Safe to call at any time, including after `start`'s cleanup.
     * A call made while a sync is already running is folded into it: that sync's follow-up covers it while the store is
     * started, and after cleanup no separate attempt is guaranteed.
     */
    sync(): Promise<void>;
    /**
     * One sync. An automatic one (after a change, a retry, a wake-up or a follow-up) checks, after waiting for the gate
     * and again once it holds the send lock, that `start`'s cleanup hasn't run; a sync the app asked for runs regardless.
     * Entering `drain` is the cancellation point: a drain already sending finishes its remaining requests and the pull
     * even if cleanup runs meanwhile, sending whatever the outbox holds, including changes queued after cleanup, which
     * the next start would otherwise send.
     */
    private run;
    /** Sends the outbox oldest first, then pulls; false when something must be retried later. */
    private drain;
    private drainFrom;
    /** Headers every state request carries: the app version, and the account the saved copy belongs to once known. */
    private headers;
    private send;
    private pull;
    /**
     * Reports how the server answered; false when the request was refused (an expired session, a denial, which the
     * gate records, or another refusal). `seen` is the gate's stamp from when the request was sent. The gate's writes
     * run on their own and aren't waited for, so a slow gate can't hold the send lock.
     */
    private report;
    /**
     * Whether the Worker refused this app version as too old (426). The change stays queued; the update hook switches
     * to the current build, which sends it again after the reload. A reload would lose changes that exist only in this
     * page, so the hook waits until they are saved; the next refusal after that asks again.
     */
    private outdated;
    /** Whether changes exist only in this page: pending after a failed save, or queued without storage. */
    hasUnsaved(): boolean;
    /**
     * Whether the answer names another account than the copy's (a 409 refusal names the signed-in one); if so the copy
     * is switched to it (`switchTo`).
     */
    private switched;
    private scheduleRetry;
    private clearRetry;
    /**
     * Drains the existing outbox now instead of at the next scheduled retry, starting the retry delay over; used once
     * the sign-in session has been renewed. Nothing new is queued, and the gate and single-drain checks still apply.
     */
    wake(): Promise<void>;
    /**
     * Syncs now and again whenever the page becomes visible or the device comes back online, and follows changes other
     * tabs make to the saved state. The returned cleanup removes the listeners, cancels any scheduled retry and stops
     * new automatic syncs and follow-ups until `start` runs again; a drain already sending may still finish, and
     * explicit `sync` calls keep working.
     */
    start(): () => void;
}
export {};
