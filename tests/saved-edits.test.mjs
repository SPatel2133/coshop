import assert from "node:assert/strict";
import { test } from "node:test";
import { RoomConnection } from "../client/realtime.js";
import { SavedEdits } from "../client/saved-edits.js";
import { createBag } from "../react/bag-model.js";
import { MemoryStorage } from "./support/browser.mjs";
import { delay } from "./support/rooms.mjs";

// Drives the queue directly, for states a real room can't easily be put in.
const isEdit = ({ type }) => type === "bag_change";
const answered = (bag) => ({ ok: true, bag });
const empty = { revision: 0, items: [], totalQuantity: 0 };
function model(saved, room = "room", me = "me") {
  const page = { sent: [], toasts: [] };
  page.bag = createBag(
    (type, payload, id) =>
      new Promise((resolve, reject) => page.sent.push({ ...payload, id, resolve, reject })),
    null,
    (view) => (page.view = view),
    (message) => page.toasts.push(message),
    { saved },
  );
  page.connect = () => {
    page.bag.setConnected(true);
    page.bag.snapshot({ id: room, bag: empty }, me);
    page.bag.flush();
  };
  page.add = (variantId) => page.bag.change("add", { variantId, name: "Cap", variant: variantId, quantity: 0, available: true });
  return page;
}
const lost = Object.assign(new Error("gone"), { code: "DISCONNECTED" });

test("two tabs save edits without overwriting each other, and one never resends what the other settled", async () => {
  const shared = new MemoryStorage();
  const [a, b] = [model(new SavedEdits(shared)), model(new SavedEdits(shared))];
  a.connect();
  b.connect();
  a.add("x");
  b.add("y");
  assert.equal(shared.length, 2);

  // Tab A drops out holding x. Tab B reconnects, picks x up and is refused.
  a.sent[0].reject(lost);
  a.bag.setConnected(false);
  b.sent[0].reject(lost);
  await delay();
  b.connect();
  const resent = Object.fromEntries(b.sent.slice(1).map((sent) => [sent.variantId, sent]));
  assert.deepEqual(Object.keys(resent).sort(), ["x", "y"]);
  resent.x.reject(Object.assign(new Error("Locked."), { ok: false }));
  resent.y.resolve(answered(empty));
  await delay();
  assert.equal(shared.length, 0);
  assert.equal(b.view.feedback, "Couldn’t add that item. Locked.");

  a.connect();
  assert.equal(a.sent.length, 1, "x was refused elsewhere, so it must not sneak in later");
  assert.equal(a.view.pending.size, 0);
});

test("the queue is capped and says so instead of dropping an edit silently", () => {
  const shared = new MemoryStorage();
  const saved = new SavedEdits(shared);
  const page = model(saved);
  page.connect();
  for (let n = 0; n < saved.limit; n++) page.add("v" + n);
  assert.equal(page.sent.length, saved.limit);
  page.add("one-too-many");
  assert.equal(page.sent.length, saved.limit);
  assert.equal(shared.length, saved.limit);
  assert.match(page.toasts.at(-1), /^Too many bag changes/);

  const neighbour = model(saved, "other-room");
  neighbour.connect();
  neighbour.add("fine");
  assert.equal(neighbour.sent.length, 1, "each room and member has its own allowance");

  // A blocked store can't be counted, so memory applies the same cap.
  const unsaved = model(new SavedEdits(null));
  unsaved.connect();
  for (let n = 0; n <= saved.limit; n++) unsaved.add("v" + n);
  assert.equal(unsaved.sent.length, saved.limit);
});

test("blocked or full storage still sends the edit, resends it on reconnect, and warns before it can be lost", async () => {
  const quota = new MemoryStorage();
  quota.setItem = () => {
    throw new Error("QuotaExceededError");
  };
  for (const store of [null, quota]) {
    const page = model(new SavedEdits(store));
    page.connect();
    page.add("x");
    assert.equal(page.sent.length, 1);
    assert.equal(page.view.unsaved, true);
    assert.deepEqual(page.toasts, [], "nothing to say while the connection is up");
    page.bag.setConnected(false);
    page.bag.setConnected(false);
    assert.deepEqual(page.toasts, ["Keep this page open. This browser couldn’t save your last bag change."]);
    page.sent[0].reject(lost);
    await delay();
    page.connect();
    assert.equal(page.sent[1].id, page.sent[0].id);
    page.sent[1].resolve(answered(empty));
    await delay();
    assert.equal(page.view.pending.size, 0);
  }
});

test("unreadable, foreign and day-old entries are never sent", () => {
  const shared = new MemoryStorage();
  let now = 1e12;
  const saved = new SavedEdits(shared, () => now);
  const edit = (id, at) => ({ id, action: "add", variantId: id, at });
  saved.save("room:me", edit("old", now - 86400001));
  saved.save("room:me", edit("second", now - 5));
  saved.save("room:me", edit("first", now - 10));
  saved.save("room:friend", edit("theirs", now));
  saved.save("elsewhere:me", edit("abandoned", now - 86400001));
  shared.setItem("coshop:bag-edit:room:me:junk", "{");
  shared.setItem("coshop:bag-edit:room:me:odd", JSON.stringify({ ...edit("odd", now), action: "buy" }));
  shared.setItem("unrelated", "kept");
  const page = model(saved);
  page.connect();
  assert.deepEqual(page.sent.map(({ variantId }) => variantId), ["first", "second"]);
  assert.equal(page.view.feedback, "A saved bag change was over a day old, so it wasn’t sent.");
  assert.deepEqual([...shared.items.keys()].sort(), [
    "coshop:bag-edit:room:friend:theirs",
    "coshop:bag-edit:room:me:first",
    "coshop:bag-edit:room:me:second",
    "unrelated",
  ]);
});

test("a key removed by another tab during the read does not hide the rest", () => {
  const shared = new MemoryStorage();
  const saved = new SavedEdits(shared);
  for (const id of ["a", "b"]) saved.save("room:me", { id, action: "add", variantId: id, at: Date.now() });
  const { key } = shared;
  shared.key = function (index) {
    if (index === 0) this.removeItem("coshop:bag-edit:room:me:b");
    return key.call(this, index);
  };
  Object.defineProperty(shared, "length", { value: 2 });
  assert.deepEqual(saved.load("room:me").edits.map(({ id }) => id), ["a"]);
});

// Connections that stay open and never answer, or report that they closed.
function silentSockets(t) {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const sockets = [];
  const real = Object.getOwnPropertyDescriptor(globalThis, "WebSocket");
  class SilentSocket {
    static OPEN = 1;
    readyState = 1;
    sent = [];
    constructor() {
      sockets.push(this);
    }
    send(text) {
      this.sent.push(JSON.parse(text));
    }
    close() {
      this.readyState = 2;
    }
    state() {
      this.onmessage({ data: JSON.stringify({ type: "state", room: { id: "room", bag: empty }, me: "me" }) });
    }
  }
  Object.defineProperty(globalThis, "WebSocket", { value: SilentSocket, configurable: true });
  t.after(() => Object.defineProperty(globalThis, "WebSocket", real));
  location.origin = "http://test.local";
  const tick = async (ms) => {
    t.mock.timers.tick(ms);
    for (let turn = 0; turn < 5; turn++) await Promise.resolve();
  };
  return { sockets, tick };
}

function connectionTo(t, statuses) {
  const connection = new RoomConnection({
    invite: "invite",
    token: "token",
    interval: 20000,
    onState() {},
    onStatus: (online) => statuses.push(online),
    onError: (error) => assert.fail(error.message),
    checkSession: async () => ({}),
  });
  t.after(() => connection.stop());
  connection.connect();
  return connection;
}

test("a hidden tab keeps a healthy connection, and replaces a dead one soon after it wakes", async (t) => {
  const { sockets, tick } = silentSockets(t);
  // Browsers run a hidden tab's timers as rarely as once a minute.
  let timer;
  t.mock.method(globalThis, "setInterval", (run) => (timer = run));
  const statuses = [];
  const connection = connectionTo(t, statuses);
  sockets[0].state();
  for (let minute = 0; minute < 5; minute++) {
    await tick(60000);
    timer();
    sockets[0].onmessage({ data: '{"type":"pong"}' });
  }
  assert.equal(sockets.length, 1);
  assert.deepEqual(statuses, [false, true]);

  await tick(600000);
  connection.visible();
  await tick(9000);
  assert.equal(statuses.at(-1), true, "a slow answer is still an answer");
  await tick(1000);
  assert.equal(statuses.at(-1), false);
  await tick(1000);
  assert.equal(sockets.length, 2);
});

test("a connection that goes silent is replaced without waiting for it to close", async (t) => {
  const { sockets, tick } = silentSockets(t);
  const statuses = [];
  connectionTo(t, statuses);
  sockets[0].state();
  assert.equal(statuses.at(-1), true);
  // One heartbeat goes out, and nothing comes back.
  await tick(20000);
  assert.equal(statuses.at(-1), true);
  await tick(10000);
  assert.equal(statuses.at(-1), false, "the shopper is told, not shown an old bag");
  await tick(1000);
  assert.equal(sockets.length, 2);

  // One that opens but never greets the page gets the same treatment, and the
  // first one finally closing changes nothing.
  await tick(12000);
  await tick(2000);
  assert.equal(sockets.length, 3);
  sockets[0].onclose?.();
  sockets[2].state();
  assert.equal(statuses.at(-1), true);
  await tick(5000);
  assert.equal(sockets.length, 3);
});

test("a replaced connection's timers leave the new one alone", async (t) => {
  const { sockets, tick } = silentSockets(t);
  const statuses = [];
  const connection = connectionTo(t, statuses);
  await tick(6000);
  connection.retry();
  assert.equal(sockets.length, 2);
  // The first connection's deadline passes while the second is still opening.
  await tick(6500);
  sockets[1].state();
  assert.equal(statuses.at(-1), true);
  await tick(5000);
  assert.equal(sockets.length, 2);
});

test("a limited reconnect waits as long as the server asks, then tries by itself", async (t) => {
  const { sockets, tick } = silentSockets(t);
  const errors = [];
  const connection = connectionTo(t, []);
  connection.onError = (error) => errors.push(error.code);
  connection.checkSession = async () => {
    throw Object.assign(new Error("Too many attempts."), { code: "RATE_LIMITED", retryAfter: 120 });
  };
  sockets[0].state();
  sockets[0].onclose();
  await tick(0);
  await tick(119000);
  assert.equal(sockets.length, 1);
  await tick(2000);
  assert.equal(sockets.length, 2);
  assert.deepEqual(errors, ["RATE_LIMITED"]);
});

test("an edit that three open connections ignore is given up on and explained", async (t) => {
  const { sockets, tick } = silentSockets(t);
  const shared = new MemoryStorage();
  const toasts = [];
  let view;
  const bag = createBag((...args) => connection.command(...args), null, (next) => (view = next), (m) => toasts.push(m), {
    saved: new SavedEdits(shared),
  });
  const connection = new RoomConnection({
    invite: "invite",
    token: "token",
    interval: 1e9,
    onState: ({ room, me }) => bag.snapshot(room, me),
    onReady: () => bag.flush(),
    onStatus: (online) => bag.setConnected(online),
    onError: (error) => assert.fail(error.message),
    checkSession: async () => ({}),
  });
  t.after(() => connection.stop());
  const edits = (ws) => ws.sent.filter(isEdit);
  connection.connect();
  sockets[0].state();
  bag.change("add", { variantId: "x", name: "Cap", variant: "Black", quantity: 0, available: true });
  for (let round = 0; round < 3; round++) {
    assert.equal(sockets.length, round + 1);
    if (round) sockets[round].state();
    assert.ok(view.pending.has("x"));
    for (let step = 0; step < 5; step++) await tick(3000);
    assert.equal(edits(sockets[round]).length, 5, "resent while the socket stays open");
  }
  assert.equal(new Set(sockets.flatMap(edits).map(({ requestId }) => requestId)).size, 1);
  assert.equal(shared.length, 0);
  assert.equal(view.pending.size, 0);
  assert.equal(toasts.at(-1), "Couldn’t add Cap · Black. The room never confirmed it, so check your bag.");
});
