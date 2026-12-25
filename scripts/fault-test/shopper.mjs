// One shopper's browser, in its own thread: the real client store, its own
// storage, and one or two tabs that get reloaded and closed at bad moments.
import { parentPort, workerData } from "node:worker_threads";
import { catalog } from "../../catalog.mjs";
import { savedEdits, signIn, storage, wire } from "../../tests/support/browser.mjs";
import { choices, delay, lines, now } from "./shared.mjs";

const { createRoomStore } = await import("../../react/room-store.js");
const { base, member, seat, variants } = workerData;
const random = choices(workerData.seed);
const pick = (list) => list[Math.floor(random() * list.length)];

// Everything this browser did, sent and was told, with the time of each.
const log = [];
const record = (kind, fields) => log.push({ at: now(), kind, ...fields });
let connections = 0;
const edits = new Set();
const { setItem } = storage;
storage.setItem = function (key, value) {
  if (key.startsWith("coshop:bag-edit:")) {
    const { id, action, variantId, expected } = JSON.parse(value);
    edits.add(id);
    record("made", { id, action, variantId, expected });
  }
  setItem.call(this, key, value);
};
wire.loseSent = (message, socket) => {
  if (message.type === "auth") {
    socket.number = `${seat}.${++connections}`;
    record("connected", { on: socket.number });
  } else if (message.type === "bag_change") record("sent", { id: message.requestId, on: socket.number });
  return false;
};
wire.loseReceived = (message, socket) => {
  const on = socket.number;
  if (message.type === "state") record("state", { on, bag: lines(message.room.bag) });
  else if (message.type === "bag_changed") record("seen", { on, id: message.requestId, bag: lines(message.bag) });
  else if (message.type === "command_ack" && edits.has(message.requestId))
    record("answered", { on, id: message.requestId, ok: message.ok, code: message.code, ...(message.ok ? { bag: lines(message.bag) } : {}) });
  return false;
};

signIn(base, member);
const tabs = new Set();
function open() {
  const store = createRoomStore();
  tabs.add({ store, close: store.start(), state: store.getSnapshot });
}
const shut = (tab) => {
  tabs.delete(tab);
  tab.close();
  window.dispatchEvent(new Event("focus")); // The browser switches to the tab that is left.
};
const fresh = (variantId) => {
  const product = catalog.find(({ variants }) => variants.some(({ id }) => id === variantId));
  return { variantId, name: product.name, variant: variantId, available: true, quantity: 0 };
};

function act() {
  const tab = pick([...tabs]);
  const chance = random();
  const state = tab.state();
  if (state.screen === "status") return state.retry?.();
  // Rare enough that a stuck page isn't quietly rescued by being reloaded.
  if (chance < 0.015) {
    shut(tab); // A reload runs no page code that could tidy up.
    return open();
  }
  if (chance < 0.025) return tabs.size < 2 ? open() : shut(tab);
  if (!state.online || !state.bag?.confirmed) return;
  const variantId = pick(variants);
  const line = state.bag.items.find((item) => item.variantId === variantId);
  // Mostly their own items, up and down, and sometimes one more of a friend's.
  // Nobody wants more than three of anything.
  const mine = line?.pickedBy?.id === member.me;
  const enough = line?.quantity >= 3;
  if (line && !mine && (enough || chance < 0.7)) return;
  const action = !mine || (chance < 0.4 && !enough) ? "add" : line.quantity > 1 && chance < 0.75 ? "decrease" : "remove";
  tab.store.bag.change(action, line ?? fresh(variantId));
}

// What each page shows while it says it is connected and up to date.
setInterval(() => {
  for (const tab of tabs) {
    const { online, bag } = tab.state();
    if (online && bag?.confirmed && !bag.pending.size) record("showing", { bag: lines(bag) });
  }
}, 250).unref();

let stopping = false;
parentPort.once("message", () => (stopping = true));
open();
while (!stopping) {
  await delay(100 + random() * 300);
  act();
}
// The network is healthy again. Everything still saved has to reach an answer, soon.
if (!tabs.size) open();
const settled = () =>
  !savedEdits().length && [...tabs].every((tab) => tab.state().online && !tab.state().bag.pending.size);
for (const deadline = Date.now() + 15000; Date.now() < deadline && !settled(); await delay(50))
  for (const tab of tabs) if (tab.state().screen === "status") tab.state().retry?.();
parentPort.postMessage({
  settled: settled(),
  waitingFor: settled() ? undefined : {
    saved: savedEdits(),
    tabs: [...tabs].map((tab) => {
      const { online, screen, title, retry, bag } = tab.state();
      return { online, screen, title, canRetry: Boolean(retry), pending: [...(bag?.pending ?? [])] };
    }),
  },
});
// Asked again once every shopper has settled, when all screens should match.
parentPort.once("message", () => {
  parentPort.postMessage({
    log,
    shown: [...tabs].map((tab) => lines(tab.state().bag ?? { items: [] })),
  });
  for (const tab of [...tabs]) shut(tab);
  parentPort.close();
});
