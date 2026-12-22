import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const script = fileURLToPath(new URL("../scripts/load-test.mjs", import.meta.url));

test("the load test runs small, checks every bag and reports sync times", { timeout: 30000 }, async () => {
  const { stdout } = await run(process.execPath, [
    script, "--runtime", "node", "--rooms", "3", "--shoppers", "3", "--seconds", "2", "--every", "300",
  ]);
  const report = JSON.parse(stdout);
  assert.equal(report.passed, true);
  assert.equal(report.edits.sent, 3 * 3 * 6);
  assert.equal(report.roomsWithTheSameBag, "3 of 3");
  assert.deepEqual(report.errors, {});
  if (process.platform === "win32") assert.equal(report.serverCpuMsPerEdit, null);
  else assert.ok(report.serverCpuMsPerEdit > 0);
  const { p50Ms, p95Ms, p99Ms, maxMs } = report.sync;
  assert.ok(0 < p50Ms && p50Ms <= p95Ms && p95Ms <= p99Ms && p99Ms <= maxMs);
});

test("the load test takes no address and refuses unsafe settings", async () => {
  await assert.rejects(run(process.execPath, [script, "https://example.com"]), /Unexpected argument/);
  await assert.rejects(run(process.execPath, [script, "--every", "100"]), /--every must be a whole number from 300/);
  await assert.rejects(run(process.execPath, [script, "--runtime", "production"]), /worker or node/);
});
