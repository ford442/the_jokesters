# Rollback

**Status:** rehearsed **locally** on 2026-12-18: the client behaviour in headless Chromium against a
static server with the live host's cache headers, and the backup and restore commands against a
throwaway SFTP server on the same machine. Neither has been run against a real host. #455 requires a
staging rehearsal with timings before the first promotion.

## When to roll back

Proposed triggers, for the owner to confirm. Any one is enough:

- live `version.json` does not match the release SHA, or says `dirty: true`
- the bare URL and `/index.html` differ, or `crossOriginIsolated` is not `true`
- `npm run smoke -- --url <production URL>` fails on something not in `scripts/smoke-allowlist.json`
  (if the only failure is the model host being unreachable, rerun once before deciding)
- a manual pass cannot load a model, render the stage, or hear voice

**Who decides (proposed):** the repository owner. Whoever is deploying may roll back without waiting
when a trigger above is met. Keep #455 open after any rollback.

## Before every promotion: back up the live folder

Nothing else holds a copy of what production serves today.

```bash
export DEPLOY_HOST=1ink.us DEPLOY_USER=... DEPLOY_KEY=~/.ssh/id_ed25519
export PROD_DIR=...    # production folder ON THE HOST; confirm it, this repo does not record it
export BACKUP=$HOME/jokesters-backups/prod-$(date -u +%Y%m%dT%H%M%SZ)
mkdir -p "$(dirname "$BACKUP")"

echo "get -rp \"$PROD_DIR\" \"$BACKUP\"" |
  sftp -b - -i "$DEPLOY_KEY" -P "${DEPLOY_PORT:-22}" "$DEPLOY_USER@$DEPLOY_HOST"

ls -A "$BACKUP"        # includes dotfiles such as .htaccess
curl -s https://test.1ink.us/the-jokesters/index.html | sha256sum
sha256sum "$BACKUP/index.html"    # must match the line above
```

Record the backup path in the release report.

## Roll back

Needs Python with `paramiko`, and the `DEPLOY_*` variables from above. In a new shell, set them and
`PROD_DIR` again. Set `SOURCE` to what you are restoring: the backup folder, or a folder holding a
previous release's extracted `dist` archive (check its SHA-256 first).

```bash
export SOURCE=...     # e.g. the backup path recorded in the release report
export PROD_DIR=...   # the production folder on the host
unset DEPLOY_CLEAN CLEAN_BEFORE_UPLOAD    # clean mode deletes the live folder BEFORE uploading

export RESTORE=$(mktemp -d)/dist
cp -a "${SOURCE:?}" "$RESTORE"

# Required: change the service worker's bytes so open clients update (see below).
printf '\n// rollback %s\n' "$(date -u +%FT%TZ)" >> "$RESTORE/service-worker.js"

DEPLOY_DIST="$RESTORE" DEPLOY_REMOTE_DIR="${PROD_DIR:?}" python3 scripts/deploy_dist.py --dry-run
```

Read the dry-run output: the script **deletes every remote file that is not in `$RESTORE`**. Only
then run the restore:

```bash
DEPLOY_DIST="$RESTORE" DEPLOY_REMOTE_DIR="${PROD_DIR:?}" python3 scripts/deploy_dist.py
```

Do not use `npm run deploy` here: it rebuilds, and it targets the staging path.

## Verify

```bash
URL=https://test.1ink.us/the-jokesters
curl -s "$URL/" | sha256sum
curl -s "$URL/index.html" | sha256sum      # compare both with the restored files
curl -s "$URL/service-worker.js" | tail -1 # shows the rollback comment
curl -s "$URL/version.json"                # releases from 1.0.0 on; older builds have none
```

Then load the site in a normal profile that had the bad release open.

## How already-open clients pick up the rollback

The service worker is registered with `autoUpdate`: a page reloads when a **new** worker activates.
The worker has no precache manifest, so two releases can ship a byte-identical
`service-worker.js`, and then nothing tells open pages that anything changed.

| After restoring the previous files | Same worker bytes | Worker bytes changed |
|---|---|---|
| Open tab, left alone for 10 s | old release | old release |
| A second tab opens the site | **bad release** (from HTTP cache) | previous release |
| The first tab, after that | bad release | previous release (reloaded itself) |
| First tab, manual reload | previous release | previous release |

So:

- Always change the worker's bytes, as in the step above.
- An open tab that nobody navigates or reloads can stay on the bad release. Ask users to reload.
- Pages are cached for up to 10 minutes (`max-age=600`), so a new visit just after the rollback may
  still get the bad page. A reload fixes it.
- The forced reload interrupts a running show.
- The restore deletes the bad release's hashed chunks. A tab still on it can fail to open a mode
  until it reloads.

## Rolling back to the pre-1.0 production build

The build live on 2026-12-18 is not cross-origin isolated, serves different pages at the bare URL
and `/index.html`, and has no `version.json`. Restoring it restores those defects, so compare file
hashes, not `version.json`.

## Rehearsal timings

| Step | Staging | Date |
|---|---|---|
| Back up | not yet measured | |
| Restore (upload, verify, prune) | not yet measured | |
| Open client on previous release | not yet measured | |
