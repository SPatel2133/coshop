// Runs the real client store in Node. Every store opened here is another tab of
// one browser: they share localStorage, and `wire` can lose messages both ways.
import WebSocket from "ws";
import { delay } from "./rooms.mjs";

export class MemoryStorage {
  items = new Map();
  get length() {
    return this.items.size;
  }
  key(index) {
    return [...this.items.keys()][index] ?? null;
  }
  getItem(key) {
    return this.items.get(key) ?? null;
  }
  setItem(key, value) {
    this.items.set(key, String(value));
  }
  removeItem(key) {
    this.items.delete(key);
  }
}

export const wire = {
  sockets: new Set(),
  // Bag commands the page tried to send, in order, including lost ones.
  tried: [],
  // Bag acknowledgements the page received, in order.
  answered: [],
  loseSent: () => false,
  loseReceived: () => false,
  reset() {
    this.loseSent = this.loseReceived = () => false;
    this.tried = [];
    this.answered = [];
  },
};

class BrowserSocket extends WebSocket {
  constructor(url) {
    super(url, { origin: location.origin });
    wire.sockets.add(this);
    this.on("close", () => wire.sockets.delete(this));
  }
  send(text) {
    const message = JSON.parse(text);
    if (message.type === "bag_change") wire.tried.push(message);
    if (!wire.loseSent(message, this)) super.send(text);
  }
  set onmessage(handler) {
    super.onmessage = (event) => {
      const message = JSON.parse(event.data);
      if (wire.loseReceived(message, this)) return;
      if (message.type === "command_ack" && message.bag) wire.answered.push(message);
      handler(event);
    };
  }
}

const listeners = { addEventListener() {}, removeEventListener() {} };
export const storage = new MemoryStorage();
const globals = {
  localStorage: storage,
  sessionStorage: new MemoryStorage(),
  WebSocket: BrowserSocket,
  location: { origin: "", href: "", search: "" },
  navigator: { onLine: true },
  document: { hidden: false, ...listeners },
  window: new EventTarget(),
  ...listeners,
};
for (const [name, value] of Object.entries(globals))
  Object.defineProperty(globalThis, name, { value, configurable: true });

const { createRoomStore } = await import("../../react/room-store.js");

export const savedEdits = () =>
  [...storage.items]
    .filter(([key]) => key.startsWith("coshop:bag-edit:"))
    .map(([, value]) => JSON.parse(value));

export async function until(read, what) {
  for (let attempt = 0; attempt < 250; attempt++) {
    const value = read();
    if (value) return value;
    await delay(20);
  }
  throw new Error("Timed out waiting for " + what);
}

export function signIn(base, { invite, token, me }) {
  Object.assign(location, { origin: base, href: base + "/?room=" + invite });
  storage.setItem("coshop:session:" + invite, JSON.stringify({ token, me }));
}

// Closing a tab runs no page code that could tidy up, so nothing here does.
export async function openTab(t, ready = (state) => state.online) {
  const store = createRoomStore();
  const toasts = [];
  store.subscribe(() => {
    const { toast } = store.getSnapshot();
    if (toast && toast !== toasts.at(-1)) toasts.push(toast);
  });
  const close = store.start();
  t.after(close);
  await until(() => ready(store.getSnapshot()), "the room to open");
  return { store, close, toasts, state: store.getSnapshot };
}
