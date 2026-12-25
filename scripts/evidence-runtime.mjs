import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const root = fileURLToPath(new URL("../", import.meta.url));
const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();

export function provenance() {
  return {
    commit: git("rev-parse", "HEAD"),
    dirty: Boolean(git("status", "--porcelain")),
    node: process.version,
    platform: process.platform + "-" + process.arch,
    startedAt: new Date().toISOString(),
  };
}

export async function temporary(prefix) {
  return mkdtemp(join(tmpdir(), "coshop-" + prefix + "-"));
}

export async function withRuntime(run, options = {}) {
  const directory = await temporary("state");
  const env = {
    ...process.env,
    HOST: "127.0.0.1",
    PORT: "0",
    DATA_DIR: directory,
    INVITE_SIGNING_SECRET: crypto.randomUUID() + crypto.randomUUID(),
    PUBLIC_ORIGIN: "",
    SHOPIFY_STORE_DOMAIN: "",
    SHOPIFY_STOREFRONT_TOKEN: "",
    SHOPIFY_WEBHOOK_SECRET: "",
    CREATE_LIMIT_PER_HOUR: "100",
    JOIN_LIMIT_PER_10_MIN: "1000",
    ROOM_TTL_MS: "86400000",
    HEARTBEAT_INTERVAL_MS: "20000",
    HEARTBEAT_TIMEOUT_MS: "65000",
    ...options.env,
  };
  const child = spawn(process.execPath, [...(options.nodeArgs || []), "server.mjs"], {
    cwd: root,
    env,
    stdio: ["ignore", "pipe", "ignore"],
    windowsHide: true,
  });
  const exited = new Promise((resolve) => {
    child.once("exit", resolve);
    child.once("error", resolve);
  });
  child.stdout.setEncoding("utf8");
  let timer;
  try {
    const port = await Promise.race([
      new Promise((resolve) => {
        let output = "";
        child.stdout.on("data", (chunk) => {
          output += chunk;
          const ready = output.match(/coshop: http:\/\/localhost:(\d+)/);
          if (ready) resolve(ready[1]);
        });
      }),
      exited.then(() => { throw new Error("Local room runtime exited during startup."); }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("Local runtime startup timed out.")), 10000);
      }),
    ]);
    clearTimeout(timer);
    return await run("http://127.0.0.1:" + port, child.pid);
  } finally {
    clearTimeout(timer);
    child.kill();
    await exited;
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function freePort() {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  server.close();
  await once(server, "close");
  return port;
}

// The local Cloudflare runtime: `wrangler dev` with real Durable Objects, and
// its storage in a directory that is deleted afterwards. `run` can also crash it
// and start it again on the same storage.
export async function withWorker(run, vars = {}) {
  if (!existsSync(join(root, "dist/client/index.html")))
    await nodeCommand(["scripts/build.mjs", "--assets-only"]);
  const directory = await temporary("worker");
  const port = await freePort();
  const base = "http://127.0.0.1:" + port;
  const bindings = {
    INVITE_SIGNING_SECRET: crypto.randomUUID() + crypto.randomUUID(),
    ...vars,
  };
  let child;
  let exited;
  async function start() {
    child = spawn(
      process.execPath,
      [
        "node_modules/wrangler/bin/wrangler.js", "dev",
        "--ip", "127.0.0.1", "--port", String(port),
        "--inspector-port", String(await freePort()),
        "--persist-to", directory,
        ...Object.entries(bindings).flatMap(([key, value]) => ["--var", key + ":" + value]),
      ],
      {
        cwd: root,
        env: { ...process.env, WRANGLER_SEND_METRICS: "false", WRANGLER_REGISTRY_PATH: join(directory, "registry") },
        stdio: "ignore",
        // Its own process group, so a crash takes the whole runtime down at once.
        detached: true,
      },
    );
    exited = once(child, "exit");
    for (let attempt = 0; ; attempt++) {
      if (child.exitCode !== null) throw new Error("Local Worker exited during startup.");
      if ((await fetch(base + "/api/version").catch(() => null))?.ok) break;
      if (attempt === 100) throw new Error("Local Worker startup timed out.");
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
  // No shutdown code runs. What was on disk at that moment is what is left.
  async function crash() {
    process.kill(-child.pid, "SIGKILL");
    await exited;
  }
  const interrupted = () => process.exit(130);
  const leaving = () => child.exitCode === null && child.signalCode === null && child.kill();
  process.once("SIGINT", interrupted).once("exit", leaving);
  try {
    await start();
    return await run(base, child.pid, { crash, start, storage: join(directory, "v3/do/coshop-RoomObject") });
  } finally {
    process.off("SIGINT", interrupted).off("exit", leaving);
    child.kill();
    await exited;
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  }
}

export async function nodeCommand(args, env = process.env) {
  const child = spawn(process.execPath, args, { cwd: root, env, stdio: "inherit" });
  return (await once(child, "exit"))[0] ?? 1;
}

export async function roomRequest(base, path, body, token) {
  const response = await fetch(base + path, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      ...(token ? { Authorization: "Bearer " + token } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(2000),
  });
  return { status: response.status, data: await response.json(), headers: response.headers };
}
