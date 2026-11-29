import type { IAgentRuntime } from "@elizaos/core";
import { sapperClient, sapperSigner } from "@sapper-agents/plugin-sapper";

export async function openSapperReport(runtime: IAgentRuntime, orderId: string) {
  const signer = sapperSigner(runtime);
  if (!signer) throw new Error("Set SAPPER_PRIVATE_KEY to the key of the wallet that bought the scan.");
  return sapperClient(runtime).openReport(orderId, signer); // reproduction, measured impact, suggested patch
}
