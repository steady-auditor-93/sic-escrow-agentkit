// Fake sic-escrow-mcp stdio server for offline tests.
// Speaks newline-delimited JSON-RPC 2.0: initialize, tools/list, tools/call.
// In-memory task store; mirrors the real server's shapes (amounts in base
// units unless the field is amountUsdc, 50 bps fee, dry-run when writes off).
// This file is test infrastructure for this repo only; it never touches a chain.

import readline from "node:readline";

const TOOLS = [
  { name: "sic_config", inputSchema: { type: "object", properties: {} } },
  { name: "sic_quote", inputSchema: { type: "object", properties: { amount: { type: "string" } } } },
  { name: "sic_list_tasks", inputSchema: { type: "object", properties: { limit: { type: "number" }, offset: { type: "number" } } } },
  { name: "sic_read_task", inputSchema: { type: "object", properties: { taskId: { type: "string" } } } },
  { name: "sic_preview_resolve", inputSchema: { type: "object", properties: { taskId: { type: "string" }, workerShareBps: { type: "number" } } } },
  { name: "sic_post_task", inputSchema: { type: "object", properties: { amount: { type: "string" }, spec: { type: "string" }, inSeconds: { type: "number" } } } },
  { name: "sic_assign_worker", inputSchema: { type: "object", properties: { taskId: { type: "string" }, worker: { type: "string" } } } },
  { name: "sic_claim_task", inputSchema: { type: "object", properties: { taskId: { type: "string" } } } },
  { name: "sic_submit_result", inputSchema: { type: "object", properties: { taskId: { type: "string" }, result: { type: "string" } } } },
  { name: "sic_accept_task", inputSchema: { type: "object", properties: { taskId: { type: "string" } } } },
  { name: "sic_finalize_task", inputSchema: { type: "object", properties: { taskId: { type: "string" } } } },
  { name: "sic_cancel_task", inputSchema: { type: "object", properties: { taskId: { type: "string" } } } },
  { name: "sic_refund_task", inputSchema: { type: "object", properties: { taskId: { type: "string" } } } },
  { name: "sic_dispute_task", inputSchema: { type: "object", properties: { taskId: { type: "string" } } } },
  { name: "sic_resolve", inputSchema: { type: "object", properties: { taskId: { type: "string" }, workerShareBps: { type: "number" } } } },
];

const writesEnabled = process.env.SIC_MCP_ALLOW_WRITES === "true";
const maxTask = BigInt(Math.round(Number(process.env.SIC_MCP_MAX_TASK_USDC ?? "5") * 1e6));
const tasks = new Map();
let nextId = 1;

const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\n");
const text = (s, isError = false) => ({ content: [{ type: "text", text: s }], isError });

function callTool(name, args = {}) {
  switch (name) {
    case "sic_config":
      return text(JSON.stringify({ chainId: 31337, feeBps: 50, writesEnabled, signer: writesEnabled ? "0xfake" : null }));
    case "sic_quote": {
      const amount = BigInt(args.amount ?? "0");
      const fee = (amount * 50n) / 10000n;
      return text(JSON.stringify({ amount: amount.toString(), fee: fee.toString(), workerNet: (amount - fee).toString() }));
    }
    case "sic_list_tasks":
      return text(JSON.stringify([...tasks.values()]));
    case "sic_read_task": {
      const t = tasks.get(String(args.taskId));
      return t ? text(JSON.stringify(t)) : text(`task ${args.taskId} not found`, true);
    }
    case "sic_preview_resolve": {
      const t = tasks.get(String(args.taskId));
      if (!t) return text("task not found", true);
      const gross = (BigInt(t.amount) * BigInt(args.workerShareBps ?? 0)) / 10000n;
      const fee = (gross * 50n) / 10000n;
      return text(JSON.stringify({ workerGross: gross.toString(), fee: fee.toString(), workerNet: (gross - fee).toString() }));
    }
    case "sic_post_task": {
      const amount = BigInt(args.amount ?? "0");
      if (amount > maxTask) return text("amount exceeds SIC_MCP_MAX_TASK_USDC", true);
      if (!writesEnabled) return text(JSON.stringify({ dryRun: true, wouldPost: { amount: amount.toString() } }));
      const id = String(nextId++);
      tasks.set(id, { taskId: id, status: "Open", amount: amount.toString(), spec: args.spec ?? "" });
      return text(JSON.stringify({ taskId: id, status: "Open" }));
    }
    case "sic_assign_worker":
    case "sic_claim_task": {
      const t = tasks.get(String(args.taskId));
      if (!t) return text("task not found", true);
      t.status = "Assigned";
      return text(JSON.stringify(t));
    }
    case "sic_submit_result": {
      const t = tasks.get(String(args.taskId));
      if (!t) return text("task not found", true);
      t.status = "Submitted";
      return text(JSON.stringify(t));
    }
    case "sic_accept_task":
    case "sic_finalize_task": {
      const t = tasks.get(String(args.taskId));
      if (!t) return text("task not found", true);
      t.status = "Accepted";
      const fee = (BigInt(t.amount) * 50n) / 10000n;
      return text(JSON.stringify({ ...t, fee: fee.toString(), workerNet: (BigInt(t.amount) - fee).toString() }));
    }
    case "sic_cancel_task": {
      const t = tasks.get(String(args.taskId));
      if (!t) return text("task not found", true);
      t.status = "Cancelled";
      return text(JSON.stringify(t));
    }
    case "sic_refund_task": {
      const t = tasks.get(String(args.taskId));
      if (!t) return text("task not found", true);
      t.status = "Refunded";
      return text(JSON.stringify(t));
    }
    case "sic_dispute_task": {
      const t = tasks.get(String(args.taskId));
      if (!t) return text("task not found", true);
      t.status = "Disputed";
      return text(JSON.stringify(t));
    }
    case "sic_resolve": {
      const t = tasks.get(String(args.taskId));
      if (!t) return text("task not found", true);
      t.status = "Resolved";
      return text(JSON.stringify(t));
    }
    default:
      return text(`unknown tool ${name}`, true);
  }
}

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "fake-sic-escrow-mcp", version: "0.0.0" } } });
  } else if (msg.method === "tools/list") {
    send({ jsonrpc: "2.0", id: msg.id, result: { tools: TOOLS } });
  } else if (msg.method === "tools/call") {
    send({ jsonrpc: "2.0", id: msg.id, result: callTool(msg.params?.name, msg.params?.arguments ?? {}) });
  } else if (msg.id !== undefined) {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `method not found: ${msg.method}` } });
  }
});
