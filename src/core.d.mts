// Type declarations for the plain-ESM core (src/core.mjs), covering the
// surface used by sic-action-provider.ts. The runtime module stays
// dependency-free JavaScript; these declarations keep `tsc --strict` clean.

export const BASE_MAINNET_CHAIN_ID: number;
export const BASE_SEPOLIA_CHAIN_ID: number;
export const LOCAL_CHAIN_IDS: number[];

export function actionsForRole(role: string): string[];

export function buildMcpEnv(config?: {
  rpcUrl?: string;
  escrowAddress?: string;
  usdcAddress?: string;
  allowWrites?: boolean;
  maxTaskUsdc?: string;
  allowMainnet?: boolean;
  privateKey?: string;
  chainId?: number;
}): Record<string, string>;

export function precheckPostTask(args: {
  amountUsdc: string;
  maxTaskUsdc?: string;
  deadlineInSeconds?: number;
}): { amountBaseUnits: bigint };

export class SicMcpClient {
  constructor(options?: {
    command?: string;
    args?: string[];
    env?: Record<string, string>;
    timeoutMs?: number;
  });
  start(): Promise<unknown>;
  mapActions(requiredActions?: string[]): unknown;
  call(logicalAction: string, logicalArgs?: Record<string, unknown>): Promise<string>;
  stop(): Promise<void>;
}
