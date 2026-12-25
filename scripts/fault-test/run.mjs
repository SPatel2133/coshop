// Breaks connections and kills the server while shoppers edit shared bags, then
// asks an outside checker whether anyone was told something that wasn't true.
//
//   node scripts/fault-test/run.mjs --seed 1 --seconds 25
//
// It runs the real client against the real Worker on Cloudflare's local runtime,
// on loopback only. A seed repeats the shoppers' choices but not the timing, so
// two runs differ. It needs macOS or Linux, and Go 1.23 or newer for the checker.
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { Worker } from "node:worker_threads";
import { WebSocket } from "ws";
import { provenance, temporary, withWorker } from "../evidence-runtime.mjs";
import { unreliable } from "./network.mjs";
import { choices, delay, lines, now } from "./shared.mjs";

const { values } = parseArgs({
  options: {
    seed: { type: "string", default: "1" },
    seconds: { type: "string", default: "25" },
    rooms: { type: "string", default: "6" },
    shoppers: { type: "string", default: "5" },
    out: { type: "string" },
  },
});
const seed = Number(values.seed);
const random = choices(seed * 7919);
const out = values.out ? resolve(values.out) : await temporary("fault");
mkdirSync(out, { recursive: true });
// Few enough items that shoppers keep getting in each other's way.
const variants = ["audio-0", "bag-1"];
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// Sees the room over a line the faults never touch. Repeating an edit the room
// already has must change nothing and return the bag, so each repeat is a look at
// the bag with a known start and end.
class Watcher {
  log = [];
  id = crypto.randomUUID();
  constructor(base, member) {
    Object.assign(this, { base, member });
    this.done = this.watch();
  }
  async watch() {
    while (!this.stopped) {
      const ws = new WebSocket(`${this.base.replace("http", "ws")}/api/rooms/${this.member.invite}/socket`, { origin: this.base });
      const closed = new Promise((resolve) => ws.on("close", resolve).on("error", resolve));
      let hear = () => {};
      ws.on("open", () => ws.send(JSON.stringify({ type: "auth", token: this.member.token })));
      ws.on("message", (raw) => {
        const message = JSON.parse(raw);
        if (message.type === "bag_changed") this.log.push({ at: now(), kind: "seen", id: message.requestId, bag: lines(message.bag) });
        hear(message);
      });
      const next = (type) =>
        Promise.race([new Promise((resolve) => (hear = (message) => message.type === type && resolve(message))), closed.then(() => null)]);
      let answer = await next("state");
      while (answer && !this.stopped) {
        const call = now();
        this.made ??= call;
        const heard = next("command_ack");
        if (ws.readyState === 1) ws.send(JSON.stringify({ type: "bag_change", requestId: this.id, action: "add", variantId: "watch-1" }));
        answer = await heard;
        if (answer) this.log.push({ at: now(), kind: "looked", call, bag: lines(answer.bag) });
        await delay(300);
      }
      ws.terminate();
      await closed;
      await delay(100);
    }
  }
}

// Turns what everyone in a room saw into operations with a start and an end, and
// notes anything that is wrong without needing an order to show it.
function history({ name, shoppers, watcher, disk }) {
  const everything = [...shoppers.flatMap(({ log }) => log), ...watcher.log].sort((a, b) => a.at - b.at);
  const end = everything.at(-1).at + 1;
  const problems = [];
  const answers = new Map();
  const reads = new Map();
  const news = new Map();
  for (const { kind, id, ok, code, bag, at } of everything) {
    // The first definite answer anyone got is what an edit's outcome is held to.
    if (kind === "seen") {
      if (!news.has(id)) news.set(id, { bag, at });
      else if (!same(news.get(id).bag, bag)) problems.push(`${name}: shoppers were sent different bags for edit ${id}`);
      if (!answers.has(id)) answers.set(id, { outcome: "accepted", bag, return: at });
      else if (answers.get(id).outcome === "accepted") answers.get(id).bag ??= bag;
    } else if (kind === "answered") {
      if (ok) reads.set(id, (reads.get(id) ?? 0) + 1);
      if (!answers.has(id)) answers.set(id, { outcome: ok ? "accepted" : "refused", code, return: at });
    }
  }
  const operations = [];
  const read = (client, bag, call, at, after) => operations.push({ client, action: "read", outcome: "accepted", bag, after, call, return: at });
  const known = new Set(everything.filter(({ kind }) => ["seen", "answered", "looked"].includes(kind)).map(({ bag }) => JSON.stringify(bag)));
  const looks = watcher.log.filter(({ kind }) => kind === "looked");
  operations.push({ client: 0, user: watcher.member.me, action: "add", variant: "watch-1", outcome: "accepted", call: watcher.made, return: looks[0].at });
  for (const { call, at, bag } of looks) read(0, bag, call, at);
  shoppers.forEach(({ log, member, shown }, index) => {
    const client = index + 1;
    const began = new Map();
    for (const { at, kind, on, id, ok, bag, action, variantId, expected } of log) {
      if (kind === "connected") began.set(on, at);
      if (kind === "sent" && !began.has(on + id)) began.set(on + id, at);
      // The first update on a connection is what a returning shopper relies on. A
      // later one could have been sent at any time since, which tells the checker
      // little, so it only has to be a bag the room is known to have had.
      if (kind === "state" && (!began.has(on + "state") || !known.has(JSON.stringify(bag)))) {
        read(client, bag, began.get(on), at);
        began.set(on + "state", at);
      }
      // The bag that comes with an answer is the bag at that moment, which for a
      // repeated edit is later than the edit itself.
      if (kind === "answered" && ok) read(client, bag, began.get(on + id), at, id);
      if (kind === "made")
        operations.push({ client, user: member.me, id, action, variant: variantId, expected, answers: reads.get(id), call: at, ...(answers.get(id) ?? { outcome: "unknown", return: end }) });
    }
    for (const bag of shown) if (!same(bag, looks.at(-1).bag)) problems.push(`${name}: shopper ${client} ended with a different bag on screen`);
  });
  if (!same(disk.bag, looks.at(-1).bag)) problems.push(`${name}: the bag on disk is not the bag that was last shown`);
  for (const [id, { outcome }] of answers)
    if (disk.edits.has(id) !== (outcome === "accepted")) problems.push(`${name}: edit ${id} was ${outcome}, but the room's file says otherwise`);
  return { everything, operations, problems, answers, news };
}

// What the server left on disk when it was killed for the last time, read without
// any of its code.
function onDisk(folder) {
  const rooms = new Map();
  for (const file of readdirSync(folder).filter((name) => /^[0-9a-f]+\.sqlite$/.test(name))) {
    const db = new DatabaseSync(join(folder, file));
    const id = db.prepare("SELECT id FROM room_records").get()?.id;
    const bag = db.prepare("SELECT variant_id AS variant, quantity, picked_by AS picker FROM bag_lines ORDER BY variant_id").all();
    const edits = db.prepare("SELECT id FROM events WHERE type IN ('add_to_bag','remove_from_bag')").all();
    rooms.set(id, { bag, edits: new Set(edits.map((row) => row.id)) });
    db.close();
  }
  return rooms;
}

// The longest that a page claiming to be connected showed a bag the room had
// already moved on from, in seconds.
function oldestShown({ shoppers, watcher }) {
  const room = watcher.log.map(({ at, bag }) => ({ at, bag: JSON.stringify(bag) }));
  let worst = 0;
  for (const { at, kind, bag } of shoppers.flatMap(({ log }) => log)) {
    if (kind !== "showing") continue;
    const shown = JSON.stringify(bag);
    const known = room.findLastIndex((entry) => entry.at <= at && entry.bag === shown);
    const replaced = room.slice(known + 1).find((entry) => entry.bag !== shown);
    if (known >= 0 && replaced?.at < at) worst = Math.max(worst, at - replaced.at);
  }
  return worst / 1e6;
}

const report = await withWorker(
  async (base, _pid, { crash, start, storage }) => {
    const network = await unreliable(Number(new URL(base).port), random);
    const post = async (path, body) => {
      const response = await fetch(base + path, { method: "POST", body: JSON.stringify(body) });
      if (!response.ok) throw new Error(`Opening a room answered ${response.status}`);
      return response.json();
    };
    const rooms = await Promise.all(
      Array.from({ length: Number(values.rooms) }, async (_, index) => {
        const host = await post("/api/rooms", { name: "Watcher", avatar: "sage" });
        const watcher = new Watcher(base, host);
        const shoppers = [];
        while (shoppers.length < Number(values.shoppers)) {
          const seat = shoppers.length + 1;
          const { token, me } = await post(`/api/rooms/${host.invite}/join`, { name: "Shopper " + seat, avatar: "sky" });
          const member = { invite: host.invite, token, me };
          const thread = new Worker(new URL("./shopper.mjs", import.meta.url), {
            workerData: { base: network.base, member, seat, variants, seed: seed * 1e6 + index * 100 + seat },
          });
          const failed = new Promise((_, reject) => thread.on("error", reject));
          failed.catch(() => {});
          const ask = (question) => {
            thread.postMessage(question);
            return Promise.race([new Promise((resolve) => thread.once("message", resolve)), failed]);
          };
          shoppers.push({ member, ask });
        }
        return { name: "room-" + (index + 1), id: host.invite.split(".")[0], watcher, shoppers };
      }),
    );

    let kills = 0;
    const until = Date.now() + Number(values.seconds) * 1000;
    while (true) {
      await delay(Math.min(3000 + random() * 5000, until - Date.now()));
      if (Date.now() >= until) break;
      await crash();
      kills++;
      await start();
    }
    await network.heal();
    const healed = now();
    const everyone = rooms.flatMap(({ shoppers }) => shoppers);
    const all = (question) => Promise.all(everyone.map(async (shopper) => Object.assign(shopper, await shopper.ask(question))));
    await all("stop");
    const settleSeconds = (now() - healed) / 1e6;
    await delay(700); // The last news reaches every screen, and every watcher looks once more.
    await all("show");
    for (const { watcher } of rooms) {
      watcher.stopped = true;
      await watcher.done;
    }
    network.close();
    await crash();
    const disk = onDisk(storage);

    const edits = { made: 0, refused: 0, unanswered: 0, "sent again on a new connection": 0, "already counted when sent again": 0, "late copies the room answered": 0, "late copies of refused edits": 0, "refused, then counted anyway": 0 };
    const problems = everyone.flatMap(({ waitingFor }) => (waitingFor ? ["still waiting: " + JSON.stringify(waitingFor)] : []));
    let bags = 0;
    const histories = rooms.map((room) => {
      const found = history({ ...room, disk: disk.get(room.id) });
      problems.push(...found.problems);
      bags += found.everything.filter(({ kind, bag }) => bag && kind !== "showing").length;
      for (const { log } of room.shoppers)
        for (const { id } of log.filter(({ kind }) => kind === "made")) {
          const sent = log.filter((entry) => entry.kind === "sent" && entry.id === id);
          const told = log.find((entry) => entry.kind === "answered" && entry.id === id)?.at ?? Infinity;
          const counted = found.news.get(id)?.at;
          const again = sent.filter(({ on }) => on !== sent[0].on);
          const late = network.late.filter((entry) => entry.id === id && entry.at > told);
          const refused = found.answers.get(id)?.outcome === "refused";
          edits.made++;
          edits.refused += refused;
          edits.unanswered += !found.answers.has(id);
          edits["sent again on a new connection"] += again.length > 0;
          edits["already counted when sent again"] += again.some(({ at }) => at > counted && at < told);
          edits["late copies the room answered"] += late.length;
          edits["late copies of refused edits"] += refused && late.length;
          edits["refused, then counted anyway"] += refused && counted !== undefined;
        }
      writeFileSync(join(out, room.name + ".jsonl"), found.everything.map((entry) => JSON.stringify(entry) + "\n").join(""));
      return { name: room.name, operations: found.operations };
    });
    // Two signs that the machine was too busy for this run to mean anything: hardly
    // any edits, or a server that is slow to answer even on the watchers' own line.
    const slowest = Math.max(...rooms.flatMap(({ watcher }) => watcher.log.map(({ at, call = at }) => (at - call) / 1e6)));
    if (edits.made < 5 * everyone.length) problems.push(`inconclusive: only ${edits.made} edits were made`);
    if (slowest > 3) problems.push(`inconclusive: the server itself took ${slowest.toFixed(1)} seconds to answer`);
    writeFileSync(join(out, "histories.json"), JSON.stringify(histories));
    return {
      ...provenance(),
      settings: { ...values, out: undefined },
      failures: { ...network.counts, "server killed": kills },
      edits,
      bagsChecked: bags,
      settleSeconds: Number(settleSeconds.toFixed(1)),
      longestOldBagSeconds: Number(Math.max(...rooms.map(oldestShown)).toFixed(1)),
      problems,
    };
  },
  // Shorter heartbeats than the live 20 seconds, to suit a short run.
  { CREATE_LIMIT_PER_HOUR: "100000", JOIN_LIMIT_PER_10_MIN: "1000000", HEARTBEAT_INTERVAL_MS: "3000" },
);

const checker = spawnSync("go", ["run", ".", join(out, "histories.json")], {
  cwd: fileURLToPath(new URL("./checker/", import.meta.url)),
  encoding: "utf8",
});
if (checker.error) throw new Error("The checker needs Go: " + checker.error.message);
report.checker = checker.stdout.trim().split("\n");
// Heartbeats every 3 seconds should expose a dead connection within 6.
if (report.longestOldBagSeconds > 9) report.problems.push(`a connected page showed an old bag for ${report.longestOldBagSeconds} seconds`);
report.passed = checker.status === 0 && !report.problems.length;
writeFileSync(join(out, "result.json"), JSON.stringify(report, null, 2) + "\n");
console.log(JSON.stringify(report, null, 2), checker.stderr, "\nRaw histories:", out);
process.exitCode = report.passed ? 0 : 1;
