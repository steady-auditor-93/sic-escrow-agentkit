// Offline tests for the SIC AgentKit core. Run: node --test test/
// No chain, no network, no third-party packages: the MCP peer is
// test/fake-mcp-server.mjs from this repo.

import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import {
  SicMcpClient,
  actionsForRole,
  buildMcpEnv,
  buildToolArgs,
  formatBaseUnits,
  mapTools,
  parseUsdcToBaseUnits,
  precheckPostTask,
  redactEnv,
} from "../src/core.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const fakeServer = join(here, "fake-mcp-server.mjs");

test("parseUsdcToBaseUnits is exact and rejects junk", () => {
  assert.equal(parseUsdcToBaseUnits("5"), 5000000n);
  assert.equal(parseUsdcToBaseUnits("2.50"), 2500000n);
  assert.equal(parseUsdcToBaseUnits("0.000001"), 1n);
  assert.equal(parseUsdcToBaseUnits("100"), 100000000n);
  assert.throws(() => parseUsdcToBaseUnits("1.0000001"), /invalid USDC amount/);
  assert.throws(() => parseUsdcToBaseUnits("-5"), /invalid USDC amount/);
  assert.throws(() => parseUsdcToBaseUnits("1e3"), /invalid USDC amount/);
  assert.throws(() => parseUsdcToBaseUnits(5), /decimal string/);
});

test("formatBaseUnits round-trips", () => {
  assert.equal(formatBaseUnits(4975000n), "4.975000");
  assert.equal(formatBaseUnits(0n), "0.000000");
  assert.equal(parseUsdcToBaseUnits(formatBaseUnits(123456789n)), 123456789n);
});

test("role boundaries: worker never gets accept, only arbiter resolves", () => {
  const worker = actionsForRole("worker");
  assert.ok(!worker.includes("acceptTask"));
  assert.ok(!worker.includes("postTask"));
  assert.ok(!worker.includes("resolveDispute"));
  assert.ok(worker.includes("claimTask") && worker.includes("submitResult"));

  const poster = actionsForRole("poster");
  assert.ok(poster.includes("postTask") && poster.includes("acceptTask"));
  assert.ok(!poster.includes("claimTask") && !poster.includes("resolveDispute"));

  const arbiter = actionsForRole("arbiter");
  assert.deepEqual(arbiter.filter((a) => a === "resolveDispute"), ["resolveDispute"]);

  assert.deepEqual(actionsForRole("readonly"), ["config", "quote", "listTasks", "readTask", "previewResolve"]);
  assert.throws(() => actionsForRole("superuser"), /unknown role/);
});

test("precheckPostTask enforces cap before transport", () => {
  assert.equal(precheckPostTask({ amountUsdc: "5", maxTaskUsdc: "5" }).amountBaseUnits, 5000000n);
  assert.throws(() => precheckPostTask({ amountUsdc: "5.000001", maxTaskUsdc: "5" }), /exceeds client cap/);
  assert.throws(() => precheckPostTask({ amountUsdc: "0" }), /greater than 0/);
  assert.throws(() => precheckPostTask({ amountUsdc: "1", deadlineInSeconds: 0 }), /positive integer/);
});

test("buildMcpEnv gates mainnet and writes; redactEnv hides the key", () => {
  const ro = buildMcpEnv({});
  assert.equal(ro.SIC_MCP_ALLOW_WRITES, "false");
  assert.equal(ro.SIC_MAINNET, undefined);
  assert.equal(ro.SIC_PRIVATE_KEY, undefined);

  assert.throws(() => buildMcpEnv({ chainId: 8453 }), /mainnet.*refused/i);
  assert.equal(buildMcpEnv({ chainId: 8453, allowMainnet: true }).SIC_MAINNET, "true");
  assert.throws(() => buildMcpEnv({ allowWrites: true }), /requires a privateKey/);

  const w = buildMcpEnv({ allowWrites: true, privateKey: "0xsecret" });
  assert.equal(w.SIC_MCP_ALLOW_WRITES, "true");
  assert.equal(redactEnv(w).SIC_PRIVATE_KEY, "<redacted>");
  assert.equal(w.SIC_PRIVATE_KEY, "0xsecret"); // original untouched
});

test("mapTools maps logical actions and fails loudly on gaps", () => {
  const discovered = [
    { name: "sic_config" },
    { name: "sic_quote" },
    { name: "sic_list_tasks" },
    { name: "sic_read_task" },
    { name: "sic_preview_resolve" },
    { name: "sic_resolve" }, // short name must satisfy resolveDispute
  ];
  const m = mapTools(discovered, ["config", "resolveDispute"]);
  assert.equal(m.get("resolveDispute").name, "sic_resolve");
  assert.throws(() => mapTools(discovered, ["postTask"]), /missing tools for: postTask/);
});

test("buildToolArgs filters to declared fields and converts amounts", () => {
  const tool = { name: "sic_post_task", inputSchema: { properties: { amount: {}, spec: {}, inSeconds: {} } } };
  const args = buildToolArgs(tool, { amountUsdc: "2.5", spec: "hello", inSeconds: 3600, taskId: "9", junk: 1 });
  assert.deepEqual(args, { amount: "2500000", spec: "hello", inSeconds: 3600 });

  const toolUsdc = { name: "x", inputSchema: { properties: { amountUsdc: {} } } };
  assert.deepEqual(buildToolArgs(toolUsdc, { amountUsdc: "2.5" }), { amountUsdc: "2.5" });
});

async function withClient(env, fn) {
  const client = new SicMcpClient({ command: process.execPath, args: [fakeServer], env });
  try {
    await client.start();
    return await fn(client);
  } finally {
    await client.stop();
  }
}

test("MCP client: full poster/worker lifecycle against the fake server", async () => {
  await withClient({ SIC_MCP_ALLOW_WRITES: "true", SIC_MCP_MAX_TASK_USDC: "5" }, async (client) => {
    client.mapActions();
    const cfg = JSON.parse(await client.call("config"));
    assert.equal(cfg.feeBps, 50);

    const quote = JSON.parse(await client.call("quote", { amountUsdc: "5" }));
    assert.equal(quote.fee, "25000"); // 0.025 USDC
    assert.equal(quote.workerNet, "4975000");

    const posted = JSON.parse(await client.call("postTask", { amountUsdc: "5", spec: "summarize", inSeconds: 86400 }));
    assert.equal(posted.status, "Open");

    await client.call("claimTask", { taskId: posted.taskId });
    const submitted = JSON.parse(await client.call("submitResult", { taskId: posted.taskId, result: "done" }));
    assert.equal(submitted.status, "Submitted");

    const accepted = JSON.parse(await client.call("acceptTask", { taskId: posted.taskId }));
    assert.equal(accepted.status, "Accepted");
    assert.equal(accepted.workerNet, "4975000");
    assert.equal(accepted.fee, "25000");
  });
});

test("MCP client: dry-run server returns previews, role map restricts actions", async () => {
  await withClient({ SIC_MCP_ALLOW_WRITES: "false" }, async (client) => {
    client.mapActions(actionsForRole("poster"));
    const preview = JSON.parse(await client.call("postTask", { amountUsdc: "5", spec: "x", inSeconds: 60 }));
    assert.equal(preview.dryRun, true);
    await assert.rejects(() => client.call("claimTask", { taskId: "1" }), /not mapped/);
  });
});
