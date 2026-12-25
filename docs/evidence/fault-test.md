# Broken connections and a killed server: is every shopper told the truth?

This needs Go 1.23 or newer for the checker, on macOS or Linux. From the repository root, after `pnpm install --frozen-lockfile`:

```sh
node scripts/fault-test/run.mjs --seed 1 --seconds 25
```

It takes about 45 seconds. The script starts its own throwaway server on loopback and deletes its storage afterwards. A seed repeats the shoppers' choices but not the timing, so two runs differ.

## The promises it tries to break

1. An accepted edit counts exactly once, even if the server is killed right after.
2. A refused edit never counts.
3. Every edit gets an answer within 15 seconds of the network recovering.
4. Every bag a shopper is sent is one the room really had, and never older than one they could already rely on.
5. A page that says it is connected doesn't keep showing an old bag.

## How it works

Six rooms of five shoppers edit two items. Each shopper is the real client code in its own thread, with its own storage and one or two tabs. The server is the real Worker on Cloudflare's local runtime. In between is a network that fails the way TCP does: a connection is cut, loses its answers, stalls, goes silent for good, or delivers its data late, after the page has already reconnected. Every 3 to 8 seconds the server is killed with `kill -9` and started again on the same storage.

Every message is recorded with its time. Afterwards:

- [Porcupine](https://github.com/anishathalye/porcupine), an open-source linearizability checker, searches for an order of events that explains everything the room's shoppers were told. If there is none, someone was told something false.
- The server is killed once more, and each room's SQLite file is read directly and compared with what shoppers were told.
- Every copy of a bag update is compared with the others, and every screen with the room.

## Results

MacBook Air, Apple M5, macOS 26.5.1, Node 26.13.1, wrangler 4.164.0. Twelve runs of 25 seconds each, with the same seeds. "Before" is `f356bec`.

| | Before | After |
| --- | ---: | ---: |
| Runs that passed | 4 of 12 | 12 of 12 |
| Edits made | 7,986 | 6,962 |
| Connection failures | 1,390 | 1,455 |
| Times the server was killed | 32 | 34 |
| Edits sent again after the room had already counted them | 322 | 283 |
| … and counted twice | 0 | 0 |
| Edits refused, then counted anyway | 3 | 0 |
| Longest a connected page showed an old bag | 16.9 s | 5.4 s |
| Bags compared | 80,668 | 74,519 |

The heartbeat is 3 seconds here instead of the live 20, so a dead connection should show within 6. [Totals for every run](fault-test-result.json).

## What it found

**A refusal wasn't final.** The room remembered the edits it accepted but not the ones it refused. If a copy of a refused edit arrived late, on a connection the page had given up on, the room judged it again and could accept it after the shopper had been told no. Three of the twelve runs hit this. It is rare: three times in 7,986 edits, under far more failures than real use. I first noticed it while reading the code, and an earlier version of this test missed it because its shoppers kept adding items, so the old quantity never came back. The room now remembers a refusal and repeats it. In the runs after the fix, 5 late copies of refused edits arrived and none was accepted. That is too few to prove the fix, so [a direct test](../../tests/saved-edits-rooms.test.mjs) covers it on both runtimes. The cost is that a refusal nobody heard is repeated too, even if the edit would work by then, because the room can't tell the two cases apart.

**A page could trust a dead connection for almost two minutes.** After missing its heartbeats, the client closed the connection and waited to be told it had closed. On a silent connection Chrome takes 60 seconds to say so. The other five failed runs were pages stuck like this. The client no longer waits.

Looking into those two turned up two more, which this test can't reach:

- **Hidden tabs hung up on healthy connections.** Chrome may run a hidden tab's timers only once a minute, and the client took 50 quiet seconds as a dead connection. It now asks whether its last heartbeat was answered.
- **Friends on one Wi-Fi could be locked out.** The limit of 60 room requests per 10 minutes covers everyone behind one address, and a reconnect spends two. A page that hit it left the room for good. The limit is now 600, and a limited page stays in the room and reconnects when the server says it may.

Measured with the real app in Chrome against a local server, with the live heartbeat setting:

| | Before | After |
| --- | --- | --- |
| Connection goes silent: time until the page shows a friend's new item (4 runs) | 104 to 119 s | 17 to 30 s |
| Healthy connection, tab hidden for 15 minutes: times the page hung up on itself | 3 | 0 |
| Reconnect turned away by the limit | out of the room after 1 s, and stayed out | stayed in the room, back 45 s later when the limit reset |

## Can the test fail?

Five bugs were planted, one at a time: counting a repeated edit twice, losing a confirmed edit, confirming an edit with the bag from before it, sending friends a wrong bag, and a client that forgets an edit's ID. All five are caught. Two of them got past earlier versions of this test, which is why they are listed. [The checker's own tests](../../scripts/fault-test/checker/main_test.go) cover the smallest history that breaks each rule.

Six more runs on the new code were thrown out and repeated, because the machine was too busy for them to mean anything. In three, the server took about 30 seconds to restart and no more than 20 edits were made. In the other three, which ran side by side, all three servers stopped answering for 7 to 12 seconds at the same moment, even on a line the faults never touch. Two of those had failed. The script now calls both cases inconclusive, and none of the "before" runs has either sign.

## What this doesn't show

- **Porcupine only does the searching.** The rules it searches with are about 40 lines in [`apply`](../../scripts/fault-test/checker/main.go), written by the same author as everything else. Read them before trusting the verdict.
- **Not a power cut.** `kill -9` loses nothing the operating system has already been given. In production, keeping confirmed writes is Cloudflare's job.
- **Not the live site, and not real phones.** One laptop, loopback, Cloudflare's local runtime.
- **Not how often this happens to shoppers.** Connections here fail every few seconds. The counts say how hard the code was pushed.
- **No checkouts.** Sample rooms can't check out, so the case where a bag is locked is covered by [a direct test](../../tests/phase5-attribution.test.mjs) instead.
