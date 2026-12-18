# Deployment checklist

There is **one** deploy path: `scripts/deploy_dist.py` (SFTP). It uploads every file, checks each
remote SHA-256, then deletes remote files that are not in the folder being uploaded. `deploy.py`
only forwards to it. See [ROLLBACK.md](./ROLLBACK.md) before touching production.

| | URL | Base path | How |
|---|---|---|---|
| Staging | `https://test.1ink.us/the-jokesters-staging/` | `/the-jokesters-staging/` | `npm run deploy` or the **Deploy dist** workflow |
| Production | `https://test.1ink.us/the-jokesters/` | `/the-jokesters/` | upload a release artifact with `deploy_dist.py` |

**The base path is compiled into the build**, so a staging-path build cannot be promoted to
production. To promote the same bytes, test the `/the-jokesters/` artifact somewhere that serves it
under that same path (another host, for example) before uploading it to production.

## Credentials

Environment only; never commit them. Key auth is preferred.

```bash
export DEPLOY_HOST=1ink.us DEPLOY_USER=... DEPLOY_KEY=~/.ssh/id_ed25519
unset DEPLOY_CLEAN CLEAN_BEFORE_UPLOAD    # clean mode deletes the remote folder BEFORE uploading
pip install paramiko
```

## Deploy to staging

```bash
npm run deploy:dry    # build for /the-jokesters-staging/, list remote actions
npm run deploy        # build, upload, verify, prune
```

`DEPLOY_REMOTE_DIR` defaults to `/var/www/the-jokesters-staging`. The npm commands refuse a folder
whose path does not contain `staging`.

## Release candidate: build once

From a clean clone of the tag (Node from `.nvmrc`):

```bash
git clone --branch v1.0.0-rc.1 https://github.com/ford442/the_jokesters.git rc && cd rc
npm ci && npm run verify:wllama && npm run typecheck && npm run lint:ci && npm run registry:check \
  && npm run test:coverage:ci && VITE_APP_BASE_PATH=/the-jokesters/ npm run build \
  && npm run budget:check
cat dist/version.json    # sha = the tagged commit, dirty = false
tar -C dist -czf ../jokesters-v1.0.0-rc.1-dist.tar.gz .
sha256sum ../jokesters-v1.0.0-rc.1-dist.tar.gz
```

Attach the archive and checksum to the GitHub pre-release. Every later step uses this archive.

## Promote (no rebuild)

Run from the `rc` clone. For production, back up the live folder first.

```bash
sha256sum ../jokesters-v1.0.0-rc.1-dist.tar.gz    # must match the release
export ARTIFACT=$(mktemp -d)
tar -C "$ARTIFACT" -xzf ../jokesters-v1.0.0-rc.1-dist.tar.gz
export TARGET_DIR=...    # folder on the host
DEPLOY_DIST="$ARTIFACT" DEPLOY_REMOTE_DIR="${TARGET_DIR:?}" python3 scripts/deploy_dist.py --dry-run
```

Read the delete list. Only then upload:

```bash
DEPLOY_DIST="$ARTIFACT" DEPLOY_REMOTE_DIR="${TARGET_DIR:?}" python3 scripts/deploy_dist.py
```

## Verify the deployed URL

```bash
npm run smoke -- --url <url> --expect-sha <full sha> --flows launch,script,presets,error,cpu
RELEASE_EXPECTED_SHA=<full sha> npm run release:capture -- <url>
npm run release:report
```

Then by hand:

- [ ] [REAL_GPU_CHECKLIST.md](./REAL_GPU_CHECKLIST.md) on a desktop GPU (Chrome or Edge)
- [ ] one phone
- [ ] one machine or browser profile without WebGPU

## Server headers

`public/.htaccess` (copied to `dist/`) sends `Cross-Origin-Opener-Policy: same-origin` and
`Cross-Origin-Embedder-Policy: credentialless`, which need `mod_headers`. Each header must appear
**once**; if the server config also adds them, browsers drop the duplicate and
`crossOriginIsolated` is `false`. The service worker adds them on hosts that cannot
(`src/utils/crossOriginIsolation.ts`). nginx:

```nginx
add_header Cross-Origin-Opener-Policy "same-origin" always;
add_header Cross-Origin-Embedder-Policy "credentialless" always;
```

## Assets that are not in `dist/`

LLM weights and the Supertonic voice models load at runtime from `storage.1ink.us` (with a mirror)
or Hugging Face. See [MODEL_HOSTING.md](./MODEL_HOSTING.md).
