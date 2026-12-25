# Many rooms at once: shared-bag load test

Install with `pnpm install --frozen-lockfile`, then run from the repository root:

```sh
node scripts/load-test.mjs --rooms 200 --shoppers 5 --seconds 20 --every 1000
```

It takes about 35 seconds. The script starts its own throwaway server on loopback and deletes its storage afterwards. It takes no address, so it can't be pointed at the live site. By default the server is the local Cloudflare runtime (`wrangler dev`), with one SQLite-backed Durable Object per room. `--runtime node` uses the local Node server instead.

## What it does

Each room has five shoppers with their own membership and WebSocket. Every shopper makes one bag edit per second: mostly adds, about one in ten a remove, and some lowered quantities. Edits go out on a fixed schedule whether or not earlier ones were answered, so a slow server can't hide its delay by slowing the shoppers down.

- **Sync time** runs from just before an edit is sent until the *last* other shopper in the room has received the new bag. Percentiles are nearest-rank over every accepted edit.
- **Server CPU per edit** is the CPU time used by the busiest server process, which is the one running the rooms, divided by accepted edits. Sync times swing when other programs are busy. This number moves far less: every run stayed within 10% of the median for its version and size.

At the end, three independent answers must agree for each room: the bag each shopper holds, the bag the server saved, and a replay of the accepted edits in event-log order. A missed delivery, an edit counted twice, an edit left unanswered or a closed socket fails the run. To check the checker, it was run against copies of the server that dropped messages, applied adds twice or sent a wrong bag. Each one failed.

## Results

MacBook Air, Apple M5 (10 cores, 16 GB), macOS 26.5.1, Node 26.13.1, wrangler 4.164.0, commit `04dc713`. The two versions took turns, three runs each per size. Each cell is the median run in milliseconds, with the lowest and highest run in brackets.

| Rooms | Shoppers | Edits per second | Version | p50 | p95 | p99 | Server CPU per edit |
| ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: |
| 100 | 500 | 500 | Before | 5.8 (3.5–6.7) | 46.1 (39.4–53.5) | 90.3 (81.2–107) | 1.48 (1.39–1.56) |
| 100 | 500 | 500 | After | 1.9 (1.8–2.1) | 20.4 (9.7–132) | 45.4 (16.1–211) | 1.10 (1.00–1.11) |
| 200 | 1,000 | 1,000 | Before | 85.3 (70.4–733) | 1,394 (819–2,830) | 2,214 (1,078–3,547) | 1.01 (0.96–1.06) |
| 200 | 1,000 | 1,000 | After | 8.1 (7.6–17.4) | 223 (69.3–779) | 299 (176–984) | 0.80 (0.79–0.87) |

In all 12 runs, every room ended with the same bag and there were no errors, across 180,000 edits. The server refused 253 of them (207 `BAG_CHANGED`, 43 `INVALID_BAG`, 3 `BAG_PICKER_ONLY`): the shopper lowered or removed an item whose quantity had changed since their last update. Those are the intended answers, so they are not counted as errors.

"Before" is the same commit with the old server files. To repeat it, run `git checkout 27d302e -- server worker.mjs server.mjs`, then the command above, then `git checkout HEAD -- server worker.mjs server.mjs`. [Raw results](load-test-result.json). They name the commit as `7409a57`, its ID before the author details were corrected. The files are the same.

## What was slow, and the fix

At 200 rooms the thread that runs the rooms was about 90% busy, so edits waited in line. A CPU profile taken during a run showed 27% of its time going to one thing. After every edit, the server rebuilt the whole room (people, views, finds, bag, checkout) to see whether anyone's presence had changed. Almost always nothing had, and the result was thrown away.

Now each broadcast notes who is away and the earliest moment the room can change by itself. An edit, share, message or activity ping rebuilds the room only if its sender was away or that moment has passed. See [the check](../../server/realtime.js) and [its test](../../tests/phase2-presence.test.mjs), which runs the old and new behaviour side by side over 7,200 random steps and requires identical presence messages.

The server now spends 26% less CPU per edit at 100 rooms and 20% less at 200. At 200 rooms, even the slowest run after the fix beat the fastest run before it on p50, p95 and p99. The delay fell far more than the CPU did because the thread had been nearly full: a little less work per edit removes a lot of waiting in line. At 100 rooms the gain in p50 and CPU is clear, but one slow run after the fix makes the p95 and p99 ranges overlap, so those two prove nothing at that size.

**What one shopper gains is about a millisecond.** The big drop at 200 rooms comes from many rooms sharing one nearly full thread. In production each room is its own object, so one room on its own is the fairer picture. With a single full room (ten shoppers, 20 edits per second, four 12-second runs each, `--rooms 1 --shoppers 10 --seconds 12 --every 500`), the median went from 5.5 ms (5.0–5.8) to 4.3 ms (4.2–4.5). Next to any internet connection that disappears. What the fix buys is server CPU.

Two other ideas were measured and dropped:

- Moving each room's alarm only when needed made no measurable difference.
- Building the outgoing message once per edit, instead of once per shopper, saved 4% to 7% of CPU per edit. That was too little for the extra code.

**What limits it now** is fuller bags. Every edit reads the whole bag and sends all of it to every shopper. In a profiled 200-room run with the fix, the median sync time rose from 3 ms in the first second to 12 ms in the fourteenth as bags filled, and the thread ran out of time a few seconds later. Sending only the changed line would be the next step. It needs a new message format and matching client changes.

## What these numbers don't show

- **Not internet latency.** Client and server share one machine, so there is no network distance, TLS or browser rendering.
- **Not Cloudflare's capacity.** Locally, every room shares one thread. In production each room is its own Durable Object and rooms can run on different machines. The local limit is about the cost of an edit, not how many rooms the product can hold.
- **Not the live site.** The fix has been live since 2026-12-22 as release `da2951f`, but every number here comes from the local runtime. The live site has not been load tested.
- **200 rooms is the edge.** The thread is still nearly full there, so small disturbances move the delays a lot. Compare the ranges, not only the medians.
- **Sensitive to the rest of the machine.** Two early 100-room runs, not included above, had a p50 of several seconds while the server's thread was only about 40% busy, so it was waiting rather than working. Minutes later the same code was back to about 3 ms. The local runtime writes to disk on that thread, so other programs using the disk are the likely cause, but that was not confirmed. Repeat a run before trusting it.
