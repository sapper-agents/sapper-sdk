import { tool } from "@openai/agents";
import { z } from "zod";
import { SapperClient, type SapperSigner } from "./client.js";
import { cleanRules } from "./rules.js";
import { argDescriptions, descriptions, errorText, orderOutput, resultOutput, statusOutput } from "./tools.js";

const contract = z.string().regex(/^0x[0-9a-fA-F]{40}$/).describe(argDescriptions.contract);
// The SDK leaves length limits out of the schema the model sees and answers input that breaks one with a bare error,
// so cleanRules applies RULE_LIMITS and says which rule is outside them.
const operand = z.union([z.object({ call: z.object({ target: z.string(), fn: z.string(), args: z.array(z.string()) }) }), z.object({ const: z.string() })]);
const rule = z.object({
  id: z.string().describe("Lowercase id, for example assets-floor"),
  description: z.string(),
  lhs: operand,
  op: z.enum(["==", "!=", ">=", "<=", ">", "<"]),
  rhs: operand,
  severity: z.enum(["Critical", "High", "Medium", "Low"]).nullable(),
});

const run = async <T>(fn: () => Promise<T>) => {
  try {
    return JSON.stringify(await fn());
  } catch (err) {
    return errorText(err);
  }
};

/**
 * Sapper as OpenAI Agents SDK function tools. Without a signer the agent gets the free tools only; pass the
 * wallet that controls your contracts to add the paid scan.
 */
export function sapperTools(options: { client?: SapperClient; signer?: SapperSigner; /** Let the scan tool send the one Permit2 approval a lane may need. Default off. */ approve?: boolean } = {}) {
  const client = options.client ?? new SapperClient();
  const tools = [
    tool({
      name: "sapper_check_contract",
      description: descriptions.checkContractStatus,
      parameters: z.object({ contract, chainId: z.number().int().positive().nullable().describe(argDescriptions.chainId) }),
      execute: ({ contract, chainId }) => run(async () => statusOutput(await client.status(contract, { chainId: chainId ?? undefined }))),
    }),
    tool({
      name: "sapper_scan_result",
      description: descriptions.getScanResult,
      parameters: z.object({ order: z.string().describe(argDescriptions.order) }),
      execute: ({ order }) => run(async () => resultOutput(await client.scanResult(order))),
    }),
  ];
  const { signer } = options;
  if (!signer) return tools;
  return [
    ...tools,
    tool({
      name: "sapper_scan_contract",
      description: descriptions.scanContract,
      parameters: z.object({ contract, rules: z.array(rule).nullable().describe(argDescriptions.rules), scanTime: z.boolean().nullable().describe(argDescriptions.scanTime) }),
      execute: ({ contract, rules, scanTime }) => run(async () => orderOutput(await client.scan({ contract, signer, rules: cleanRules(rules), pay: scanTime ? "scan-time" : "x402", approve: options.approve }))),
    }),
  ];
}
