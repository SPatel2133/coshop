# CoShop

CoShop lets friends shop the same catalog while staying on their own product pages. When you share a find, everyone sees the exact size or color you picked in **Our finds**. The **Shared bag** holds the items the group decides to buy.

**[Try the public demo](https://trycoshop.vercel.app/)** · Sample catalog · No sign-in or installation.

[![Two shoppers in one CoShop room: Sam shares the exact Black headphones and Maya opens them](docs/media/coshop-demo-preview.webp)](docs/media/coshop-demo.mp4)

**[Watch the 45-second demo video](docs/media/coshop-demo.mp4)** (MP4, with sound).

## Try it in two windows

| Do this | Look for this |
| --- | --- |
| Create a **Sample catalog** room in one window. Copy its invite and open it in a private window or on a second device. | Both shoppers appear in the room and browse independently. |
| In the first window, open **Quick add** on **Over-Ear Headphones**, select **Black**, and click **Share find**. | In the second window, click **View find** on the alert, or use **Our finds** in the sticky toolbar. The Black variant opens. Sharing leaves both bags empty. |
| Click **Add to bag** in either window. | The explicit add syncs the confirmed quantity: both bags show **1**. Refresh the second window and the find and bag are still there. |

![CoShop product gallery and the shared Black headphone find with an empty bag](docs/images/coshop-demo.jpg)

## How the room stays in sync

- **React and Vercel** serve the storefront, catalog, Quick add, and product galleries. Each shopper controls their own view.
- **Cloudflare Workers** handle room HTTP requests and direct WebSockets. The invite points to the frontend. Member sessions authenticate in the first WebSocket frame.
- **SQLite-backed Durable Objects** coordinate room state, ordered events, chat and per-variant comments, and reconnect snapshots. Sharing records a find for the exact variant. Adding changes a distinct bag projection. Ordered server acknowledgements and request IDs keep explicit mutations consistent across clients and retries.

## What the demo includes

- **Public sample completion.** The hosted demo uses sample products and reference prices. **Demo completion · simulated** shows a Haul recap with no payment and no Shopify order.
- **Synthetic Shopify fixture coverage.** The optional Shopify path uses the Storefront API for catalog data, price and availability checks, and cart creation. [Fixture tests](tests/phase5-attribution.test.mjs) run catalog loading, `cartCreate`, the hosted checkout handoff and HMAC-signed `orders/paid` webhooks against a fake Storefront with webhooks signed by the tests.
- **Live paid-order attribution is verified on a development store only.** Two supervised test-gateway orders on a Shopify development store were recorded in payment order and a signed replay was ignored as a duplicate ([procedure and finding](docs/shopify-live-verification.md)). No production store or real payment has been tested.

## Run locally

Use Node 24 and pnpm 11.25.0.

```sh
pnpm install --frozen-lockfile
pnpm start
```

Open [localhost:4193](http://localhost:4193). Node creates a local signing secret and room database when needed. For a Cloudflare simulation, copy `.dev.vars.example` to `.dev.vars`, set a local-only signing secret, build, and run `pnpm dev:cloudflare` at [localhost:4194](http://localhost:4194).

```sh
pnpm build                                      # Vite production build and Worker dry run
pnpm test                                       # Node and local Cloudflare transport and domain tests
pnpm exec playwright install chromium
pnpm exec playwright test tests/design.spec.js --workers=1
node scripts/load-test.mjs                      # 200 rooms on a throwaway local server, about 35 seconds
node scripts/fault-test/run.mjs                 # broken connections and a killed server; needs Go 1.23, about 45 seconds
```

The browser suite defaults to port 4204. Start a preview server with a fresh `DATA_DIR`, `PORT=4204`, `CREATE_LIMIT_PER_HOUR=100`, and `JOIN_LIMIT_PER_10_MIN=150` using `pnpm start:preview`. Set `COSHOP_TEST_URL` to point the browser suite at a different isolated server. Vercel's assets-only command is `node scripts/build.mjs --assets-only`, with output in `dist/client`.

See the [deployment runbook](docs/portfolio-preview.md) for preview isolation and origin settings, and the [backend rollout runbook](docs/launch/backend-rollout.md) for production Worker releases and rollback. Keep Shopify credentials, webhook secrets, and invite-signing secrets in server runtime configuration.

## Engineering evidence

- [Reproduce the three-shopper check and open the Playwright report](docs/evidence/reproduction.md).
- [Measure local share convergence and inspect the raw trials](docs/evidence/benchmark.md).
- [Break connections, kill the server, and check that no shopper was told something false](docs/evidence/fault-test.md).
- [Load-test 200 rooms with 1,000 shoppers, and see what one fix changed](docs/evidence/load-test.md).
- [Trace a rate-limit response from symptom to recovery](docs/evidence/diagnosis.md).

Sharing records an exact variant in the room. An explicit add changes the bag. The [room command handling](server/rooms.js), [sharing implementation](server/hold-ups.js), and [browser regressions](tests/design.spec.js) show how the two actions stay separate.

## Reconnection and release checks

A bag edit (add, lower or remove) is saved in the browser before it is sent and stays saved until the room answers. After a dropped connection or a reload, the client takes the authoritative room snapshot, then resends whatever is still saved, oldest first, with the same request ID. The room remembers its answer to every ID and gives the same one again, so an edit whose acknowledgement was lost is not counted twice, and one it refused is not accepted later. If the room refuses a saved edit, CoShop drops it and says which one and why. An expired room or a lost seat clears them. See [the saved-edit store](client/saved-edits.js), [the queue](react/bag-model.js) and [the tests against both runtimes](tests/saved-edits-rooms.test.mjs). [A fault test](docs/evidence/fault-test.md) breaks connections and kills the server while shoppers edit, then has an outside checker judge what they were told.

Limits of saved edits:

- A shopper can't start an edit while disconnected. Only edits already made are saved and resent.
- They belong to one browser, room and member, up to 40 at a time and for one day. They are sent only when that browser has the room open. If their tab was closed, another open tab sends them when the shopper switches to it, or when it next connects.
- If the browser can't save, because storage is blocked or full, the edit is still sent and is resent after a reconnect, but a reload loses it. CoShop asks the shopper to keep the page open.
- An edit that three open connections in a row never answer is dropped with a message.
- Two tabs can both send the same saved edit. Both get the same answer, and it counts at most once.
- Shares, chat messages and ratings are not saved this way. They are retried for 15 seconds while the page stays open.

An earlier release PR, [#4](https://github.com/SPatel2133/coshop/pull/4), landed as `690bafb`. [GitHub Actions run 44613023260](https://github.com/SPatel2133/coshop/actions/runs/44613023260) passed the test and browser jobs on that commit. The PR description keeps the earlier evidence for reviewed candidate `bab8a1d` and its own run. See also the [architecture notes](docs/launch/architecture.md) and the [supervised Shopify test procedure](docs/shopify-live-verification.md).

**Hosted status.** The public demo runs release `03ad2d1` ([#14](https://github.com/SPatel2133/coshop/pull/14)) on both the Vercel frontend and the Cloudflare Worker, since 2026-12-25. [`/api/version`](https://coshop.coshop-portfolio-2133.workers.dev/api/version) on the Worker reports its build commit. Checks in Chrome with throwaway sample rooms passed: two shoppers, at 390 px and 1440 px, kept the same bag and stayed connected while the Worker was replaced, an edit made on a cut-off connection survived a reload and counted once, a late copy of a refused edit stayed refused, and an invite made before the release still worked. iPhone Safari, Firefox and a production Shopify order are untested. Persisted Worker logs stay off until approved separately. See the [rollout runbook](docs/launch/backend-rollout.md).
