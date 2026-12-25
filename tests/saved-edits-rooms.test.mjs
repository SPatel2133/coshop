import assert from "node:assert/strict";
import { test } from "node:test";
import { catalog } from "../catalog.mjs";
import { api, delay, launch, socket } from "./support/rooms.mjs";
import { openTab, savedEdits, signIn, storage, until, wire } from "./support/browser.mjs";

const isEdit = ({ type }) => type === "bag_change";
const isAnswer = ({ type, bag }) =>
  type === "bag_changed" || (type === "command_ack" && bag);

function productItem(variantId, me) {
  const product = catalog.find(({ variants }) =>
    variants.some(({ id }) => id === variantId),
  );
  const { title, ...variant } = product.variants.find(({ id }) => id === variantId);
  return { ...variant, productId: product.id, variantId, name: product.name, variant: title, quantity: 0, pickedBy: { id: me } };
}

async function newRoom(t, base) {
  storage.items.clear();
  wire.reset();
  const maya = (await api(base, "/api/rooms", { name: "Maya", avatar: "sage" })).data;
  const path = "/api/rooms/" + maya.invite;
  signIn(base, maya);
  const quantities = async () => {
    const { room } = (await api(base, path + "/session", {}, maya.token)).data;
    return Object.fromEntries(room.bag.items.map((item) => [item.variantId, item.quantity]));
  };
  const add = (tab, variantId) => {
    tab.store.bag.change("add", productItem(variantId, maya.me));
  };
  const line = (tab, variantId) =>
    tab.state().bag.confirmed.items.find((item) => item.variantId === variantId);
  return { maya, path, quantities, add, line };
}

for (const worker of [false, true])
  test(
    `${worker ? "Cloudflare" : "Node"}: saved bag edits survive reloads, lost acknowledgements, a second tab and refusals`,
    { timeout: 90000 },
    async (t) => {
      const { base } = await launch(t, worker, { TEST_PORT: worker ? "14371" : "14370" });
      const settled = (tab) => until(() => !tab.state().bag.pending.size && !savedEdits().length, "saved edits to settle");

      await t.test("edits the server never received are sent after a reload, in order, with the same IDs", async (t) => {
        const { quantities, add, line } = await newRoom(t, base);
        const first = await openTab(t);
        add(first, "watch-1");
        await settled(first);
        wire.tried = [];
        wire.loseSent = isEdit;
        add(first, "bag-1");
        add(first, "audio-0");
        first.store.bag.change("remove", line(first, "watch-1"));
        const made = wire.tried.map(({ requestId, action, variantId }) => [requestId, action, variantId]);
        assert.deepEqual(made.map(([, ...edit]) => edit), [["add", "bag-1"], ["add", "audio-0"], ["remove", "watch-1"]]);
        assert.deepEqual(savedEdits().map(({ id }) => id), made.map(([id]) => id));
        assert.doesNotMatch(JSON.stringify(savedEdits()), /Backpack|Navy|token|invite/);
        assert.deepEqual(await quantities(), { "watch-1": 1 });
        first.close();

        wire.reset();
        const second = await openTab(t);
        await settled(second);
        assert.deepEqual(wire.tried.map(({ requestId, action, variantId }) => [requestId, action, variantId]), made);
        assert.deepEqual(wire.answered.map(({ requestId }) => requestId), made.map(([id]) => id));
        // A bag's revision is the event log position of its last edit.
        const positions = wire.answered.map(({ bag }) => bag.revision);
        assert.ok(positions.every((position, index) => !index || position > positions[index - 1]), "applied in order");
        assert.deepEqual(await quantities(), { "bag-1": 1, "audio-0": 1 });
        assert.equal(second.toasts.at(-1), "Sent 3 saved bag changes.");
        second.close();

        wire.reset();
        const third = await openTab(t);
        await delay(100);
        assert.equal(wire.tried.length, 0, "a settled edit is not sent again");
        assert.equal(third.state().bag.confirmed.totalQuantity, 2);
        third.close();
      });

      await t.test("an edit whose acknowledgement was lost is replayed without counting twice", async (t) => {
        const { quantities, add } = await newRoom(t, base);
        const first = await openTab(t);
        wire.loseReceived = isAnswer;
        add(first, "audio-1");
        while (!(await quantities())["audio-1"]) await delay(20);
        const [{ requestId }] = wire.tried;
        assert.equal(savedEdits().length, 1, "still saved, because no answer arrived");
        first.close();

        wire.reset();
        const second = await openTab(t);
        // The snapshot already counts it, so the page must not add a guess on top.
        assert.ok(second.state().bag.items.every(({ quantity }) => quantity === 1));
        await settled(second);
        assert.deepEqual(wire.tried.map((message) => message.requestId), [requestId]);
        assert.deepEqual(await quantities(), { "audio-1": 1 });
        assert.equal(second.toasts.at(-1), "Added Over-Ear Headphones · Black.");
        second.close();
      });

      await t.test("a dropped connection resends in place, without a reload", async (t) => {
        const { quantities, add } = await newRoom(t, base);
        const tab = await openTab(t);
        wire.loseSent = isEdit;
        add(tab, "audio-0");
        for (const ws of wire.sockets) ws.terminate();
        await until(() => !tab.state().online, "the connection to drop");
        assert.ok(tab.state().bag.pending.has("audio-0"));
        assert.deepEqual(tab.state().bag.items, [], "no guess while the outcome is unknown");
        wire.loseSent = () => false;
        await settled(tab);
        assert.equal(new Set(wire.tried.map(({ requestId }) => requestId)).size, 1);
        assert.deepEqual(await quantities(), { "audio-0": 1 });
        tab.close();
      });

      await t.test("two tabs replaying one saved edit add it once", async (t) => {
        const { quantities, add } = await newRoom(t, base);
        const closed = await openTab(t);
        wire.loseSent = isEdit;
        add(closed, "camera-0");
        closed.close();
        wire.reset();
        // Neither tab hears an answer, so both are certain to send it.
        wire.loseReceived = isAnswer;
        const tabs = await Promise.all([openTab(t), openTab(t)]);
        await until(() => wire.tried.length >= 2, "both tabs to send");
        assert.equal(new Set(wire.tried.map(({ requestId }) => requestId)).size, 1);
        wire.loseReceived = () => false;
        for (const ws of wire.sockets) ws.terminate();
        await Promise.all(tabs.map(settled));
        assert.deepEqual(await quantities(), { "camera-0": 1 });
        for (const tab of tabs) tab.close();
      });

      await t.test("switching to a tab that stayed connected sends what a closed tab left behind", async (t) => {
        const { quantities, add } = await newRoom(t, base);
        const [closing, open] = [await openTab(t), await openTab(t)];
        wire.loseSent = isEdit;
        add(closing, "bag-1");
        const [{ requestId }] = wire.tried;
        closing.close();
        wire.reset();
        const sockets = [...wire.sockets].filter((ws) => ws.readyState === ws.OPEN);
        window.dispatchEvent(new Event("focus"));
        await settled(open);
        assert.deepEqual(wire.tried.map((message) => message.requestId), [requestId]);
        assert.deepEqual(await quantities(), { "bag-1": 1 });
        assert.ok(sockets.some((ws) => ws.readyState === ws.OPEN), "without reconnecting");
        window.dispatchEvent(new Event("focus"));
        await delay(50);
        assert.equal(wire.tried.length, 1, "and only once");
        open.close();
      });

      await t.test("a refused edit stays refused when a copy of it arrives late", async (t) => {
        const { maya, path, quantities } = await newRoom(t, base);
        const sam = (await api(base, path + "/join", { name: "Sam", avatar: "rose" })).data;
        // Maya's page has given up on a quiet connection and opened another. The
        // room still has both, and data sent on the first can still arrive.
        const clients = [maya, maya, sam].map(({ token }) => socket(base, maya.invite, token));
        const [abandoned, current, friend] = clients;
        t.after(() => clients.forEach(({ ws }) => ws.terminate()));
        await Promise.all(clients.map(({ wait }) => wait(({ type }) => type === "state")));
        const send = ({ ws, wait }, action, fields = {}) => {
          const requestId = fields.requestId ?? crypto.randomUUID();
          ws.send(JSON.stringify({ type: "bag_change", action, variantId: "audio-0", ...fields, requestId }));
          return wait((message) => message.type === "command_ack" && message.requestId === requestId);
        };
        await send(current, "add");
        await send(friend, "add");
        const remove = { requestId: crypto.randomUUID(), expectedQuantity: 1 };
        const refused = await send(current, "remove", remove);
        assert.equal(refused.code, "BAG_CHANGED");
        // She lowers it by one instead, so the bag now matches the old request.
        assert.equal((await send(current, "decrease")).bag.totalQuantity, 1);
        assert.deepEqual(await send(abandoned, "remove", remove), refused);
        assert.deepEqual(await quantities(), { "audio-0": 1 });
      });

      await t.test("an edit the room refuses is dropped and explained", async (t) => {
        const { maya, path, quantities, add, line } = await newRoom(t, base);
        const sam = (await api(base, path + "/join", { name: "Sam", avatar: "rose" })).data;
        const peer = socket(base, maya.invite, sam.token);
        t.after(() => peer.ws.terminate());
        const first = await openTab(t);
        add(first, "audio-0");
        await settled(first);
        wire.loseSent = isEdit;
        first.store.bag.change("remove", line(first, "audio-0"));
        first.close();
        await peer.wait(({ type }) => type === "state");
        peer.ws.send(JSON.stringify({ type: "bag_change", requestId: crypto.randomUUID(), action: "add", variantId: "audio-0" }));
        await peer.wait(({ type }) => type === "command_ack");

        wire.reset();
        const second = await openTab(t);
        await settled(second);
        const told = "Couldn’t remove Over-Ear Headphones · Stone. The quantity changed. Review it before removing this item.";
        assert.equal(second.state().bag.feedback, told);
        assert.equal(second.toasts.at(-1), told);
        assert.deepEqual(await quantities(), { "audio-0": 2 });
        assert.equal(wire.tried.length, 1);
        add(second, "bag-0");
        await settled(second);
        assert.equal(second.state().bag.feedback, "Added Backpack · Navy.", "the next action clears the notice");
        second.close();
      });
    },
  );

test("an expired room clears its saved edits, on reload and while open", { timeout: 60000 }, async (t) => {
  const { base } = await launch(t, false, { TEST_PORT: "14372", ROOM_TTL_MS: "1800" });
  const { maya, add } = await newRoom(t, base);
  storage.setItem("coshop:bag-edit:another-room:me:1", JSON.stringify({ id: "1", action: "add", variantId: "bag-0", at: Date.now() }));
  const expired = ({ screen, title }) => screen === "status" && title === "This room has expired";
  const mine = () => savedEdits().filter(({ id }) => id !== "1");

  const first = await openTab(t);
  wire.loseSent = isEdit;
  add(first, "audio-0");
  first.close();
  assert.equal(mine().length, 1);
  await delay(2000);
  wire.reset();
  const second = await openTab(t, expired);
  assert.equal(mine().length, 0);
  assert.match(second.state().details, /1 unsent bag change was dropped\.$/);
  assert.equal(storage.getItem("coshop:session:" + maya.invite), null);
  assert.equal(savedEdits().length, 1, "another room's edit is left alone");
  second.close();

  const open = await newRoom(t, base);
  const tab = await openTab(t);
  wire.loseSent = isEdit;
  open.add(tab, "audio-0");
  assert.equal(savedEdits().length, 1);
  await until(() => expired(tab.state()), "the open room to expire");
  assert.equal(savedEdits().length, 0);
});

test("a shopper whose reconnect is limited stays in the room and keeps their unsent edit", { timeout: 30000 }, async (t) => {
  // Opening the page spends two. The first reconnect gets one more, and no further.
  const { base } = await launch(t, false, { TEST_PORT: "14373", JOIN_LIMIT_PER_10_MIN: "3" });
  const { add } = await newRoom(t, base);
  const tab = await openTab(t);
  wire.loseSent = isEdit;
  add(tab, "audio-0");
  for (const ws of wire.sockets) ws.terminate();
  await until(() => tab.toasts.some((toast) => /^Too many reconnects from this network\. Trying again in/.test(toast)), "the limit to be explained");
  assert.equal(tab.state().screen, "room");
  assert.equal(tab.state().online, false);
  assert.equal(savedEdits().length, 1);
  tab.close();
});
