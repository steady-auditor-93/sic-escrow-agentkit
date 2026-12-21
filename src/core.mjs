// sic-escrow-agentkit core: dependency-free logic shared by the AgentKit
// action provider, the offline tests, and the Anvil demo.
//
// Design notes:
// - The MCP tool surface is discovered at runtime (tools/list) and logical
//   actions are mapped onto discovered names, so upstream renames fail loudly
//   instead of silently calling the wrong tool.
// - All money math is BigInt base units (USDC = 6 decimals). Decimal strings
//   are parsed exactly; floats never touch amounts.
// - Safety defaults mirror the upstream server: writes off unless explicitly
//   enabled, a client-side per-task cap pre-check, and a hard mainnet gate.

import { spawn } from "node:child_process";

export const USDC_DECIMALS = 6;
export const BASE_MAINNET_CHAIN_ID = 8453;
export const LOCAL_CHAIN_IDS = [31337, 1337];
export const BASE_SEPOLIA_CHAIN_ID = 84532;

// Logical action -> candidate MCP tool names, in preference order.
export const TOOL_CANDIDATES = {
  config: ["sic_config"],
  quote: ["sic_quote"],
  listTasks: ["sic_list_tasks"],
  readTask: ["sic_read_task", "sic_read"],
  previewResolve: ["sic_preview_resolve"],
  postTask: ["sic_post_task"],
  assignWorker: ["sic_assign_worker"],
  claimTask: ["sic_claim_task", "sic_claim"],
  submitResult: ["sic_submit_result", "sic_submit"],
  acceptTask: ["sic_accept_task", "sic_accept"],
  finalizeTask: ["sic_finalize_task", "sic_finalize"],
  cancelTask: ["sic_cancel_task", "sic_cancel"],
  refundTask: ["sic_refund_task", "sic_refund"],
  disputeTask: ["sic_dispute_task", "sic_dispute"],
  resolveDispute: ["sic_resolve_dispute", "sic_resolve"],
};

export const READ_ACTIONS = ["config", "quote", "listTasks", "readTask", "previewResolve"];

// Role -> logical actions exposed. A worker never receives accept/finalize;
// only the arbiter role receives resolveDispute.
export const ROLE_ACTIONS = {
  readonly: [...READ_ACTIONS],
  poster: [...READ_ACTIONS, "postTask", "assignWorker", "acceptTask", "finalizeTask", "cancelTask", "refundTask", "disputeTask"],
  worker: [...READ_ACTIONS, "claimTask", "submitResult", "disputeTask"],
  arbiter: [...READ_ACTIONS, "resolveDispute"],
  all: Object.keys(TOOL_CANDIDATES),
};

export function actionsForRole(role) {
  const actions = ROLE_ACTIONS[role];
  if (!actions) throw new Error(`unknown role: ${role} (expected ${Object.keys(ROLE_ACTIONS).join(", ")})`);
  return [...actions];
}

/** Parse a decimal USDC string ("5", "5.25") into BigInt base units. */
export function parseUsdcToBaseUnits(amountUsdc) {
  if (typeof amountUsdc !== "string") throw new Error("amountUsdc must be a decimal string");
  const m = /^(\d+)(?:\.(\d{1,6}))?$/.exec(amountUsdc.trim());
  if (!m) throw new Error(`invalid USDC amount: ${JSON.stringify(amountUsdc)} (max 6 decimal places)`);
  const whole = BigInt(m[1]) * 10n ** BigInt(USDC_DECIMALS);
  const frac = BigInt((m[2] ?? "").padEnd(USDC_DECIMALS, "0") || "0");
  return whole + frac;
}

/** Format BigInt base units as a decimal USDC string. */
export function formatBaseUnits(baseUnits) {
  const v = BigInt(baseUnits);
  const whole = v / 10n ** BigInt(USDC_DECIMALS);
  const frac = (v % 10n ** BigInt(USDC_DECIMALS)).toString().padStart(USDC_DECIMALS, "0");
  return `${whole}.${frac}`;
}

/**
 * Client-side pre-check for postTask. Runs before any MCP transport call so an
 * over-cap or malformed post never reaches the server (the server enforces
 * its own cap too; this is defense in depth, not a replacement).
 */
export function precheckPostTask({ amountUsdc, maxTaskUsdc = "5", deadlineInSeconds }) {
  const amount = parseUsdcToBaseUnits(amountUsdc);
  if (amount <= 0n) throw new Error("amountUsdc must be greater than 0");
  const cap = parseUsdcToBaseUnits(String(maxTaskUsdc));
  if (amount > cap) {
    throw new Error(`amountUsdc ${amountUsdc} exceeds client cap ${maxTaskUsdc} USDC; refusing before transport`);
  }
  if (deadlineInSeconds !== undefined) {
    if (!Number.isInteger(deadlineInSeconds) || deadlineInSeconds <= 0) {
      throw new Error("deadlineInSeconds must be a positive integer");
    }
  }
  return { amountBaseUnits: amount };
}

/**
 * Build the environment for the sic-escrow-mcp child process.
 * The private key is passed only through the child env, never logged and
 * never included in returned objects that get stringified for display.
 */
export function buildMcpEnv(config = {}) {
  const {
    rpcUrl = "https://mainnet.base.org",
    escrowAddress = "0x6a156bb17046cb941b79ac7691b242163f98a472",
    usdcAddress = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    allowWrites = false,
    maxTaskUsdc = "5",
    allowMainnet = false,
    privateKey = undefined,
    chainId = undefined,
  } = config;

  if (chainId !== undefined && Number(chainId) === BASE_MAINNET_CHAIN_ID && !allowMainnet) {
    throw new Error("Base mainnet (8453) refused: pass allowMainnet: true to opt in explicitly");
  }
  if (allowWrites && !privateKey) {
    throw new Error("allowWrites requires a privateKey (supply it from your secret store, never hardcode)");
  }
  const env = {
    SIC_RPC_URL: rpcUrl,
    SIC_ESCROW_ADDRESS: escrowAddress,
    SIC_USDC_ADDRESS: usdcAddress,
    SIC_MCP_ALLOW_WRITES: allowWrites ? "true" : "false",
    SIC_MCP_MAX_TASK_USDC: String(maxTaskUsdc),
  };
  if (allowMainnet) env.SIC_MAINNET = "true";
  if (privateKey) env.SIC_PRIVATE_KEY = privateKey;
  return env;
}

/** Redacted view of an MCP env for logs/errors: key presence only. */
export function redactEnv(env) {
  const out = { ...env };
  if (out.SIC_PRIVATE_KEY) out.SIC_PRIVATE_KEY = "<redacted>";
  return out;
}

/**
 * Map logical actions onto discovered MCP tools.
 * discovered: [{ name, inputSchema? }] from tools/list.
 * Returns Map logical -> { name, inputSchema } and throws listing every
 * required action that could not be mapped.
 */
export function mapTools(discovered, requiredActions = Object.keys(TOOL_CANDIDATES)) {
  const byName = new Map(discovered.map((t) => [t.name, t]));
  const mapped = new Map();
  const missing = [];
  for (const logical of requiredActions) {
    const hit = (TOOL_CANDIDATES[logical] ?? []).find((n) => byName.has(n));
    if (hit) mapped.set(logical, byName.get(hit));
    else missing.push(logical);
  }
  if (missing.length) {
    throw new Error(
      `sic-escrow-mcp is missing tools for: ${missing.join(", ")} ` +
        `(discovered: ${[...byName.keys()].join(", ") || "none"})`,
    );
  }
  return mapped;
}

/**
 * Build a tools/call argument object containing only fields the discovered
 * inputSchema declares. Logical amountUsdc is converted to base units when
 * the schema wants `amount` instead of `amountUsdc`.
 */
export function buildToolArgs(tool, logicalArgs = {}) {
  const props = tool?.inputSchema?.properties ?? {};
  const declared = new Set(Object.keys(props));
  const args = {};
  const put = (key, value) => {
    if (value !== undefined && declared.has(key)) args[key] = value;
  };
  put("taskId", logicalArgs.taskId !== undefined ? String(logicalArgs.taskId) : undefined);
  if (logicalArgs.amountUsdc !== undefined) {
    if (declared.has("amountUsdc")) put("amountUsdc", String(logicalArgs.amountUsdc));
    else if (declared.has("amount")) put("amount", parseUsdcToBaseUnits(String(logicalArgs.amountUsdc)).toString());
  }
  put("amount", logicalArgs.amount !== undefined ? String(logicalArgs.amount) : undefined);
  put("deadline", logicalArgs.deadline);
  put("inSeconds", logicalArgs.inSeconds);
  put("spec", logicalArgs.spec);
  put("specHash", logicalArgs.specHash);
  put("result", logicalArgs.result);
  put("resultHash", logicalArgs.resultHash);
  put("worker", logicalArgs.worker);
  put("workerShareBps", logicalArgs.workerShareBps);
  put("limit", logicalArgs.limit);
  put("offset", logicalArgs.offset);
  return args;
}

/** Extract readable text from an MCP tools/call result. */
export function toolResultText(result) {
  if (!result) return "";
  if (typeof result === "string") return result;
  const parts = [];
  for (const item of result.content ?? []) {
    if (item?.type === "text" && typeof item.text === "string") parts.push(item.text);
  }
  if (parts.length) return parts.join("\n");
  if (result.structuredContent !== undefined) return JSON.stringify(result.structuredContent);
  return JSON.stringify(result);
}

/**
 * Minimal MCP stdio client (newline-delimited JSON-RPC 2.0).
 * Handles the initialize handshake, tools/list, and tools/call with
 * per-request timeouts. Deliberately small: the transport is the only part
 * that touches the child process, everything above it is pure logic.
 */
export class SicMcpClient {
  constructor({ command = "npx", args = ["-y", "sic-escrow-mcp"], env = {}, timeoutMs = 30000 } = {}) {
    this.command = command;
    this.args = args;
    this.env = env;
    this.timeoutMs = timeoutMs;
    this.child = null;
    this.buffer = "";
    this.nextId = 1;
    this.pending = new Map();
    this.tools = null;
    this.toolMap = null;
  }

  async start() {
    if (this.child) return;
    this.child = spawn(this.command, this.args, {
      env: { ...process.env, ...this.env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk) => this.#onData(chunk));
    this.child.stderr.on("data", () => {}); // server logs; never surface env or keys
    this.child.on("exit", (code) => {
      const err = new Error(`sic-escrow-mcp exited (code ${code})`);
      for (const { reject } of this.pending.values()) reject(err);
      this.pending.clear();
      this.child = null;
    });
    await this.#request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "sic-escrow-agentkit", version: "0.1.0" },
    });
    this.#notify("notifications/initialized", {});
    const listed = await this.#request("tools/list", {});
    this.tools = listed?.tools ?? [];
    return this.tools;
  }

  /** Map logical actions (defaults to all) onto discovered tools. */
  mapActions(requiredActions) {
    if (!this.tools) throw new Error("client not started; call start() first");
    this.toolMap = mapTools(this.tools, requiredActions);
    return this.toolMap;
  }

  async call(logicalAction, logicalArgs = {}) {
    if (!this.child) await this.start();
    if (!this.toolMap) this.mapActions();
    const tool = this.toolMap.get(logicalAction);
    if (!tool) throw new Error(`logical action not mapped: ${logicalAction}`);
    const args = buildToolArgs(tool, logicalArgs);
    const result = await this.#request("tools/call", { name: tool.name, arguments: args });
    if (result?.isError) throw new Error(`MCP tool ${tool.name} error: ${toolResultText(result)}`);
    return toolResultText(result);
  }

  async stop() {
    if (!this.child) return;
    const child = this.child;
    this.child = null;
    child.stdin.end();
    child.kill();
  }

  #onData(chunk) {
    this.buffer += chunk;
    let idx;
    while ((idx = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue; // ignore non-JSON noise on stdout
      }
      if (msg.id !== undefined && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`MCP error ${msg.error.code}: ${msg.error.message}`));
        else resolve(msg.result);
      }
    }
  }

  #send(msg) {
    this.child.stdin.write(JSON.stringify(msg) + "\n");
  }

  #notify(method, params) {
    this.#send({ jsonrpc: "2.0", method, params });
  }

  #request(method, params) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request timed out: ${method}`));
      }, this.timeoutMs);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.#send({ jsonrpc: "2.0", id, method, params });
    });
  }
}
