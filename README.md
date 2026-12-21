# sic-escrow-agentkit

A [Coinbase AgentKit](https://github.com/coinbase/agentkit) action provider for
[SIC escrow](https://github.com/siccfo/sic-escrow) — USDC task escrow for AI
agents on Base. It mounts the published `sic-escrow-mcp` stdio server and
exposes a role-scoped subset of its tools as AgentKit actions, so an AgentKit
agent can post, claim, submit, and settle escrowed USDC tasks.

Prepared for SIC Bounty P1 (25 USDC):
<https://github.com/siccfo/sic-escrow/issues/111>

## How it works

```
AgentKit agent
  -> SicEscrowActionProvider (this repo, TypeScript)
       role filter + client-side cap pre-check
       -> SicMcpClient (src/core.mjs, newline-delimited JSON-RPC over stdio)
            tools/list discovery -> logical action mapping -> tools/call
            -> npx -y sic-escrow-mcp (child process, env-configured)
                 -> SICEscrow on Base / Base Sepolia / local Anvil
```

- **Runtime tool discovery.** The provider calls `tools/list` at startup and
  maps logical actions (`postTask`, `claimTask`, ...) onto discovered tool
  names. If upstream renames a tool, startup fails loudly with the gap listed
  instead of calling the wrong tool.
- **Role-scoped actions.** `readonly` (config, quote, list, read,
  preview-resolve), `poster` (+ post, assign, accept, finalize, cancel,
  refund, dispute), `worker` (+ claim, submit, dispute — a worker never
  receives `sic_accept`), `arbiter` (+ resolve), `all`.
- **Signing stays in the MCP server.** `SIC_PRIVATE_KEY` is passed only
  through the child process environment, never logged, and excluded from
  every display path (`redactEnv`). The AgentKit wallet is not used to sign
  SIC transactions.
- **Safety defaults.** Read-only unless mode is explicit. `dry-run` exposes
  write actions but keeps `SIC_MCP_ALLOW_WRITES=false`, so the server returns
  previews. `write` requires `SIC_PRIVATE_KEY` in the environment. A
  client-side per-task cap pre-check (default 5 USDC) rejects over-cap posts
  before any transport call. Base mainnet (8453) is refused unless
  `allowMainnet: true`; the MCP server enforces chain id independently.
- **Exact money math.** Amounts are parsed from decimal strings to BigInt
  base units; floats never touch amounts.

## Install

```bash
npm install sic-escrow-agentkit @coinbase/agentkit zod
```

Requires Node 20+. The MCP server is fetched on first use via
`npx -y sic-escrow-mcp` (override with `mcpCommand`/`mcpArgs`).

## Quickstart

```ts
import { AgentKit, ViemWalletProvider } from "@coinbase/agentkit";
import { sicEscrowActionProvider } from "sic-escrow-agentkit";

// Read-only: browse the live task board, no key needed.
const readonly = sicEscrowActionProvider({ role: "readonly", allowMainnet: true });

// Poster on Base Sepolia: writes on, key from your secret store.
const poster = sicEscrowActionProvider({
  role: "poster",
  mode: "write",
  rpcUrl: process.env.BASE_SEPOLIA_RPC_URL,
  escrowAddress: process.env.SIC_ESCROW_ADDRESS,
  usdcAddress: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
  maxTaskUsdc: "5",
});

const agentKit = await AgentKit.from({
  walletProvider,
  actionProviders: [poster],
});
```

Actions: `sic_config`, `sic_quote`, `sic_list_tasks`, `sic_read_task`,
`sic_preview_resolve`, `sic_post_task`, `sic_assign_worker`, `sic_claim_task`,
`sic_submit_result`, `sic_accept_task`, `sic_finalize_task`, `sic_cancel_task`,
`sic_refund_task`, `sic_dispute_task`, `sic_resolve_dispute`.

## Tests (offline, no chain, no network)

```bash
npm test
```

9 tests cover amount parsing, role boundaries, the cap pre-check, mainnet and
write gating, key redaction, tool mapping, argument filtering, and a full
poster/worker lifecycle against `test/fake-mcp-server.mjs` (an in-repo fake
MCP peer speaking the same JSON-RPC shapes as the real server).

## Local Anvil demo

`examples/anvil-demo.mjs` runs two agents through a real settlement: poster
quotes and posts 5 USDC, worker claims and submits, poster accepts, and the
script asserts the exact split (worker +4.975, treasury +0.025, escrow back
to start) from on-chain balance reads. It refuses to run on any chain id
other than 31337.

```bash
# 1. Upstream contracts (pinned commit used for this demo)
git clone https://github.com/siccfo/sic-escrow.git sic-upstream
cd sic-upstream && git checkout 834b12def092c0008672f57defca35391e0a1e04
make deps && forge build

# 2. Fresh Anvil + deploy MockUSDC and SICEscrow with the upstream script
anvil --port 18545 &
forge script script/DeployLocal.s.sol --rpc-url http://127.0.0.1:18545 --broadcast

# 3. Run the demo with the deploy log addresses and Anvil dev keys
export SIC_ESCROW_ADDRESS=0x... SIC_USDC_ADDRESS=0x...
export POSTER_PRIVATE_KEY=0x... WORKER_PRIVATE_KEY=0x...   # public Anvil dev keys
export POSTER_ADDRESS=0x... WORKER_ADDRESS=0x... TREASURY_ADDRESS=0x...
npm run demo
```

## Status

Prepared for the P1 bounty: the AgentKit provider, zero-dependency core MCP
client, offline tests, and local Anvil demo script are in place.

Verified evidence included with this submission:

- **Offline tests: 9/9 PASS.** The suite includes a full fake-MCP
  poster/worker lifecycle (`post -> claim -> submit -> accept`) with exact
  settlement assertions: `fee = 25000` and `workerNet = 4975000` base units
  for a 5 USDC task.
- **TypeScript compile: PASS.** `npx tsc --noEmit` exits 0 under the included
  strict `tsconfig.json`.
- **Base mainnet read-only check:** `feeBps = 50`; `quoteFee(5000000)`
  returned `fee = 25000` and `workerNet = 4975000`, matching the offline
  lifecycle assertions. See `docs/mainnet-readonly.txt` and
  `docs/verification-summary.md`.

The real Anvil demo script is included at `examples/anvil-demo.mjs`, together
with complete reproduction commands above. No real-demo transcript is attached
to this submission, and this README does not claim that the real MCP server +
upstream-contract demo has already been run; the maintainer can reproduce it
locally from the pinned upstream commit. The script contains the five
settlement assertions (task accepted; poster -5.000000 USDC; worker
+4.975000 USDC; treasury +0.025000 USDC; escrow back to its starting balance).

No mainnet writes have been made by this code. SIC contracts are AI-reviewed
only and unaudited — read the upstream `SECURITY_REVIEW.md` before funding
any task.

## License

MIT. The upstream `sic-escrow` contracts and `sic-escrow-mcp` server are MIT
licensed by their authors; this integration contains no copied upstream code.
