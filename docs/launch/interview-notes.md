# Interview walkthrough

Runtime candidate `f3351ac4cb612aa8bdf2d6bdaf12400d533636a0`. Use [the verified replay case study](case-study.md) and [review tracker](work-tracker.md) alongside this walkthrough. The answers about saved edits and the load test describe later work, live since 2026-12-22 as release `da2951f`. The four fixes that came out of the fault test have been live since 2026-12-25, as release `03ad2d1`.

## What I can demonstrate

Two people browse different products in one room. Sharing records a variant-specific find. Adding changes a distinct bag. Reloading gets a server snapshot. Walk through [the browser scenario](../../tests/design.spec.js) and [recorded reproduction](../evidence/reproduction.md), including the source revision attached to that older result.

## Why separate share and add?

Sharing is a suggestion. Adding is a purchasing decision. Combining them would let discussion silently change quantities. The cost is another explicit action. Trace [HoldUps](../../server/hold-ups.js), [Bag](../../server/bag.js), and command dispatch in [Rooms](../../server/rooms.js).

## What happens if two people edit together?

Adds are independent. If two people add the same item at the same moment, both count, and the line keeps its first picker. Removing is stricter: the request carries the quantity the shopper saw, and the server refuses it with `BAG_CHANGED` if that has changed. Only the first picker can lower or remove a line. The room handles one message at a time inside a SQLite transaction, so two edits can't both start from the same old quantity.

The bag's revision is the event-log position of its last edit. Clients use it to tell which of two bags is newer. Checkout and the demo recap refuse an old revision, so nobody checks out a bag they haven't seen. Bag edits themselves don't send one.

Request IDs solve a separate problem: telling a retry from a new edit. Show the transaction in [the bag](../../server/bag.js) and [its tests](../../tests/phase4-bag.test.mjs).

## What happens if I add something and reload before it is sent?

It goes out after the reload. Each edit is written to the browser's storage before it is sent, under its own key, with a request ID made at the time of the tap. It is deleted only when the room answers. On every new connection the client takes the snapshot first, then sends what is still saved, oldest first, with the original IDs.

The hard case is a lost acknowledgement. The client can't tell "never arrived" from "arrived, but the answer was lost", so it always resends and leaves deduplication to the server, where the event log has a unique ID per edit. That is at-least-once sending plus an idempotent write. Until the answer arrives the page shows "Saving…" without guessing the quantity, because the snapshot may already include the edit.

Be ready for the follow-ups:

- **Why one storage key per edit?** Two tabs share the storage. A single list would need read, change and write, and one tab could overwrite the other's edit.
- **Why no lock between tabs?** Both may send the same edit, and the room gives both the same answer. That holds for a refusal too: if one tab is refused, the other can't get it accepted later.
- **What if one edit always fails?** A refusal is final: it is dropped and explained, and the room repeats it to any late copy. An edit that never gets any answer is dropped after three connections, so it can't block checkout forever.
- **Why a cap of 40?** Each edit is resent up to five times per connection, and the server closes a connection that sends more than 240 messages in a minute.

The earlier behaviour, where an unsent add vanished on reload, is probe G3 in the [UX audit](ux-audit.md#delivery-and-reload-probes). Walk through [the store](../../client/saved-edits.js), [the queue](../../react/bag-model.js) and [the tests](../../tests/saved-edits-rooms.test.mjs), which run the real client against the Node and Cloudflare runtimes while dropping messages each way.

## How do you know it never counts an edit twice?

I tried to break it. [The fault test](../evidence/fault-test.md) runs the real client against the real Worker while it cuts, stalls and silences connections, delivers old data late, and kills the server with `kill -9`. Then Porcupine, an open-source linearizability checker, looks for an order of events that explains what every shopper was told. Over twelve runs that was 6,962 edits, 1,455 connection failures and 34 server kills. 283 edits were sent again after the room had already counted them, and none counted twice.

On the code that was live at the time, 8 of 12 runs failed. Be ready to tell it as it happened:

- **What was wrong?** The room remembered edits it accepted but not ones it refused. A late copy of a refused edit was judged again, and could be accepted after the shopper had been told no. If they had already added the item again by hand, it counted twice.
- **How did you find it?** By reading the code against the sentence "a refusal is final", not by testing. The first version of the test ran 9,667 edits without hitting it. The test found it by itself only after shoppers stopped at three of an item, so that quantities came back to where they had been.
- **How rare is it?** Three times in 7,986 edits, under far more failures than real use. Don't oversell it. The double count also needs a checkout lock, which the public demo never takes.
- **Why repeat the refusal instead of judging the edit again?** The shopper may have acted on it, and the room can't tell whether anyone heard it. The cost is that a refusal nobody heard is repeated too, even if the edit would work by then.
- **What did the test find that you weren't looking for?** Pages that trusted a dead connection. The client noticed the missed heartbeats, closed the connection, and waited to be told it had closed. Chrome takes 60 seconds to say that on a silent connection. In Chrome, with the live heartbeat setting and a local server, a friend's new item took 104 to 119 seconds to show up, and now takes 17 to 30.
- **How do you know the test can fail?** Five planted bugs, all caught. Two of them got past earlier versions of the test.
- **What does Porcupine not prove?** It only searches. The rules it checks are mine, about 40 lines. And `kill -9` is not a power cut.

This is the other half of [the replay case study](case-study.md). There, an accepted edit was refused when it was sent again. Here, a refused edit was accepted.

## How many shoppers can it handle?

The measurements are from a laptop and don't say what production holds. On a MacBook Air (Apple M5), against the local Cloudflare runtime, 500 shoppers in 100 rooms each made one bag edit per second for 20 seconds. The last friend in the room had the new bag after a median of 1.9 ms, with p99 at 45.4 ms. With 200 rooms and 1,000 shoppers the median was 8.1 ms and p99 was 299 ms, because the one local thread is nearly full there. Across 12 runs and 180,000 edits, every room ended with identical bags and there were no errors. [Method, commands and raw results](../evidence/load-test.md).

Say the limits before being asked:

- Shoppers and server shared one machine, so there is no network distance in these times.
- Locally all rooms share one thread. In production each room is its own object, so this is not a capacity figure for the live site.
- Other programs were running. Each figure is the median of three runs, and the document shows the spread.

## What did the load test find, and what changed?

After every bag edit, the server rebuilt the whole room to check whether anyone's presence had changed. A CPU profile put that at 27% of the thread's time, and the answer was almost always "no". Now a broadcast records who is away and the earliest moment the room can change by itself, and an edit rebuilds the room only if one of those matters. Server CPU per edit fell from 1.48 to 1.10 ms at 100 rooms (26%) and from 1.01 to 0.80 ms at 200 (20%). At 200 rooms the median sync time went from 85.3 to 8.1 ms and p99 from 2,214 to 299 ms.

Be ready for the follow-ups:

- **Would a shopper notice?** No. The big change is what happens when 200 rooms share one nearly full thread, as they do on a laptop. One full room on its own went from a median of 5.5 ms to 4.3 ms, which disappears next to any internet connection. The honest claim is 20% to 26% less server CPU per edit.
- **Why did 20% less CPU cut the delay so much more?** The thread was nearly full, so edits were waiting in line. Close to full, a little less work per edit removes a lot of waiting. At 100 rooms, with less of a line, the median still improved but the slow tail was too noisy to claim.
- **Why not check only whether the sender was away?** The first version of the fix did, and it was wrong. Suppose Sam goes idle and Maya's edit lands within the next 100 ms. That edit reschedules the room's alarm past the moment that would have reported Sam as away. The old rebuild hid this. Tracking the next moment something is due keeps it correct.
- **How do we know shoppers see no difference?** [A test](../../tests/phase2-presence.test.mjs) runs the old and new behaviour side by side over 7,200 random steps and requires identical messages. It fails on the version that checks only the sender.
- **Why compare CPU per edit and not only delay?** Near a full thread, delay depends on luck and on what else the machine is doing. CPU per edit stayed within 10% of its median in every run.
- **What was tried and dropped?** Rewriting the room's alarm after every edit looked like a disk cost. Moving it only when needed changed nothing measurable, so that idea was dropped.
- **What is next?** Every edit still sends the whole bag to every shopper, so the cost grows with the bag. Sending only the changed line would fix that, at the price of a new message format.

## Why a Durable Object?

A room has one authoritative coordination point, with SQLite state next to its WebSocket connections. The [Worker](../../worker.mjs) routes room traffic and the [Node server](../../server.mjs) offers a local execution path using shared domain code. Separate deployment runtimes need their own transport tests even when their domain logic is shared.

## Why recheck checkout prices?

Catalog prices can change after a shopper sees them. [Checkout](../../server/checkout.js) rechecks variants, validates the subtotal and checkout host, and returns a review error when necessary. Its lease prevents overlapping bag changes during checkout preparation. Trace [checkout fixtures](../../tests/phase5-checkout.test.mjs). These fixtures do not verify Shopify payment.

## What makes payment attribution difficult?

A browser redirect cannot prove payment. The [webhook parser](../../server/order-webhook.js) authenticates raw request bytes and the [Haul service](../../server/haul.js) connects a paid order to a prepared snapshot. Network ambiguity can leave a cart created externally without a saved response locally. Duplicate delivery and delivery order must be tested separately. The candidate keeps ambiguous attempts until room expiry, resumes a bound checkout for its lease holder, and emits safe outcome diagnostics. Independent fixture results are recorded in the work tracker. An unbound ambiguous cart still needs external investigation and cannot produce a recap.

## What are the known limitations?

A shopper still can't start an edit while disconnected. Saved edits belong to one browser and go out only when it has the room open, so closing the laptop for good means the edit never arrives. If storage is blocked or full, a reload loses an unsent edit, and the page warns about that when the connection drops. Shares, chat and ratings have no saved queue.

An edit resent while someone is checking out is refused, unless the server had already accepted it. The shopper is told, and has to make the edit again after the checkout ends.

## What can I honestly claim about production?

Sample products and a simulated recap are available in the public demo. Existing integration fixtures are synthetic. Live checkout and paid attribution require an actual development-store test with explicit order approval. Describe the results attached to each tested SHA and environment. Local loopback times, the load test included, do not measure internet latency, browser rendering or Cloudflare's capacity. Saved bag edits, the cheaper presence check and the fault test's four fixes are live as release `03ad2d1`. In Chrome, with throwaway sample rooms on the live site, an edit made on a cut-off connection survived a reload and counted once, and two shoppers stayed connected while the backend was replaced. Just before that, the old backend counted a late copy of a refused edit; the new one refused it. The other three fixes, for dead connections, hidden tabs and the request limit, were only measured against a local server. The live site has not been load tested or fault tested.
