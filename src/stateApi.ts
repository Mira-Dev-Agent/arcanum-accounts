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
import { CLIENT_VERSION_HEADER, mustUpdate, type Version } from "./version.js";

/** Header naming whose state a request or response is about (an opaque scope id, see `./scope.ts`). */
export const SYNC_SCOPE_HEADER = "x-sync-scope";

export interface StateRequestCheck {
  /** The signed-in account's scope id. */
  scopeId: string;
  /** The minimum app version in force (`effectiveMinimum`). */
  minimum: Version | null;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

/** The refusal for an app too old for the state API (also used for retired paths only old apps call). */
export function updateRequired(): Response {
  return json(426, { error: "update_required" });
}

/** The refusal for a request whose app version or scope doesn't pass; null when it may proceed. */
export function stateRefusal(request: Request, check: StateRequestCheck): Response | null {
  if (mustUpdate(request.headers.get(CLIENT_VERSION_HEADER), check.minimum)) return updateRequired();
  if (request.headers.get(SYNC_SCOPE_HEADER) !== check.scopeId) return json(409, { error: "scope_mismatch" });
  return null;
}
