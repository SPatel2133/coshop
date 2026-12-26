# Production backend rollout

This runbook releases the CoShop room backend to the production Cloudflare Worker. Every step that changes production needs explicit approval first. Merging to `main` is one of those steps, because it publishes the site.

- **Target:** Worker `coshop`, using the top-level Wrangler environment (`--env=`). Its public origin is `https://coshop.coshop-portfolio-2133.workers.dev`.
- **Never target** `portfolio-preview` (`coshop-portfolio-preview`). Preview has its own room storage, abuse-limit storage, signing secret and origins.
- **Frontend:** Vercel publishes the site each time something merges to `main`, so it isn't a step in a backend rollout. If the site needs a Worker change to work, release the Worker first. See [Release the frontend](#release-the-frontend).

## Production state

Recorded 2026-12-25, after releasing `03ad2d1`, from Wrangler, the Vercel CLI and public HTTP. Update this table and the Worker rollback command after every Worker release.

| Item | Value |
| --- | --- |
| Frontend | Vercel project `coshop-portfolio-preview` builds `https://trycoshop.vercel.app/` from `main` on every merge, with `VITE_ROOM_BACKEND_ORIGIN` stored for Production. The site's files last changed in `03ad2d1`: `index-CoV6gYo5.js` and `index-g4cDBWjh.css`. |
| Active Worker version | `ff902a2e-1ddb-4ba6-9b01-84000b0c47e3` at 100% of traffic, released from `03ad2d1` on 2026-12-25; `GET /api/version` reports that commit. The previous release is `bc277971-d9f4-480d-b47f-9489b42c88b8` (`da2951f`), before it `41f35bc0-070c-4255-9522-f8e5d39610d1` (`28ab8e8`), then `b54ddaa4-c28d-4773-a921-3b9bcaeae8cb` (`e6d9249`) and `5a68859d-3695-4032-b909-1c250e62fc2e` (`86d9112`). |
| Room storage | `ROOMS` binds to the `coshop` script's `RoomObject` SQLite Durable Object namespace. |
| Rate limits | `ABUSE_LIMITS` binds to the `coshop` script's `AbuseObject` SQLite Durable Object namespace. |
| Assets | `ASSETS`, from `dist/client`. Only `/api/*` runs the Worker first. |
| Invite signing | `INVITE_SIGNING_SECRET` is a secret binding. It is not in `wrangler.jsonc`. |
| Approved frontend origins | `ROOM_FRONTEND_ORIGIN` is a plain-text variable set only in the Worker settings: `https://coshop-portfolio-preview.vercel.app,https://trycoshop.vercel.app`. |
| Durable Object migrations | Tag `v1-rooms`, the same as `wrangler.jsonc`. No class migration is pending. |
| Observability | Off on the active version. |

### What preserves current rooms and invites

- **Room data.** A deploy to the same script keeps the class names `RoomObject` and `AbuseObject` on the same namespaces. Existing rooms and limits stay in place.
- **Invites.** Wrangler keeps secret bindings on deploy, so the signing secret stays the same and current invites and seat tokens keep working.
- **Origins.** `--keep-vars` keeps `ROOM_FRONTEND_ORIGIN`. Without it, a deploy from `wrangler.jsonc` deletes that variable and breaks cross-origin access from the Vercel frontend. `pnpm run deploy:cloudflare` always passes `--keep-vars`.
- **No preview settings.** Never copy preview bindings, secrets or origins into production, and don't pass `--var` for production secrets.

## What the release of `03ad2d1` changed

Found by [the fault test](../evidence/fault-test.md) and by checking its findings. The site went live at 20:58 UTC on 2026-12-25, when [#14](https://github.com/SPatel2133/coshop/pull/14) merged, and the Worker at 22:35 UTC.

- **Worker:** `server/bag.js`, `server/rooms.js` and `worker.mjs`. The room remembers the bag edits it refused and repeats the refusal to a late copy. `server/config.js` raises the default `JOIN_LIMIT_PER_10_MIN` from 60 to 600. That variable isn't set in production, so the default applies.
- **Migration 0009:** `drizzle/room-object/0009_refused_edits.sql` adds one empty table, `refused_edits`. Each room's Durable Object runs it the first time it starts on the new code.
- **Frontend:** `client/realtime.js` and `react/room-store.js`. The client judges a connection by whether its last heartbeat was answered, replaces a silent one without waiting for the browser to close it, and stays in the room when a reconnect is limited.
- **Order:** either part can go first. The fault test ran on both mixes of old and new beforehand. Its one failure was the refusal bug itself, on the old Worker.
- **Upgrade and code rollback:** checked on disposable local storage. One room went from the old Worker to the new one, back to the old one, and to the new one again. Its seat, bag and invite worked at every step.
- **Live checks:** in Chrome, with throwaway sample rooms, at 390 px and 1440 px. One room was opened on the old Worker and kept open through the Worker release. Neither page had to reconnect, an edit accepted before the release and resent after it counted once, and the invite still worked. The old Worker counted a late copy of a refused edit, and the new one refused it. An edit made on a cut-off connection survived a reload and counted once. `wrangler tail` showed no exceptions during the checks.
- **Only measured locally:** a connection that goes silent, a tab hidden for 15 minutes, and a reconnect turned away by the limit.
- **Not checked:** iPhone Safari, Firefox, Shopify, a room that stays busy through a release, and the error graph in the Cloudflare dashboard.

## What the release of `da2951f` changed

- **Worker:** `server/realtime.js`, `server/rooms.js` and `worker.mjs`. A bag edit, share, message or activity ping no longer rebuilds the whole room unless someone's presence may have changed. There was no migration and no settings change.
- **Frontend:** unanswered bag edits are saved in the browser and resent.
- **Order:** either part can go first. A local rehearsal passed with the old site on the new Worker, both new, and the new site on the old Worker, carrying one room through all three.
- **Live checks:** in Chrome, with throwaway sample rooms. Two shoppers kept the same bag at 390 px and 1440 px through reconnects. An edit made on a cut-off connection survived a reload and counted once. A room made before the release kept its bag, and its invite still worked. `wrangler tail` showed no exceptions during the checks.
- **Not checked:** iPhone Safari, Firefox, Shopify, and the error graph in the Cloudflare dashboard.

## What the November release changed

These backend changes went out in November 2026, after `86d9112`:

- **Checkout resume:** `server/checkout.js` and `server/haul.js`. A checkout lease remembers its hosted checkout URL, and checkout attempts record an outcome.
- **Migration 0008:** `drizzle/room-object/0008_checkout_resume.sql` adds `checkout_leases.checkout_url` and `haul_checkouts.outcome`. Attempts that already have a cart are marked `opened`. Each room's Durable Object runs the migration the first time it starts on the new code.
- **Committed bag-command replay:** `server/rooms.js`. If a client retries a bag change the server already accepted, it gets the original acknowledgement back, even while checkout locks the bag.
- **Generic errors:** `server/realtime.js` and `worker.mjs`. Unexpected failures return `SERVER_ERROR` and nothing internal.
- **Webhook outcome logging:** `server/order-webhook.js` and `worker.mjs`. The log records only the outcome and a well-formed webhook ID.
- **Build marker:** `GET /api/version` returns `{"commit":"<40-hex SHA>"}`, or `"unknown"` when no commit was stamped. It returns only the commit, with no account identifiers, configuration or credentials.

### Migration checks

All on disposable local Wrangler storage, never production:

- **Fresh storage:** schema versions 1–8 are recorded, and a bag add succeeds.
- **Upgrade:** a room built on `86d9112` (schema 7) had a bag line plus synthetic checkout rows added, one with a cart and one without. After the candidate started on the same storage:
  - Schema 8 was recorded.
  - The existing seat token resumed with 200.
  - The bag was unchanged.
  - The pre-upgrade invite still admitted a new shopper (201).
  - New bag changes succeeded.
  - The attempt with a cart reads `outcome='opened'`, the one without reads `pending`, and the lease gained an empty `checkout_url`.
- **Code rollback:** `86d9112` started again on the upgraded storage. It resumed the same room (200) with the bag and all three shoppers, and accepted a new bag change.

## Persisted Worker logs

This rollout keeps `"observability": { "enabled": false }`, the same as the active production version, so it changes no logging settings. Persisted logs are a separate approval decision.

- **Enabling them:** replace that line in `wrangler.jsonc` with the following, merge, and run the normal release:

  ```jsonc
  "observability": {
    "enabled": true,
    "head_sampling_rate": 1,
    "redact_query_string": true,
    "logs": { "enabled": true, "head_sampling_rate": 1, "invocation_logs": false, "persist": true },
    "traces": { "enabled": false },
  },
  ```

- **What gets recorded:** the `console.log` outcome line from `logWebhook` in `server/order-webhook.js` (outcome plus a well-formed webhook ID), the `console.warn` in `server/checkout.js`, and uncaught exceptions. Invocation logs and traces stay off because request URLs carry signed invites.
- **Why it isn't needed now:** the sample demo never calls the webhook or checkout paths, and production has no Shopify configuration. Without persisted logs those lines are still visible live through `wrangler tail`.

## Approval gate

Before any production command:

1. This change is merged to `main`, and GitHub Actions passed `test`, `browser` and `faults` on the merge commit.
2. You approved the exact SHA to deploy. Call it `SHA` below.
3. Wrangler is logged in to the account that owns `coshop`.
4. Optional: from `https://trycoshop.vercel.app/`, create a controlled sample room and keep its invite private. You'll use it after the rollout to confirm older invites still work.

## Dry run, from the exact SHA

```sh
git fetch origin
git switch --detach "$SHA"
git status --porcelain                     # must be empty
pnpm install --frozen-lockfile
pnpm exec wrangler deployments status --name coshop   # expect the new version at 100%
pnpm run deploy:cloudflare                 # dry run
grep -c "\"$SHA\"" dist/release/worker.js  # expect a non-zero count
```

`scripts/worker-release.mjs` refuses to run on a checkout with modified or untracked files, so use a fresh checkout rather than one where the browser suite left `test-results/`. It deletes `dist/release` first and fails if the new bundle does not contain the checkout's commit, so a stale bundle cannot pass. It reads the commit with `git rev-parse HEAD` and builds the same-origin assets. Then it runs:

```sh
wrangler deploy --env= --keep-vars \
  --define COSHOP_BUILD_COMMIT:"$SHA" \
  --message "GitHub release $SHA" \
  --dry-run --outdir dist/release
```

The dry run must list exactly `env.ROOMS (RoomObject)`, `env.ABUSE_LIMITS (AbuseObject)` and `env.ASSETS`. The commit is never written in the source; the build substitutes it.

## Deploy (approved SHA only)

```sh
pnpm run deploy:cloudflare --deploy
```

This runs the same command without `--dry-run`. The new version gets 100% of traffic.

**A room in use can keep the old code for up to 5 minutes.** By default, [Cloudflare](https://developers.cloudflare.com/durable-objects/deployments/durable-objects-code-updates/) switches a room when it next goes quiet and leaves its connections open. A room that is still busy after 5 minutes is restarted, which disconnects its shoppers until their pages reconnect. `/api/version` reports the new commit straight away either way. If a check fails in a room that was already open, wait out the 5 minutes and repeat it before rolling back.

## Release the frontend

Merging to `main` releases the site. The Vercel project `coshop-portfolio-preview`, which is the live site despite its name, has been connected to this repository since 2026-12-22. It builds every push to `main` and puts the result on both public addresses, `trycoshop.vercel.app` and `coshop-portfolio-preview.vercel.app`.

- **Merge only after `test`, `browser` and `faults` pass.** Vercel doesn't wait for GitHub Actions.
- **Release the Worker first.** It is still deployed by hand. If a site change needs a new Worker, put the Worker change in its own pull request, merge and deploy that, then merge the site change.
- **Keep the stored variable.** `VITE_ROOM_BACKEND_ORIGIN` holds the Worker's address and is saved in the Vercel project for Production. Without it the build still passes, but the site looks for a backend on its own address and can't open a room.
- **Previews can't open rooms.** Vercel also builds a preview of each pull request. The variable isn't set for previews, and the Worker only accepts the two public addresses.

To see which build is live:

```sh
npx vercel inspect trycoshop.vercel.app --scope s668pate-7365
```

### By hand

If the connection to GitHub isn't working, release from a fresh checkout of the approved SHA. This is how `da2951f` went out:

```sh
npx vercel link --yes --project coshop-portfolio-preview --scope s668pate-7365
rm .env.local && git checkout -- .gitignore   # linking adds a token file and edits .gitignore
npx vercel deploy --prod --skip-domain --yes \
  --build-env VITE_ROOM_BACKEND_ORIGIN=https://coshop.coshop-portfolio-2133.workers.dev
```

`--skip-domain` builds without touching the public address. Check the printed URL first: it should serve the same files as a local build of that commit with the same variable. Then switch both public addresses to it:

```sh
npx vercel promote <printed URL> --yes --scope s668pate-7365
```

## Post-release checks

- [ ] `curl -s https://coshop.coshop-portfolio-2133.workers.dev/api/version` returns `{"commit":"<SHA>"}`.
- [ ] `pnpm exec wrangler deployments status --name coshop` shows the new version at 100%, with the message `GitHub release <SHA>`.
- [ ] `https://trycoshop.vercel.app/` still serves the intended frontend bundle.
- [ ] A fresh two-shopper sample flow passes at 390 px and 1440 px, including reconnect.
- [ ] No new Worker errors: keep `pnpm exec wrangler tail coshop --format pretty` open during the checks, and confirm the error count in the Worker's dashboard metrics stays flat.
- [ ] If you created a controlled pre-release room, its invite still joins.
- [ ] Update the README backend status only after the checks above pass.
- [ ] Physical iPhone Safari and production Shopify paid-order attribution stay marked unverified unless someone tests them with authorization.

## Rollback

Roll the Worker code back to the previous version:

```sh
npx wrangler rollback bc277971-d9f4-480d-b47f-9489b42c88b8 \
  --name coshop --message "Roll back to da2951f"
```

Rooms in use can take up to 5 minutes to go back, the same as in a release. To switch them straight away, add `--durable-objects-code-update-mode immediate`. That disconnects their shoppers until their pages reconnect.

Roll the site back to the build before the live one. The first command lists production builds, newest first:

```sh
npx vercel ls coshop-portfolio-preview --environment production --scope s668pate-7365
npx vercel rollback <URL of the build before the live one> --scope s668pate-7365
```

Neither rollback has been run on production. The old and new combinations of Worker and site were rehearsed locally.

- **A site rollback goes back one build.** That is the limit on the current Vercel plan, and every merge makes a new build, even for docs. To undo an older change, revert it on `main`; merging the revert publishes the old code.
- **A site rollback pauses automatic releases.** Merges stop going live until a build is promoted. Once `main` is fixed, publish its newest build with `npx vercel promote <URL> --yes --scope s668pate-7365`.
- **Data is not rolled back.** Migrations 0008 and 0009 stay applied, and so do any room changes made in the meantime. `da2951f` runs on schema 9 storage. The older `28ab8e8`, `e6d9249` (`b54ddaa4-…`) and `86d9112` (`5a68859d-…`) were only checked on schema 8.
- **`/api/version` reports the rolled-back commit.** Only rolling back to `5a68859d-…` (`86d9112`) makes it return 404.
- **Each part rolls back alone.** A backend rollback doesn't need a Vercel change, or the other way round.

## README wording after verification

Once the post-release checks pass, replace the **Hosted status** paragraph with:

> **Hosted status.** The public demo runs release `<SHA>` on both the Vercel frontend and the Cloudflare Worker. `GET https://coshop.coshop-portfolio-2133.workers.dev/api/version` reports the Worker's build commit. Physical iPhone Safari and live Shopify paid-order attribution remain unverified.
