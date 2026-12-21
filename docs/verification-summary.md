# Verification summary

This document summarizes the verification evidence included with
`sic-escrow-agentkit`, a Coinbase AgentKit action provider for SIC escrow.
It covers the offline test suite, TypeScript compilation, a Base mainnet
read-only check, and the commands needed to reproduce the local Anvil demo.

## Offline tests

Command:

```bash
npm install
npm test
```

Result: **9/9 PASS**.

| Test | Result |
| --- | --- |
| `parseUsdcToBaseUnits` is exact and rejects junk | PASS |
| `formatBaseUnits` round-trips | PASS |
| Role boundaries: worker never gets accept; only arbiter resolves | PASS |
| `precheckPostTask` enforces the cap before transport | PASS |
| `buildMcpEnv` gates mainnet and writes; `redactEnv` hides the key | PASS |
| `mapTools` maps logical actions and fails loudly on gaps | PASS |
| `buildToolArgs` filters to declared fields and converts amounts | PASS |
| MCP client: full poster/worker lifecycle against the fake server | PASS |
| MCP client: dry-run server returns previews; role map restricts actions | PASS |

The lifecycle test uses `test/fake-mcp-server.mjs`, an in-repository fake MCP
peer speaking the same JSON-RPC shapes as the real server. It exercises
`post -> claim -> submit -> accept` and asserts the exact 5 USDC settlement
split:

- fee: `25000` base units (0.025000 USDC)
- worker net: `4975000` base units (4.975000 USDC)

## TypeScript compilation

Command:

```bash
npx tsc --noEmit
```

Result: **PASS** (exit code 0) under the included strict `tsconfig.json`
against `@coinbase/agentkit` 0.10.x.

## Base mainnet read-only check

The raw output is archived in `docs/mainnet-readonly.txt`. It was collected
with read-only `eth_call` requests only: no transaction, no wallet
connection, and no signing.

- UTC: `2026-12-21T00:42:51Z`
- Chain ID: `8453` (Base)
- Escrow: `0x6a156bb17046cb941b79ac7691b242163f98a472`
- `feeBps`: `50`
- `nextTaskId`: `10`
- `totalEscrowed`: `15000000` base units (15 USDC)
- `quoteFee(5000000)`: fee `25000`, worker net `4975000`
- `maxTaskAmount`: `100000000` base units (100 USDC)
- `maxTotalEscrowed`: `1000000000` base units (1,000 USDC)

The live `quoteFee` result matches the offline lifecycle assertions exactly.

## Local Anvil demo reproduction

`examples/anvil-demo.mjs` is included for maintainer reproduction. It runs a
poster and a worker through a 5 USDC settlement against the real
`sic-escrow-mcp` server and the upstream contracts on a fresh local Anvil
chain. No real-demo transcript is attached to this submission.

Prerequisites: Node 20+, Foundry (`forge`, `anvil`), and network access for
the initial dependency installs.

```bash
# 1. Install this integration's dependencies and run the offline checks.
npm install
npm test
npx tsc --noEmit

# 2. Build the upstream contracts at the pinned commit.
git clone https://github.com/siccfo/sic-escrow.git sic-upstream
cd sic-upstream
git checkout 834b12def092c0008672f57defca35391e0a1e04
make deps && forge build

# 3. Start a fresh local chain and deploy MockUSDC + SICEscrow.
anvil --port 18545 &
forge script script/DeployLocal.s.sol \
  --rpc-url http://127.0.0.1:18545 --broadcast

# 4. From this repository, export the deployed addresses and the public
#    Anvil development accounts/keys used by DeployLocal, then run:
export SIC_ESCROW_ADDRESS=0x... SIC_USDC_ADDRESS=0x...
export POSTER_PRIVATE_KEY=0x... WORKER_PRIVATE_KEY=0x...
export POSTER_ADDRESS=0x... WORKER_ADDRESS=0x... TREASURY_ADDRESS=0x...
npm run demo
```

The demo script refuses to run on any chain ID other than `31337`. It
contains five settlement assertions:

1. The task reaches the accepted state.
2. Poster balance decreases by `5.000000` USDC.
3. Worker balance increases by `4.975000` USDC.
4. Treasury balance increases by `0.025000` USDC.
5. The escrow contract returns to its starting USDC balance.

## Security boundaries

- This is a **client-side integration only**. It does not custody funds; USDC
  remains in the upstream `SICEscrow` contract until the contract's own
  settlement rules release it.
- The provider mounts the published `sic-escrow-mcp` stdio server. Signing
  stays inside that MCP server process; the AgentKit wallet is not used to
  sign SIC transactions.
- `SIC_PRIVATE_KEY` is passed only through the MCP child-process
  environment. It is excluded from display paths by `redactEnv` and is never
  logged by this integration.
- Read-only is the default posture. `dry-run` keeps
  `SIC_MCP_ALLOW_WRITES=false`, so write actions return previews. `write`
  mode must be selected explicitly and requires `SIC_PRIVATE_KEY` in the
  environment.
- Base mainnet (`8453`) is refused unless `allowMainnet: true` is set
  explicitly; the MCP server independently enforces the configured chain.
- A client-side per-task cap pre-check (default 5 USDC) rejects over-cap
  task posts before any transport call.
- Amounts are parsed from decimal strings into BigInt base units; floating
  point is never used for money math.
- Role scoping is enforced before actions are exposed: a worker never
  receives `sic_accept`, and only the arbiter role receives
  `sic_resolve_dispute`.
- No mainnet writes were made while preparing this submission. The upstream
  SIC contracts are AI-reviewed only and unaudited; review the upstream
  `SECURITY_REVIEW.md` before funding any task.
