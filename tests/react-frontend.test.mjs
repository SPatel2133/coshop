import assert from "node:assert/strict";
import { test } from "node:test";
import { createBag } from "../react/bag-model.js";
import sampleGallery from "../react/sample-gallery.json" with { type: "json" };
import samplePhotos from "../sample-photos.json" with { type: "json" };
import { launch } from "./support/rooms.mjs";

for (const worker of [false, true]) {
  test(
    (worker ? "Cloudflare" : "Node") +
      " serves the production React shell at invite URLs",
    { timeout: 60000 },
    async (t) => {
      const { base } = await launch(t, worker, {
        TEST_PORT: worker ? "14347" : "14346",
      });
      const home = await fetch(base);
      const shell = await home.text();
      assert.match(shell, /id="root"/);
      const invite = await fetch(base + "/?room=fixture-example&guest=1");
      assert.equal(invite.status, 200);
      assert.equal(await invite.text(), shell);
      const js = shell.match(/<script[^>]+src="([^"]+)"/)?.[1];
      const css = shell.match(/<link[^>]+href="([^"]+\.css)"/)?.[1];
      assert.ok(js && css);
      const javascript = await fetch(base + js);
      assert.equal(javascript.status, 200);
      assert.match(javascript.headers.get("content-type"), /javascript/);
      assert.match(await javascript.text(), /Browse the collection/);
      const style = await fetch(base + css);
      assert.equal(style.status, 200);
      assert.match(style.headers.get("content-type"), /text\/css/);
      const font = (await style.text()).match(
        /url\((\/assets\/[^)]+\.woff2)\)/,
      )?.[1];
      assert.ok(font);
      assert.match(
        (await fetch(base + font)).headers.get("content-type"),
        /font\/woff2/,
      );
      const photoPaths = [
        ...samplePhotos.map((id) => "/assets/catalog-" + id + ".webp"),
        ...Object.values(sampleGallery).flat().map(({ src }) => src),
      ];
      const photos = await Promise.all(photoPaths.map((path) => fetch(base + path)));
      for (const photo of photos) {
        assert.equal(photo.status, 200);
        assert.equal(photo.headers.get("content-type"), "image/webp");
        assert.ok((await photo.arrayBuffer()).byteLength > 1000);
      }
      const missing = await fetch(base + "/api/not-a-route");
      assert.equal(missing.status, 404);
      assert.match(missing.headers.get("content-type"), /json/);
      assert.equal((await fetch(base + "/missing-coshop-page")).status, 404);
    },
  );
}

test("React bag model separates pending rows from accepted quantity and ignores replay", async () => {
  const item = {
    productId: "watch",
    variantId: "watch-1",
    name: "Wristwatch",
    variant: "Tan",
    quantity: 0,
    cents: 7900,
    currency: "CAD",
    available: true,
    pickedBy: { id: "maya", name: "Maya" },
  };
  let view;
  let operation;
  let complete;
  const model = createBag(
    (...args) => {
      operation = args;
      return new Promise((resolve) => {
        complete = resolve;
      });
    },
    null,
    (next) => {
      view = next;
    },
    () => {},
  );
  model.snapshot(
    {
      id: "sample",
      catalogMode: "sample",
      bag: { revision: 0, items: [], totalQuantity: 0 },
    },
    "maya",
  );
  model.setConnected(true);
  const adding = model.change("add", item);
  assert.equal(view.items[0].quantity, 1);
  assert.equal(view.confirmed.totalQuantity, 0);
  assert.equal(view.cue, null);
  const accepted = {
    revision: 1,
    items: [{ ...item, quantity: 1 }],
    totalQuantity: 1,
  };
  const event = {
    action: "add",
    variantId: item.variantId,
    requestId: operation[2],
  };
  model.merge(accepted, event);
  assert.equal(view.items[0].quantity, 1);
  assert.equal(view.confirmed.totalQuantity, 1);
  const cue = view.cue;
  complete({ bag: accepted });
  await adding;
  model.merge(accepted, event);
  assert.equal(view.cue, cue);
  assert.equal(view.items[0].quantity, 1);
});

test("bag highlights only changed lines on resync, never an own acknowledgement", async () => {
  const line = (variantId, quantity, cents = 1000) => ({
    variantId, quantity, cents, available: true, pickedBy: { id: "me" },
  });
  const room = (revision, items) => ({
    id: "room", checkoutEnabled: false, checkout: null,
    bag: { revision, pricedAt: 1, items },
  });
  let view;
  let send;
  const model = createBag(
    () => new Promise((resolve, reject) => (send = { resolve, reject })),
    null,
    (next) => (view = next),
    () => {},
  );
  model.highlightMs = 20;
  model.setConnected(true);
  model.snapshot(room(1, [line("a", 3), line("b", 1)]), "me");
  assert.equal(view.changed, null);

  model.snapshot(room(1, [line("a", 3), line("b", 1)]), "me");
  assert.equal(view.changed, null, "an unchanged reconnect does not highlight");

  model.snapshot(room(2, [line("a", 4), line("b", 1, 1200)]), "me");
  assert.deepEqual([...view.changed.variantIds].sort(), ["a", "b"]);
  assert.equal(view.feedback, "Bag refreshed · 2 lines changed.");
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(view.changed, null, "the highlight clears");

  model.snapshot(room(3, [line("a", 4)]), "me");
  assert.equal(view.changed, null);
  assert.equal(view.feedback, "Bag refreshed · 1 removed.");
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(view.feedback, "", "a removal-only refresh message clears too");

  model.change("add", { ...line("a", 4), name: "Cap", variant: "Black" });
  send.resolve({ bag: { revision: 4, pricedAt: 1, items: [line("a", 5)] } });
  await new Promise((resolve) => setTimeout(resolve));
  assert.equal(view.changed, null, "an own acknowledgement does not highlight");
  assert.match(view.feedback, /^Added Cap/);
  model.snapshot(room(4, [line("a", 5)]), "me");
  assert.equal(view.feedback, "", "an unchanged resync clears a stale confirmation");
  assert.equal(view.changed, null, "an unchanged resync does not highlight");
});

test("checkout feedback survives lease snapshots but clears after a real reconnect", async () => {
  const storage = new Map();
  const previousStorage = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  Object.defineProperty(globalThis, "sessionStorage", {
    configurable: true,
    value: {
      getItem: (key) => (storage.has(key) ? storage.get(key) : null),
      setItem: (key, value) => storage.set(key, String(value)),
      removeItem: (key) => storage.delete(key),
    },
  });
  try {
    const bag = { revision: 1, pricedAt: 1, items: [{ variantId: "a", quantity: 1, cents: 1000, available: true, pickedBy: { id: "me" } }] };
    const room = (checkout) => ({ id: "room", checkoutEnabled: true, checkout, bag });
    let view;
    const model = createBag(
      () => new Promise(() => {}),
      async () => {
        throw Object.assign(new Error("A price changed. Review your bag."), { code: "CHECKOUT_REVIEW" });
      },
      (next) => (view = next),
      () => {},
    );
    model.setConnected(true);
    model.snapshot(room(null), "me");
    await model.startCheckout();
    assert.equal(view.feedback, "A price changed. Review your bag.");
    model.snapshot(room(null), "me");
    assert.equal(view.feedback, "A price changed. Review your bag.", "a lease snapshot keeps the fresh error");
    model.setConnected(false);
    model.setConnected(true);
    model.snapshot(room(null), "me");
    assert.equal(view.feedback, "", "the first snapshot after a reconnect clears it");
    assert.equal(view.changed, null);

    let reject;
    const timed = createBag(
      () => new Promise((_, no) => (reject = no)),
      null,
      (next) => (view = next),
      () => {},
    );
    timed.setConnected(true);
    timed.snapshot({ ...room(null), checkoutEnabled: false }, "me");
    timed.change("add", { ...bag.items[0], name: "Cap", variant: "Black" });
    assert.equal(view.items[0].quantity, 2, "an add made on this connection shows at once");
    timed.setConnected(false);
    reject(Object.assign(new Error("Couldn’t confirm that action."), { code: "COMMAND_TIMEOUT" }));
    await new Promise((resolve) => setTimeout(resolve));
    timed.setConnected(true);
    timed.snapshot({ ...room(null), checkoutEnabled: false }, "me");
    assert.ok(view.pending.has("a"), "an unanswered change stays pending across the outage");
    assert.equal(view.items[0].quantity, 1, "its effect is no longer guessed at, since the snapshot may include it");
  } finally {
    if (previousStorage) Object.defineProperty(globalThis, "sessionStorage", previousStorage);
    else delete globalThis.sessionStorage;
  }
});
