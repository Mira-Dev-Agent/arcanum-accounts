# Changelog

## 0.2.0

- The browser sync store (`store`) and request deadlines (`deadline`), moved from Arc's Library and made generic over each app's state and changes.
- An app may supply `SyncSpec.compactOutbox` to combine unsent changes once the outbox passes `OUTBOX_CAP` (100), so the outbox stays bounded while nothing can be sent.

## 0.1.0

- Access assertion verification (`access`), per-account scopes (`scope`), client version checks (`version`) and the state-request checks (`state-api`), moved from Arc's Library.
