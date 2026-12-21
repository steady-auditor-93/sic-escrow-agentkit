// Two-agent SIC settlement demo against a local Anvil chain.
//
// Flow: poster quotes and posts a 5 USDC task, worker claims and submits,
// poster accepts; the script asserts the exact settlement split
// (worker +4.975, treasury +0.025, escrow 0) by reading balances back
// through the MCP tools and the chain.
//
// Prerequisites (run once, see README):
//   - Foundry (anvil, forge) on PATH
//   - upstream sic-escrow checked out at the pinned commit, contracts built
//     (`make deps && forge build`), MockUSDC + SICEscrow deployed with the
//     upstream DeployLocal script
//   - env: SIC_RPC_URL (default http://127.0.0.1:18545),
//     SIC_ESCROW_ADDRESS, SIC_USDC_ADDRESS from the deploy log,
//     POSTER_PRIVATE_KEY / WORKER_PRIVATE_KEY (public Anvil dev keys only)
//
// Safety: refuses to run unless the RPC reports chain id 31337. The Anvil
// development keys are public test keys; never reuse them with real funds.

import { SicMcpClient, buildMcpEnv, formatBaseUnits } from "../src/core.mjs";

const RPC_URL = process.env.SIC_RPC_URL ?? "http://127.0.0.1:18545";
const ESCROW = process.env.SIC_ESCROW_ADDRESS;
const USDC = process.env.SIC_USDC_ADDRESS;
const POSTER_KEY = process.env.POSTER_PRIVATE_KEY;
const WORKER_KEY = process.env.WORKER_PRIVATE_KEY;

function fail(msg) {
  console.error(`demo failed: ${msg}`);
  process.exit(1);
}

async function rpc(method, params = []) {
  const res = await fetch(RPC_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const body = await res.json();
  if (body.error) throw new Error(`${method}: ${body.error.message}`);
  return body.result;
}

async function usdcBalance(address) {
  const data = "0x70a08231" + address.replace(/^0x/, "").padStart(64, "0");
  const out = await rpc("eth_call", [{ to: USDC, data }, "latest"]);
  return BigInt(out);
}

async function makeAgent(role, privateKey) {
  const env = buildMcpEnv({
    rpcUrl: RPC_URL,
    escrowAddress: ESCROW,
    usdcAddress: USDC,
    allowWrites: true,
    maxTaskUsdc: "5",
    allowMainnet: false,
    privateKey,
    chainId: 31337,
  });
  const client = new SicMcpClient({ env });
  await client.start();
  client.mapActions();
  console.log(`${role} agent up`);
  return client;
}

async function main() {
  if (!ESCROW || !USDC) fail("set SIC_ESCROW_ADDRESS and SIC_USDC_ADDRESS from the DeployLocal log");
  if (!POSTER_KEY || !WORKER_KEY) fail("set POSTER_PRIVATE_KEY and WORKER_PRIVATE_KEY (Anvil dev keys)");
  if (!process.env.POSTER_ADDRESS || !process.env.WORKER_ADDRESS || !process.env.TREASURY_ADDRESS) {
    fail("set POSTER_ADDRESS, WORKER_ADDRESS, TREASURY_ADDRESS for balance assertions");
  }

  const chainId = Number(BigInt(await rpc("eth_chainId")));
  if (chainId !== 31337) fail(`refusing to run on chain id ${chainId}; local Anvil (31337) only`);

  const poster = await makeAgent("poster", POSTER_KEY);
  const worker = await makeAgent("worker", WORKER_KEY);

  const before = {
    poster: await usdcBalance(process.env.POSTER_ADDRESS),
    worker: await usdcBalance(process.env.WORKER_ADDRESS),
    treasury: await usdcBalance(process.env.TREASURY_ADDRESS),
    escrow: await usdcBalance(ESCROW),
  };

  const quote = JSON.parse(await poster.call("quote", { amountUsdc: "5" }));
  console.log(`quote 5 USDC: fee=${formatBaseUnits(quote.fee)} workerNet=${formatBaseUnits(quote.workerNet)}`);

  const posted = JSON.parse(
    await poster.call("postTask", { amountUsdc: "5", spec: "Summarize the SIC escrow lifecycle", inSeconds: 86400 }),
  );
  const taskId = posted.taskId;
  console.log(`poster posted taskId=${taskId} (escrow holds ${formatBaseUnits(await usdcBalance(ESCROW))} USDC)`);

  await worker.call("claimTask", { taskId });
  console.log(`worker claimed taskId=${taskId}`);
  await worker.call("submitResult", { taskId, result: "Summary delivered." });
  console.log(`worker submitted taskId=${taskId}`);

  const read = JSON.parse(await poster.call("readTask", { taskId }));
  console.log(`poster reads taskId=${taskId} status=${read.status}`);
  if (read.status !== "Submitted") fail(`expected Submitted, got ${read.status}`);

  await poster.call("acceptTask", { taskId });
  const final = JSON.parse(await poster.call("readTask", { taskId }));
  console.log(`final read: task ${taskId} status=${final.status}`);

  const after = {
    poster: await usdcBalance(process.env.POSTER_ADDRESS),
    worker: await usdcBalance(process.env.WORKER_ADDRESS),
    treasury: await usdcBalance(process.env.TREASURY_ADDRESS),
    escrow: await usdcBalance(ESCROW),
  };
  const d = (k) => after[k] - before[k];
  console.log(`Poster   delta ${formatBaseUnits(d("poster"))} USDC`);
  console.log(`Worker   delta +${formatBaseUnits(d("worker"))} USDC`);
  console.log(`Treasury delta +${formatBaseUnits(d("treasury"))} USDC`);
  console.log(`Escrow   balance ${formatBaseUnits(after.escrow)} USDC`);

  const checks = [
    [final.status === "Accepted", "task Accepted"],
    [d("poster") === -5000000n, "poster -5.000000"],
    [d("worker") === 4975000n, "worker +4.975000"],
    [d("treasury") === 25000n, "treasury +0.025000"],
    [after.escrow === before.escrow, "escrow back to starting balance"],
  ];
  for (const [ok, label] of checks) {
    console.log(`${ok ? "PASS" : "FAIL"} ${label}`);
    if (!ok) fail(label);
  }
  console.log("All settlement assertions PASS.");

  await poster.stop();
  await worker.stop();
}

main().catch((e) => fail(e.message));
