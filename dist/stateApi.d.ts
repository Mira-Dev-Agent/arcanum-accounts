/**
 * The account checks every per-account state request passes before a Worker reads or changes state:
 * - the app version (`./version.ts`): too old, or none named, is refused with 426 `{ "error": "update_required" }`;
 * - the scope: the request must name the signed-in account's scope id in `x-sync-scope`, or it is refused with
 *   409 `{ "error": "scope_mismatch" }`, so a change queued for one account is never applied to another.
 *
 * The version check comes first, so an outdated app is told to update rather than to switch accounts. Callers add
 * the signed-in scope to every response (`SYNC_SCOPE_HEADER`), refusals included, so the app learns which account
 * is signed in.
 */
import { type Version } from "./version.js";
/** Header naming whose state a request or response is about (an opaque scope id, see `./scope.ts`). */
export declare const SYNC_SCOPE_HEADER = "x-sync-scope";
export interface StateRequestCheck {
    /** The signed-in account's scope id. */
    scopeId: string;
    /** The minimum app version in force (`effectiveMinimum`). */
    minimum: Version | null;
}
/** The refusal for an app too old for the state API (also used for retired paths only old apps call). */
export declare function updateRequired(): Response;
/** The refusal for a request whose app version or scope doesn't pass; null when it may proceed. */
export declare function stateRefusal(request: Request, check: StateRequestCheck): Response | null;
