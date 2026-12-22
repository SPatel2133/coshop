# Many rooms at once: shared-bag load test

Install with `pnpm install --frozen-lockfile`, then run from the repository root:

```sh
node scripts/load-test.mjs --rooms 200 --shoppers 5 --seconds 20 --every 1000
```

It takes about 35 seconds. The script starts its own throwaway server on loopback and deletes its storage afterwards. It takes no address, so it can't be pointed at the live site. By default the server is the local Cloudflare runtime (`wrangler dev`), with one SQLite-backed Durable Object per room. `--runtime node` uses the local Node server instead.

## What it does

Each room has five shoppers with their own membership and WebSocket. Every shopper makes one bag edit per second: mostly adds, about one in ten a remove, and some lowered quantities. Edits go out on a fixed schedule whether or not earlier ones were answered, so a slow server can't hide its delay by slowing the shoppers down.

**Sync time** runs from just before an edit is sent until the *last* other shopper in the room has received the new bag. Percentiles are nearest-rank over every accepted edit.

At the end, three independent answers must agree for each room: the bag each shopper holds, the bag the server saved, and a replay of the accepted edits in event-log order. A missed delivery, an edit counted twice, an edit left unanswered or a closed socket fails the run. I checked this by running it against copies of the server that dropped messages, applied adds twice or sent a wrong bag. Each one failed.

## Results

Apple M5 (10 cores, 16 GB), macOS 26.5.1, Node 26.13.1, wrangler 4.164.0, commit `5c824c7`. One run each.

| Rooms | Shoppers | Edits per second | Edits sent | p50 | p95 | p99 | Rooms with the same bag | Errors |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 100 | 500 | 500 | 10,000 | 2.9 ms | 14.2 ms | 19.8 ms | 100 of 100 | 0 |
| 200 | 1,000 | 1,000 | 20,000 | 64.9 ms | 852.9 ms | 1,123.0 ms | 200 of 200 | 0 |

In the 200-room run the server refused 11 edits with `BAG_CHANGED`: the shopper tried to remove an item just as someone else changed its quantity. That is the intended answer, so it isn't counted as an error. [Raw results](load-test-result.json).

## What these numbers don't show

- **Not internet latency.** Client and server share one machine, so there is no network distance, TLS or browser rendering.
- **Not Cloudflare's capacity.** Locally, every room shares one process and one CPU core. In production each room is its own Durable Object and rooms can run on different machines. The local limit is therefore about the cost of an edit, not how many rooms the product can hold.
- **Sensitive to a busy disk.** The local runtime flushes to disk on the thread that serves the rooms. Two early 100-room runs, made while other programs were using the disk, had a p50 of several seconds. Later runs on the same code were back to about 3 ms. Check that the machine is idle and repeat the run before trusting a number.
