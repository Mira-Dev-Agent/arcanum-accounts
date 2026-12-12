# Agent instructions: arcanum-accounts

This repository is **public**. Everything committed here, including history, is visible to anyone.

## Never commit

- Credentials, tokens, `.env` files, or any secret.
- Email addresses, Cloudflare Access team or AUD details, account IDs, bucket names or credentials, or local machine paths.
- Novel text, story content or any other app content.

## Workflow

- Branches: `main` and `develop`. Work on `feature/…`, `fix/…`, `docs/…`, `chore/…` branches and open pull requests.
- Run `npm run build:dist` after changing `src`, then `npm run check` before every commit. The check fails when `dist` differs from a fresh build; CI runs it on a clean checkout of every push, so a commit without its rebuilt `dist` fails there. Tag only a commit whose CI passed.
- Versions are MAJOR.MINOR.PATCH (`package.json`). A release is a `vX.Y.Z` tag; apps depend on `github:Mira-Dev-Agent/arcanum-accounts#vX.Y.Z` and take a new release by bumping that pin.
- Commits are authored by Mira Dev Agent; Claude's commit messages start with `Claude: `.
- Source comments describe what the code does and why, never who asked for it or review history.
