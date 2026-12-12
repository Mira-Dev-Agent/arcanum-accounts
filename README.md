# arcanum-accounts

Account behaviour shared by the Arcanum reader apps, so every app signs people in, separates their state and handles outdated clients the same way.

## Entry points

| Import                       | What it does                                                                                                                                                                                                                                                                                                                                                                                     |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `arcanum-accounts/access`    | Verifies Cloudflare Access assertions (`Cf-Access-Jwt-Assertion`): RS256 against the team's keys, issuer, audience, expiry, `type: "app"`, and exactly one subject, a person's email or an allowed service token's client ID. Signing keys are fetched with `redirect: "manual"` (Workers before compatibility date 2026-12-22 reject `redirect: "error"`) and cached. Runs in Workers and Node. |
| `arcanum-accounts/scope`     | Maps an identity to its per-account state object: the owner emails share `owner`, everyone else gets an opaque `p-…` (person) or `s-…` (service token) id.                                                                                                                                                                                                                                       |
| `arcanum-accounts/version`   | Parses and compares MAJOR.MINOR.PATCH, caps a configured minimum at the deployed version, and decides whether a request's `x-client-version` must update first.                                                                                                                                                                                                                                  |
| `arcanum-accounts/state-api` | The checks before any per-account state request: 426 `update_required` for an outdated app, then 409 `scope_mismatch` unless `x-sync-scope` names the signed-in scope.                                                                                                                                                                                                                           |

Each app keeps its own state schema, routes, storage and UI.

## Using it

```json
"dependencies": { "arcanum-accounts": "github:Mira-Dev-Agent/arcanum-accounts#v0.1.0" }
```

The package ships built ES modules and type declarations in `dist`, so installing it needs no build step.

## Developing

```sh
npm ci
npm run build:dist   # after changing src
npm run check   # lint, format, types, tests, and dist up to date
```
