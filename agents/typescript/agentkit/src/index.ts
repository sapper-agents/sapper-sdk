import { ActionProvider, CreateAction, EvmWalletProvider, type Network } from "@coinbase/agentkit";
import {
  argDescriptions,
  cleanRules,
  descriptions,
  dollarUnits,
  errorText,
  orderOutput,
  quiet,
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
      // The wallet's RPC URL often carries a provider key, and its errors quote it, so only their first line is kept.
      const hash = await wallet.sendTransaction({ to: tx.to, data: tx.data }).catch((err: unknown) => Promise.reject(new SapperError("request_failed", `The Permit2 approval was not sent on chain ${on}: ${quiet(err).replace(/\.$/, "")}. Nothing was charged.`)));
      const receipt = await wallet.waitForTransactionReceipt(hash).catch((err: unknown) => Promise.reject(new SapperError("request_failed", `The Permit2 approval ${hash} was sent on chain ${on}, and its receipt could not be read: ${quiet(err).replace(/\.$/, "")}. Nothing was charged. Scan again once it confirms.`)));
      if (receipt?.status !== "success") throw new SapperError("payment_refused", `The Permit2 approval ${hash} did not succeed. Nothing was charged.`);
      return hash;
    },
  };
}

/** Client options, with `maxPrice` in US dollars, from 0.01 to 1,000: the most one scan may cost, whatever the lane. Default 25. */
export type SapperProviderOptions = Omit<SapperClientOptions, "maxPrice"> & { maxPrice?: number; client?: SapperClient };

function clientFor(options: SapperProviderOptions) {
  if (options.client) return options.client;
  const { maxPrice, client: _client, ...rest } = options;
  if (maxPrice === undefined) return new SapperClient(rest);
  if (typeof maxPrice !== "number" || !(maxPrice >= 0.01 && maxPrice <= 1_000)) {
    throw new SapperError("invalid_max_price", `maxPrice is a number of US dollars from 0.01 to 1,000, such as 25 for $25, not ${typeof maxPrice === "bigint" ? `${maxPrice}n` : JSON.stringify(maxPrice)}.`);
  }
  return new SapperClient({ ...rest, maxPrice: dollarUnits(maxPrice.toFixed(6)) });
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

  /**
   * `maxPrice` is in US dollars. `approve` lets scans send the one Permit2 approval a lane may need, for the exact
   * amount. Default off. Throws SapperError for an option it does not take.
   */
  constructor(options: SapperProviderOptions & { approve?: boolean } = {}) {
    super("sapper", []);
    const { approve, ...client } = options;
    this.client = clientFor(client);
    this.approve = approve ?? false;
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

export const sapperActionProvider = (options?: SapperProviderOptions & { approve?: boolean }) => new SapperActionProvider(options);

/** Opens a scan report with the AgentKit wallet that bought it. Call it from your code; the report never goes to the model. */
export async function openReport(walletProvider: EvmWalletProvider, order: string, options: SapperProviderOptions = {}): Promise<ScanReport> {
  return clientFor(options).openReport(order, signerFromWalletProvider(walletProvider));
}
