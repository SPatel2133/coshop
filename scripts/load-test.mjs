// Many rooms at once, several shoppers each, all editing their shared bags.
// It always starts its own throwaway server on loopback and takes no address,
// so it can't be pointed at a deployed room service.
//
//   node scripts/load-test.mjs --rooms 200 --shoppers 5 --seconds 20 --every 1000
//
// Edits go out on a fixed schedule whether or not earlier ones were answered,
// so a slow server can't hide its delay by slowing the shoppers down.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { cpus, loadavg, release, totalmem } from "node:os";
import { parseArgs } from "node:util";
import { WebSocket } from "ws";
import { catalog } from "../catalog.mjs";
import { provenance, withRuntime, withWorker } from "./evidence-runtime.mjs";

const { values } = parseArgs({
  options: {
    runtime: { type: "string", default: "worker" },
    rooms: { type: "string", default: "200" },
    shoppers: { type: "string", default: "5" },
    seconds: { type: "string", default: "20" },
    every: { type: "string", default: "1000" },
    seed: { type: "string", default: "1" },
    out: { type: "string" },
  },
});
const whole = (name, least, most) => {
  const value = Number(values[name]);
  if (!Number.isInteger(value) || value < least || value > most)
    throw new Error(`--${name} must be a whole number from ${least} to ${most}.`);
  return value;
};
const settings = {
  runtime: values.runtime,
  rooms: whole("rooms", 1, 2000),
  shoppers: whole("shoppers", 2, 10),
  seconds: whole("seconds", 1, 60),
  // One connection may send 240 messages a minute.
  everyMs: whole("every", 300, 60000),
  seed: whole("seed", 1, 2 ** 31),
};
const settleMs = 10000;
const variants = catalog.flatMap((product) =>
  product.variants.filter(({ available }) => available).map(({ id }) => id),
);

// Each shopper has a repeatable stream of choices, so two runs plan the same
// edits at the same moments. (mulberry32)
const choices = (seed) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let mixed = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
  return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
};
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const count = (tally, key) => (tally[key] = (tally[key] ?? 0) + 1);

const errors = {};
const refused = {};
const edits = new Map();

async function request(base, path, body, token) {
  const response = await fetch(base + path, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: "Bearer " + token } : {}),
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`${path.split("/").at(-1)} answered ${response.status}`);
  return response.json();
}

class Shopper {
  constructor(base, room, { token, me }, index) {
    Object.assign(this, { room, me, token, bag: null });
    this.random = choices(settings.seed * 1e6 + room.index * 10 + index);
    this.ws = new WebSocket(
      base.replace("http:", "ws:") + "/api/rooms/" + room.invite + "/socket",
      { origin: base, perMessageDeflate: false },
    );
    this.ws.on("open", () => this.send({ type: "auth", token }));
    this.ws.on("error", () => count(errors, "socket error"));
    this.ws.on("close", () => {
      if (!room.closing) count(errors, "socket closed");
    });
    this.ready = new Promise((resolve) => (this.everyoneHere = resolve));
    this.ws.on("message", (raw) => this.receive(performance.now(), JSON.parse(raw)));
  }
  send(message) {
    this.ws.send(JSON.stringify(message));
  }
  // The client's own rule: the higher revision wins.
  merge(bag) {
    if (!this.bag || bag.revision > this.bag.revision) this.bag = bag;
  }
  receive(at, message) {
    if (message.type === "state") {
      this.merge(message.room.bag);
      if (message.room.participants.filter(({ connected }) => connected).length === settings.shoppers)
        this.everyoneHere();
    } else if (message.type === "bag_changed") {
      this.merge(message.bag);
      const edit = edits.get(message.requestId);
      if (edit.by === this) return;
      if (edit.seenBy.has(this)) count(errors, "edit delivered twice");
      edit.seenBy.add(this);
      edit.lastSeen = at;
    } else if (message.type === "command_ack") {
      const edit = edits.get(message.requestId);
      edit.answered = at;
      if (message.ok) {
        this.merge(message.bag);
        edit.revision = message.bag.revision;
      } else {
        edit.refused = true;
        count(refused, message.code);
      }
    } else if (message.type === "error") count(errors, message.code);
  }
  pick(list) {
    return list[Math.floor(this.random() * list.length)];
  }
  // Mostly adds; sometimes lowers or removes a line this shopper picked.
  edit() {
    const own = this.bag.items.filter(({ pickedBy }) => pickedBy.id === this.me);
    const lowerable = own.filter(({ quantity }) => quantity > 1);
    const chance = this.random();
    let command = { action: "add", variantId: this.pick(variants) };
    if (chance < 0.1 && own.length) {
      const { variantId, quantity } = this.pick(own);
      command = { action: "remove", variantId, expectedQuantity: quantity };
    } else if (chance < 0.25 && lowerable.length)
      command = { action: "decrease", variantId: this.pick(lowerable).variantId };
    const requestId = crypto.randomUUID();
    const edit = { ...command, by: this, seenBy: new Set(), sent: performance.now() };
    edits.set(requestId, edit);
    this.send({ type: "bag_change", requestId, ...command });
    return edit;
  }
}

async function openRoom(base, index) {
  const host = await request(base, "/api/rooms", { name: "Shopper 1", avatar: "sage" });
  const room = { index, invite: host.invite, shoppers: [] };
  const members = [host];
  while (members.length < settings.shoppers)
    members.push(await request(base, `/api/rooms/${host.invite}/join`, { name: "Shopper " + (members.length + 1), avatar: "sky" }));
  room.shoppers = members.map((member, seat) => new Shopper(base, room, member, seat));
  await Promise.all(room.shoppers.map(({ ready }) => ready));
  return room;
}

const lines = (bag) =>
  JSON.stringify(bag.items.map(({ variantId, quantity, pickedBy }) => [variantId, quantity, pickedBy.id]).sort());

// Three independent answers must agree: every shopper's screen, the server's
// saved bag, and a replay of the accepted edits in event-log order.
async function sameBag(base, room) {
  const { room: saved } = await request(base, `/api/rooms/${room.invite}/session`, {}, room.shoppers[0].token);
  const expected = new Map();
  const accepted = [...edits.values()]
    .filter((edit) => edit.by.room === room && edit.revision)
    .sort((a, b) => a.revision - b.revision);
  for (const { action, variantId, by } of accepted) {
    const line = expected.get(variantId);
    if (action === "remove") expected.delete(variantId);
    else if (line) line.quantity += action === "add" ? 1 : -1;
    else expected.set(variantId, { variantId, quantity: 1, pickedBy: { id: by.me } });
  }
  const truth = lines(saved.bag);
  return (
    truth === lines({ items: [...expected.values()] }) &&
    room.shoppers.every(({ bag }) => bag.revision === saved.bag.revision && lines(bag) === truth)
  );
}

function spread(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  // Nearest rank, as in the other evidence scripts.
  const rank = (fraction) => Number((sorted[Math.ceil(sorted.length * fraction) - 1] ?? NaN).toFixed(2));
  return { p50Ms: rank(0.5), p95Ms: rank(0.95), p99Ms: rank(0.99), maxMs: rank(1) };
}

// On Linux `ps` counts whole seconds, too coarse for a short run. The kernel's
// own record has user and system time in hundredths, after the "(name)" field.
function linuxCpuSeconds(pid) {
  try {
    const fields = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").at(-1).split(" ");
    return (Number(fields[11]) + Number(fields[12])) / 100;
  } catch {
    return 0; // It has already exited.
  }
}

// CPU seconds each server process has used so far. This moves far less than a
// delay does when other programs are busy, so it is the steadier way to compare.
// Empty where `ps` is missing, as on Windows. The run still counts without it.
function cpuSeconds(server) {
  let listing;
  try {
    listing = execFileSync("ps", ["-Ao", "pid=,ppid=,time="], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return new Map();
  }
  const rows = listing
    .trim()
    .split("\n")
    .map((row) => row.trim().split(/\s+/));
  const family = new Set([String(server)]);
  for (let size = 0; size !== family.size; ) {
    size = family.size;
    for (const [pid, parent] of rows) if (family.has(parent)) family.add(pid);
  }
  return new Map(
    rows
      .filter(([pid]) => family.has(pid))
      .map(([pid, , time]) => [
        pid,
        process.platform === "linux"
          ? linuxCpuSeconds(pid)
          : time.split(":").reduce((total, part) => total * 60 + Number(part), 0),
      ]),
  );
}

async function load(base, server) {
  const opening = performance.now();
  const rooms = [];
  let opened = 0;
  await Promise.all(
    Array.from({ length: 10 }, async () => {
      while (opened < settings.rooms) rooms.push(await openRoom(base, opened++));
    }),
  );
  const setupSeconds = (performance.now() - opening) / 1000;

  const late = [];
  const cpuBefore = cpuSeconds(server);
  const started = performance.now() + 100;
  const perShopper = Math.floor((settings.seconds * 1000) / settings.everyMs);
  await Promise.all(
    rooms.flatMap(({ shoppers }) => shoppers).map(async (shopper) => {
      const phase = shopper.random() * settings.everyMs;
      for (let index = 0; index < perShopper; index++) {
        const due = started + phase + index * settings.everyMs;
        await delay(due - performance.now());
        late.push(shopper.edit().sent - due);
      }
    }),
  );
  const finished = ({ refused, answered, seenBy }) =>
    answered && (refused || seenBy.size === settings.shoppers - 1);
  const deadline = performance.now() + settleMs;
  while (performance.now() < deadline && ![...edits.values()].every(finished)) await delay(20);

  const cpu = Math.max(...[...cpuSeconds(server)].map(([pid, used]) => used - (cpuBefore.get(pid) ?? 0)));
  const all = [...edits.values()];
  const accepted = all.filter(({ revision }) => revision);
  const complete = accepted.filter(finished);
  const lastEvent = Math.max(...all.map(({ answered = 0, lastSeen = 0 }) => Math.max(answered, lastSeen)));
  let agreed = 0;
  for (const room of rooms) agreed += await sameBag(base, room);
  for (const room of rooms) {
    room.closing = true;
    for (const { ws } of room.shoppers) ws.terminate();
  }
  const unanswered = all.filter(({ answered }) => !answered).length;
  const unseen = accepted.length - complete.length;
  return {
    passed: agreed === rooms.length && !unanswered && !unseen && !Object.keys(errors).length,
    sync: spread(complete.map(({ sent, lastSeen }) => lastSeen - sent)),
    acknowledgement: spread(all.filter(({ answered }) => answered).map(({ sent, answered }) => answered - sent)),
    roomsWithTheSameBag: `${agreed} of ${rooms.length}`,
    edits: { sent: all.length, accepted: accepted.length, refused, unanswered, unseen },
    errors,
    // The busiest server process, which is the one running the rooms. Null if unknown.
    serverCpuMsPerEdit: Number.isFinite(cpu) ? Number(((cpu * 1000) / accepted.length).toFixed(3)) : null,
    acceptedPerSecond: Math.round(accepted.length / ((lastEvent - started) / 1000)),
    linesPerBag: Math.round(rooms.reduce((sum, { shoppers }) => sum + shoppers[0].bag.items.length, 0) / rooms.length),
    setupSeconds: Number(setupSeconds.toFixed(1)),
    generatorLateP99Ms: spread(late).p99Ms,
  };
}

const limits = { CREATE_LIMIT_PER_HOUR: "1000000", JOIN_LIMIT_PER_10_MIN: "1000000" };
const start = {
  worker: () => withWorker(load, limits),
  node: () => withRuntime(load, { env: limits }),
}[settings.runtime];
if (!start) throw new Error("--runtime must be worker or node.");
const report = {
  ...provenance(),
  wrangler: JSON.parse(await readFile(new URL("../node_modules/wrangler/package.json", import.meta.url))).version,
  machine: {
    cpu: cpus()[0].model,
    cores: cpus().length,
    memoryGB: Math.round(totalmem() / 2 ** 30),
    os: release(),
    loadAverageBefore: Number(loadavg()[0].toFixed(2)),
  },
  command: "node scripts/load-test.mjs " + process.argv.slice(2).join(" "),
  settings,
  measurement:
    "Sync time runs from just before an edit is sent until the last other shopper in the room has received the new bag. One process, one clock, loopback only.",
  ...(await start()),
};
if (values.out) await writeFile(values.out, JSON.stringify(report, null, 2) + "\n");
console.log(JSON.stringify(report, null, 2));
process.exitCode = report.passed ? 0 : 1;
