import { ActionProvider, CreateAction, EvmWalletProvider, type Network } from "@coinbase/agentkit";
import {
  argDescriptions,
  cleanRules,
  descriptions,
  errorText,
  orderOutput,
  resultOutput,
  RULE_LIMITS as L,
  SapperClient,
  SapperError,
  statusOutput,
  type SapperClientOptions,
  type SapperSigner,
  type ScanReport,
} from "@sapper-agents/client";
import { getAddress } from "viem";
import { z } from "zod";

const contract = z.string().regex(/^0x[0-9a-fA-F]{40}$/, "must be a contract address").describe(argDescriptions.contract);
const operand = z.union([z.object({ call: z.object({ target: z.string().regex(L.target), fn: z.string().regex(L.fn), args: z.array(z.string().regex(L.arg)).max(L.args).optional() }) }), z.object({ const: z.string().regex(L.value) })]);

export const CheckContractStatusSchema = z.object({ contract, chainId: z.number().int().positive().optional().describe(argDescriptions.chainId) });

export const ScanContractSchema = z.object({
  contract,
  rules: z
    .array(z.object({ id: z.string().regex(L.id), description: z.string().regex(L.description), lhs: operand, op: z.enum(["==", "!=", ">=", "<=", ">", "<"]), rhs: operand, severity: z.enum(["Critical", "High", "Medium", "Low"]).optional() }))
    .max(L.rules)
    .optional()
    .describe(argDescriptions.rules),
  scanTime: z.boolean().optional().describe(argDescriptions.scanTime),
});

export const GetScanResultSchema = z.object({ order: z.string().describe(argDescriptions.order) });

/**
 * The AgentKit wallet as the signer that pays, proves control and opens reports. Needs a key-held (EOA) account. It
 * sends the Permit2 approval a lane may need only on the wallet's own network.
 */
export function signerFromWalletProvider(wallet: EvmWalletProvider): SapperSigner {
  return {
    address: getAddress(wallet.getAddress()),
    signMessage: (message) => wallet.signMessage(message),
    signTypedData: (typedData) => wallet.signTypedData(typedData),
    async sendTransaction(tx) {
      const on = Number(wallet.getNetwork().chainId);
      if (on !== tx.chainId) throw new SapperError("approval_needed", `The Permit2 approval goes on chain ${tx.chainId} and this wallet is on chain ${on}. Send it from a wallet on that chain: to ${tx.to}, data ${tx.data}. Nothing was charged.`, 412, tx);
      const hash = await wallet.sendTransaction({ to: tx.to, data: tx.data });
      const receipt = await wallet.waitForTransactionReceipt(hash);
      if (receipt?.status !== "success") throw new SapperError("payment_refused", `The Permit2 approval ${hash} did not succeed. Nothing was charged.`);
      return hash;
    },
  };
}

const run = async <T>(fn: () => Promise<T>) => {
  try {
    return JSON.stringify(await fn());
  } catch (err) {
    return errorText(err);
  }
};

/**
 * Sapper for Coinbase AgentKit. Checking a contract is free and needs no funds; a one-off scan of a contract the
 * agent's wallet controls is paid by the AgentKit wallet on a lane Sapper offers, at the price Sapper quotes.
 */
export class SapperActionProvider extends ActionProvider<EvmWalletProvider> {
  readonly client: SapperClient;
  readonly approve: boolean;

  /** `approve` lets scans send the one Permit2 approval a lane may need, for the exact amount. Default off. */
  constructor(options: SapperClientOptions & { client?: SapperClient; approve?: boolean } = {}) {
    super("sapper", []);
    this.client = options.client ?? new SapperClient(options);
    this.approve = options.approve ?? false;
  }

  @CreateAction({ name: "check_contract_status", description: descriptions.checkContractStatus, schema: CheckContractStatusSchema })
  async checkContractStatus(args: z.infer<typeof CheckContractStatusSchema>): Promise<string> {
    return run(async () => statusOutput(await this.client.status(args.contract, { chainId: args.chainId })));
  }

  @CreateAction({ name: "scan_contract", description: descriptions.scanContract, schema: ScanContractSchema })
  async scanContract(walletProvider: EvmWalletProvider, args: z.infer<typeof ScanContractSchema>): Promise<string> {
    return run(async () => orderOutput(await this.client.scan({ contract: args.contract, signer: signerFromWalletProvider(walletProvider), rules: cleanRules(args.rules), pay: args.scanTime ? "scan-time" : "x402", approve: this.approve })));
  }

  @CreateAction({ name: "get_scan_result", description: descriptions.getScanResult, schema: GetScanResultSchema })
  async getScanResult(args: z.infer<typeof GetScanResultSchema>): Promise<string> {
    return run(async () => resultOutput(await this.client.scanResult(args.order)));
  }

  supportsNetwork = (network: Network) => network.protocolFamily === "evm";
}

export const sapperActionProvider = (options?: SapperClientOptions & { client?: SapperClient; approve?: boolean }) => new SapperActionProvider(options);

/** Opens a scan report with the AgentKit wallet that bought it. Call it from your code; the report never goes to the model. */
export function openReport(walletProvider: EvmWalletProvider, order: string, options: SapperClientOptions & { client?: SapperClient } = {}): Promise<ScanReport> {
  return (options.client ?? new SapperClient(options)).openReport(order, signerFromWalletProvider(walletProvider));
}
