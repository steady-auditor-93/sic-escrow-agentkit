// Coinbase AgentKit action provider for SIC escrow (sic-escrow-mcp).
//
// The provider mounts the published `sic-escrow-mcp` stdio server and exposes
// a role-scoped subset of its tools as AgentKit actions. Signing stays inside
// the MCP server (SIC_PRIVATE_KEY from the environment); the AgentKit wallet
// is not used to sign SIC transactions, so the provider works with any
// EvmWalletProvider and never touches key material itself.
//
// Safety defaults: read-only unless mode is explicit; "dry-run" exposes write
// actions but keeps SIC_MCP_ALLOW_WRITES=false so the server returns previews;
// "write" requires a private key from the environment. Base mainnet is
// refused unless allowMainnet is true.

import { ActionProvider, CreateAction, EvmWalletProvider, Network } from "@coinbase/agentkit";
import { z } from "zod";
// Plain ESM core shared with tests and the demo; types in ./core.d.mts.
import {
  SicMcpClient,
  actionsForRole,
  buildMcpEnv,
  precheckPostTask,
  BASE_MAINNET_CHAIN_ID,
  BASE_SEPOLIA_CHAIN_ID,
  LOCAL_CHAIN_IDS,
} from "./core.mjs";

export type SicRole = "readonly" | "poster" | "worker" | "arbiter" | "all";
export type SicMode = "read-only" | "dry-run" | "write";

export interface SicEscrowConfig {
  role?: SicRole;
  mode?: SicMode;
  rpcUrl?: string;
  escrowAddress?: string;
  usdcAddress?: string;
  /** Per-task client cap in USDC decimal string. Default "5". */
  maxTaskUsdc?: string;
  /** Explicit Base mainnet opt-in. Default false. */
  allowMainnet?: boolean;
  /** MCP server command. Default: npx -y sic-escrow-mcp */
  mcpCommand?: string;
  mcpArgs?: string[];
}

const TaskIdSchema = z.object({
  taskId: z.string().describe("SIC task id (decimal string)"),
});

const PostTaskSchema = z.object({
  amountUsdc: z.string().describe("Task amount in USDC, decimal string, e.g. '5' or '2.50'"),
  spec: z.string().describe("Task specification text; hashed on-chain as specHash"),
  deadlineInSeconds: z.number().int().positive().describe("Seconds from now until the submission deadline"),
});

const SubmitSchema = z.object({
  taskId: z.string().describe("SIC task id"),
  result: z.string().describe("Result text; hashed on-chain as resultHash"),
});

const AssignSchema = z.object({
  taskId: z.string().describe("SIC task id"),
  worker: z.string().describe("Worker address to assign"),
});

const ResolveSchema = z.object({
  taskId: z.string().describe("SIC task id"),
  workerShareBps: z.number().int().min(0).max(10000).describe("Worker gross share in basis points (0 = full refund)"),
});

const QuoteSchema = z.object({
  amountUsdc: z.string().describe("Amount in USDC, decimal string"),
});

const ListSchema = z.object({
  limit: z.number().int().positive().max(100).optional().describe("Max tasks to return"),
  offset: z.number().int().min(0).optional().describe("Pagination offset"),
});

export class SicEscrowActionProvider extends ActionProvider<EvmWalletProvider> {
  private readonly config: Required<Omit<SicEscrowConfig, "mcpCommand" | "mcpArgs">> & SicEscrowConfig;
  private readonly roleActions: string[];
  private client: InstanceType<typeof SicMcpClient> | null = null;

  constructor(config: SicEscrowConfig = {}) {
    super("sic-escrow", []);
    this.config = {
      role: config.role ?? "readonly",
      mode: config.mode ?? "read-only",
      rpcUrl: config.rpcUrl ?? "https://mainnet.base.org",
      escrowAddress: config.escrowAddress ?? "0x6a156bb17046cb941b79ac7691b242163f98a472",
      usdcAddress: config.usdcAddress ?? "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
      maxTaskUsdc: config.maxTaskUsdc ?? "5",
      allowMainnet: config.allowMainnet ?? false,
      mcpCommand: config.mcpCommand,
      mcpArgs: config.mcpArgs,
    };
    this.roleActions = actionsForRole(this.config.role);
    if (this.config.mode === "write" && !process.env.SIC_PRIVATE_KEY) {
      throw new Error("SIC mode 'write' requires SIC_PRIVATE_KEY in the environment");
    }
  }

  supportsNetwork = (network: Network): boolean => {
    const chainId = Number(network.chainId);
    if (chainId === BASE_MAINNET_CHAIN_ID) return this.config.allowMainnet;
    return LOCAL_CHAIN_IDS.includes(chainId) || chainId === BASE_SEPOLIA_CHAIN_ID;
  };

  private async getClient(): Promise<InstanceType<typeof SicMcpClient>> {
    if (this.client) return this.client;
    const allowWrites = this.config.mode === "write";
    const env = buildMcpEnv({
      rpcUrl: this.config.rpcUrl,
      escrowAddress: this.config.escrowAddress,
      usdcAddress: this.config.usdcAddress,
      allowWrites,
      maxTaskUsdc: this.config.maxTaskUsdc,
      allowMainnet: this.config.allowMainnet,
      privateKey: allowWrites ? process.env.SIC_PRIVATE_KEY : undefined,
    });
    this.client = new SicMcpClient({
      command: this.config.mcpCommand ?? "npx",
      args: this.config.mcpArgs ?? ["-y", "sic-escrow-mcp"],
      env,
    });
    await this.client.start();
    this.client.mapActions(this.roleActions);
    return this.client;
  }

  private async call(logical: string, args: Record<string, unknown> = {}): Promise<string> {
    if (!this.roleActions.includes(logical)) {
      return `Error: role '${this.config.role}' does not expose ${logical}`;
    }
    try {
      const client = await this.getClient();
      return await client.call(logical, args);
    } catch (e) {
      return `Error: ${e instanceof Error ? e.message : String(e)}`;
    }
  }

  @CreateAction({
    name: "sic_config",
    description: "Read SIC escrow configuration: chain id, fee bps, caps, escrowed total, write mode.",
    schema: z.object({}),
  })
  async sicConfig(_wallet: EvmWalletProvider, _args: Record<string, never>): Promise<string> {
    return this.call("config");
  }

  @CreateAction({
    name: "sic_quote",
    description: "Quote the SIC protocol fee and worker net for a USDC amount. Read-only.",
    schema: QuoteSchema,
  })
  async sicQuote(_wallet: EvmWalletProvider, args: z.infer<typeof QuoteSchema>): Promise<string> {
    return this.call("quote", { amountUsdc: args.amountUsdc });
  }

  @CreateAction({
    name: "sic_list_tasks",
    description: "List SIC escrow tasks. Read-only.",
    schema: ListSchema,
  })
  async sicListTasks(_wallet: EvmWalletProvider, args: z.infer<typeof ListSchema>): Promise<string> {
    return this.call("listTasks", { limit: args.limit, offset: args.offset });
  }

  @CreateAction({
    name: "sic_read_task",
    description: "Read one SIC escrow task by id: status, poster, worker, amount, deadline. Read-only.",
    schema: TaskIdSchema,
  })
  async sicReadTask(_wallet: EvmWalletProvider, args: z.infer<typeof TaskIdSchema>): Promise<string> {
    return this.call("readTask", { taskId: args.taskId });
  }

  @CreateAction({
    name: "sic_preview_resolve",
    description: "Preview a dispute resolution split for a task without executing it. Read-only.",
    schema: ResolveSchema,
  })
  async sicPreviewResolve(_wallet: EvmWalletProvider, args: z.infer<typeof ResolveSchema>): Promise<string> {
    return this.call("previewResolve", { taskId: args.taskId, workerShareBps: args.workerShareBps });
  }

  @CreateAction({
    name: "sic_post_task",
    description:
      "Post a USDC task into SIC escrow (poster role). Locks amountUsdc until acceptance, " +
      "finalization, refund, or cancel. Client-side cap pre-check runs before any transport call.",
    schema: PostTaskSchema,
  })
  async sicPostTask(_wallet: EvmWalletProvider, args: z.infer<typeof PostTaskSchema>): Promise<string> {
    try {
      precheckPostTask({
        amountUsdc: args.amountUsdc,
        maxTaskUsdc: this.config.maxTaskUsdc,
        deadlineInSeconds: args.deadlineInSeconds,
      });
    } catch (e) {
      return `Error: ${e instanceof Error ? e.message : String(e)}`;
    }
    return this.call("postTask", {
      amountUsdc: args.amountUsdc,
      spec: args.spec,
      inSeconds: args.deadlineInSeconds,
    });
  }

  @CreateAction({
    name: "sic_assign_worker",
    description: "Assign a worker address to an open SIC task (poster role).",
    schema: AssignSchema,
  })
  async sicAssignWorker(_wallet: EvmWalletProvider, args: z.infer<typeof AssignSchema>): Promise<string> {
    return this.call("assignWorker", { taskId: args.taskId, worker: args.worker });
  }

  @CreateAction({
    name: "sic_claim_task",
    description: "Claim an open SIC task as the worker (worker role).",
    schema: TaskIdSchema,
  })
  async sicClaimTask(_wallet: EvmWalletProvider, args: z.infer<typeof TaskIdSchema>): Promise<string> {
    return this.call("claimTask", { taskId: args.taskId });
  }

  @CreateAction({
    name: "sic_submit_result",
    description: "Submit a result for an assigned SIC task (worker role). The result text is hashed on-chain.",
    schema: SubmitSchema,
  })
  async sicSubmitResult(_wallet: EvmWalletProvider, args: z.infer<typeof SubmitSchema>): Promise<string> {
    return this.call("submitResult", { taskId: args.taskId, result: args.result });
  }

  @CreateAction({
    name: "sic_accept_task",
    description: "Accept a submitted SIC task and release payment to the worker minus the protocol fee (poster role).",
    schema: TaskIdSchema,
  })
  async sicAcceptTask(_wallet: EvmWalletProvider, args: z.infer<typeof TaskIdSchema>): Promise<string> {
    return this.call("acceptTask", { taskId: args.taskId });
  }

  @CreateAction({
    name: "sic_finalize_task",
    description: "Finalize a submitted SIC task after the review window with no dispute (poster role).",
    schema: TaskIdSchema,
  })
  async sicFinalizeTask(_wallet: EvmWalletProvider, args: z.infer<typeof TaskIdSchema>): Promise<string> {
    return this.call("finalizeTask", { taskId: args.taskId });
  }

  @CreateAction({
    name: "sic_cancel_task",
    description: "Cancel an open SIC task for a full refund (poster role).",
    schema: TaskIdSchema,
  })
  async sicCancelTask(_wallet: EvmWalletProvider, args: z.infer<typeof TaskIdSchema>): Promise<string> {
    return this.call("cancelTask", { taskId: args.taskId });
  }

  @CreateAction({
    name: "sic_refund_task",
    description: "Refund an expired SIC task with no submission (poster role).",
    schema: TaskIdSchema,
  })
  async sicRefundTask(_wallet: EvmWalletProvider, args: z.infer<typeof TaskIdSchema>): Promise<string> {
    return this.call("refundTask", { taskId: args.taskId });
  }

  @CreateAction({
    name: "sic_dispute_task",
    description: "Open a dispute on a submitted SIC task during the review window (poster or worker role).",
    schema: TaskIdSchema,
  })
  async sicDisputeTask(_wallet: EvmWalletProvider, args: z.infer<typeof TaskIdSchema>): Promise<string> {
    return this.call("disputeTask", { taskId: args.taskId });
  }

  @CreateAction({
    name: "sic_resolve_dispute",
    description: "Resolve a disputed SIC task with a worker share in basis points (arbiter role only).",
    schema: ResolveSchema,
  })
  async sicResolveDispute(_wallet: EvmWalletProvider, args: z.infer<typeof ResolveSchema>): Promise<string> {
    return this.call("resolveDispute", { taskId: args.taskId, workerShareBps: args.workerShareBps });
  }
}

export const sicEscrowActionProvider = (config: SicEscrowConfig = {}) => new SicEscrowActionProvider(config);
