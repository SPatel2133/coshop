# Interview walkthrough

Runtime candidate `f3351ac4cb612aa8bdf2d6bdaf12400d533636a0`. Use [the verified replay case study](case-study.md) and [review tracker](work-tracker.md) alongside this walkthrough.

## What I can demonstrate

Two people browse different products in one room. Sharing records a variant-specific find. Adding changes a distinct bag. Reloading gets a server snapshot. Walk through [the browser scenario](../../tests/design.spec.js) and [recorded reproduction](../evidence/reproduction.md), including the source revision attached to that older result.

## Why separate share and add?

Sharing is a suggestion. Adding is a purchasing decision. Combining them would let discussion silently change quantities. The cost is another explicit action. Trace [HoldUps](../../server/hold-ups.js), [Bag](../../server/bag.js), and command dispatch in [Rooms](../../server/rooms.js).

## What happens if two people edit together?

The server checks the bag revision inside the room mutation. The accepted mutation changes the revision, so a conflicting request must reconcile with current state. Persistent request identifiers also distinguish a retry from a new action. Show the exact transaction and regression in [bag tests](../../tests/phase4-bag.test.mjs), then walk through the final adversarial report once available. Revision conflicts and replay handling solve different problems.

## What happens if I add something and reload before it is sent?

It goes out after the reload. Each edit is written to the browser's storage before it is sent, under its own key, with a request ID made at the time of the tap. It is deleted only when the room answers. On every new connection the client takes the snapshot first, then sends what is still saved, oldest first, with the original IDs.

The hard case is a lost acknowledgement. The client can't tell "never arrived" from "arrived, but the answer was lost", so it always resends and leaves deduplication to the server, where the event log has a unique ID per edit. That is at-least-once sending plus an idempotent write. Until the answer arrives the page shows "Saving…" without guessing the quantity, because the snapshot may already include the edit.

Be ready for the follow-ups:

- **Why one storage key per edit?** Two tabs share the storage. A single list would need read, change and write, and one tab could overwrite the other's edit.
- **Why no lock between tabs?** Both may send the same edit, and the server applies it once. The case that needs care is a refusal: if one tab is refused, the other must not get it accepted later. Before resending, a tab drops anything another tab has already settled.
- **What if one edit always fails?** A refusal is final: it is dropped and explained. An edit that never gets any answer is dropped after three connections, so it can't block checkout forever.
- **Why a cap of 40?** Each edit is resent up to five times per connection, and the server closes a connection that sends more than 240 messages in a minute.

The earlier behaviour, where an unsent add vanished on reload, is probe G3 in the [UX audit](ux-audit.md#delivery-and-reload-probes). Walk through [the store](../../client/saved-edits.js), [the queue](../../react/bag-model.js) and [the tests](../../tests/saved-edits-rooms.test.mjs), which run the real client against the Node and Cloudflare runtimes while dropping messages each way.

## Why a Durable Object?

A room has one authoritative coordination point, with SQLite state next to its WebSocket connections. The [Worker](../../worker.mjs) routes room traffic and the [Node server](../../server.mjs) offers a local execution path using shared domain code. Separate deployment runtimes need their own transport tests even when their domain logic is shared.

## Why recheck checkout prices?

Catalog prices can change after a shopper sees them. [Checkout](../../server/checkout.js) rechecks variants, validates the subtotal and checkout host, and returns a review error when necessary. Its lease prevents overlapping bag changes during checkout preparation. Trace [checkout fixtures](../../tests/phase5-checkout.test.mjs). These fixtures do not verify Shopify payment.

## What makes payment attribution difficult?

A browser redirect cannot prove payment. The [webhook parser](../../server/order-webhook.js) authenticates raw request bytes and the [Haul service](../../server/haul.js) connects a paid order to a prepared snapshot. Network ambiguity can leave a cart created externally without a saved response locally. Duplicate delivery and delivery order must be tested separately. The candidate keeps ambiguous attempts until room expiry, resumes a bound checkout for its lease holder, and emits safe outcome diagnostics. Independent fixture results are recorded in the work tracker. An unbound ambiguous cart still needs external investigation and cannot produce a recap.

## What are the known limitations?

A shopper still can't start an edit while disconnected. Saved edits belong to one browser and go out only when it has the room open, so closing the laptop for good means the edit never arrives. If storage is blocked or full, a reload loses an unsent edit, and the page warns about that when the connection drops. Shares, chat and ratings have no saved queue.

The production Worker still runs an earlier backend that also ignores repeated request IDs, except while a Shopify checkout holds the bag. There it answers "busy" even for an edit it already accepted, so the client would report a refusal for an edit that is in the bag. The fix is in this repository but not rolled out.

## What can I honestly claim about production?

Sample products and a simulated recap are available in the public demo. Existing integration fixtures are synthetic. Live checkout and paid attribution require an actual development-store test with explicit order approval. Describe the results attached to each tested SHA and environment. Local loopback convergence times do not measure internet latency or browser rendering.
