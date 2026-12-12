/**
 * Which per-account state object a signed-in identity uses, and the opaque scope id the app keys its saved copy by.
 *
 * - The owner emails (a comma-separated setting, normalized) all map to the object named `owner`, which holds
 *   the state kept before state became per person, so nothing moves.
 * - Any other person gets `person:<email>`; a service token gets `service:<client id>`, so agent tests never
 *   read or change a person's state.
 *
 * The scope id sent to the app is `owner` for the owner object and otherwise a SHA-256 digest of the object
 * name, so the app can tell identities apart without the response naming anyone.
 */
import { type AccessIdentity } from "./access.js";
export interface StateScope {
    /** The Durable Object name. */
    name: string;
    /** The opaque id the app keys its saved state by. */
    id: string;
}
export declare const OWNER_SCOPE = "owner";
export declare function stateScope(identity: AccessIdentity, ownerEmails: string | undefined): Promise<StateScope>;
