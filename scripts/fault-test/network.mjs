// A network with delay that fails the way TCP does. Data on one connection never
// reorders, repeats or loses its middle. What happens instead: a connection dies
// and the end of its data is lost, or it goes quiet. Then its data may land late,
// even after the page has given up on it and connected again, or never.
import { once } from "node:events";
import { connect, createServer } from "node:net";
import { delay, now } from "./shared.mjs";

export async function unreliable(port, random) {
  const counts = { "cut off": 0, "answers lost": 0, "delivered late": 0, stalled: 0, "went silent": 0 };
  // What the room answered to edits that landed after the page had moved on.
  const late = [];
  const between = (least, most) => least + random() * (most - least);
  const underway = new Set();
  let faulty = true;

  const server = createServer(async (page) => {
    const room = connect(port, "127.0.0.1");
    // While these are lists, data waits in them instead of moving.
    let up = null;
    let down = null;
    let dead = false;
    // Data is on its way for a while, and is lost if the connection dies first.
    const lag = between(10, 120);
    const later = (deliver) => setTimeout(deliver, lag);
    page.on("error", () => {});
    room.on("error", () => page.destroy());
    // Compressed answers couldn't be read below, so the page's offer is dropped.
    const plain = (data) =>
      data.includes("Sec-WebSocket-Extensions") ? Buffer.from(data.toString("latin1").replace(/Sec-WebSocket-Extensions:.*\r\n/, ""), "latin1") : data;
    page.on("data", (data) => later(() => (up ? up.push(data) : room.destroyed || room.write(plain(data)))));
    room.on("data", (data) => later(() => (down ? down.push(data) : page.destroyed || page.write(data))));
    page.on("close", () => later(() => up || room.destroy()));
    room.on("close", () => later(() => page.destroy()));

    // A page takes a while to notice that a quiet connection is dead.
    const faults = [
      [0.25, async () => {
        counts["cut off"]++;
        page.destroy();
        room.destroy();
      }],
      // The room hears the shopper, but its answers never get back.
      [0.2, async () => {
        counts["answers lost"]++;
        down = [];
        await delay(between(300, 3000));
        page.destroy();
        room.destroy();
      }],
      [0.25, async () => {
        up = [];
        down = [];
        await delay(between(300, 3000));
        page.destroy();
        await delay(between(100, 6000));
        if (room.destroyed) return;
        if (up.length) counts["delivered late"]++;
        down = [];
        for (const data of up) room.write(data);
        await delay(400);
        const text = Buffer.concat(down).toString("latin1");
        for (const [, id, ok] of text.matchAll(/"type":"command_ack","requestId":"([^"]+)","ok":(true|false)/g))
          late.push({ at: now(), kind: "answered late", id, ok: ok === "true" });
        room.destroy();
      }],
      // Longer than the client waits before sending an edit again.
      [0.15, async () => {
        counts.stalled++;
        up = [];
        down = [];
        await delay(between(3200, 5000));
        for (const data of up) room.destroyed || room.write(data);
        for (const data of down) page.destroyed || page.write(data);
        up = down = null;
      }],
      // Nothing moves again and neither side is told, as when a phone changes
      // networks. The page has to work it out from missing heartbeats.
      [0.15, async () => {
        counts["went silent"]++;
        up = [];
        down = [];
        dead = true;
        await delay(8000);
      }],
    ];

    // Only the live connection is unreliable. Page loads are left alone.
    const [first] = await once(page, "data").catch(() => [""]);
    if (!/^GET \S+\/socket /.test(first.toString("latin1", 0, 400))) return;
    while (!dead) {
      await delay(-Math.log(1 - random()) * 3000);
      if (!faulty || page.destroyed) return;
      let chance = random();
      const fault = faults.find(([share]) => (chance -= share) < 0)[1]();
      underway.add(fault);
      await fault;
      underway.delete(fault);
    }
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    base: "http://127.0.0.1:" + server.address().port,
    counts,
    late,
    // Resolves once every fault that had already begun has run its course.
    heal() {
      faulty = false;
      return Promise.all(underway);
    },
    close: () => server.close(),
  };
}
