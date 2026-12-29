# Changelog

Every change made after the first working deployment is listed here. Each code change carries a tag
comment (`[HL-FIX-xx]` or `[HL-SEC-xx]`) in the source, so `git grep "HL-SEC-01"` finds it.
Branch `baseline/v1.0.0` marks the first working deployment (commit 66df85f). To undo a change, use
GitHub's "Revert" button on its pull request, or `git revert <commit>`.

## Unreleased — PR "Fix Vercel install command and first security fixes"

| Tag | Files | Change | Why |
|---|---|---|---|
| HL-FIX-01 | `backend/vercel.json`, `backend/package.json`, `backend/package-lock.json`, `backend/src/embeddings.js` | Install command `npm install --omit=optional` → `npm ci --omit=dev`; `@huggingface/transformers` moved from optionalDependencies to devDependencies | `--omit=optional` also removed the `@napi-rs/canvas` native binary, so the committed config crashed PDF upload (it only worked because of a Vercel dashboard override). The 548 MB local model still never ships. `npm ci` installs exactly the lockfile. |
| HL-FIX-02 | `backend/package.json`, `backend/package-lock.json` | `@napi-rs/canvas` pinned to `0.1.80` (the version pdf-parse requires) and deduped | Three copies of the canvas native binary were installed (1.2.1, 0.1.80, 0.1.100). Now one. Production install: 304 MB → 179 MB, native binaries 6 → 2. |
| HL-SEC-01 | `backend/src/config.js`, `backend/tests/config.test.js` | On Vercel, startup fails if `JWT_SECRET` is not set | Without it the API would sign tokens with the public development secret, so anyone could forge a login. |
| HL-SEC-02 | `backend/src/auth.js`, `backend/tests/api.test.js` | Login runs a bcrypt compare even when the email is unknown | Before, an unknown email answered faster than a wrong password, which revealed which accounts exist. |
| HL-SEC-03 | `backend/src/app.js`, `backend/tests/api.test.js` | A failed PDF upload returns "Could not read this PDF" + `request_id`; the real error goes to the server log | Raw parser and provider errors were sent to the browser. |

Verified: 35/35 backend tests (Node 22, local MiniLM); production-identical install (`npm ci --omit=dev`)
parses all 10 sample PDFs and loads the Vercel handler. Not verified: a real Vercel deployment — check the PR's
Vercel preview before merging.
