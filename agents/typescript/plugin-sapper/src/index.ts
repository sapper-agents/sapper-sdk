import type { Action, ActionResult, HandlerCallback, IAgentRuntime, Memory, Plugin, Provider, ProviderDataRecord } from "@elizaos/core";
import {
  argDescriptions,
  cleanRules,
  DEFAULT_API_URL,
  descriptions,
  dollarUnits,
  errorText,
  LANE_KINDS,
  orderOutput,
  orderText,
  privateKey,
  resultOutput,
  resultText,
  SapperClient,
  SapperError,
  signerFromAccount,
  statusOutput,
  statusText,
  type LaneKind,
  type SapperSigner,
} from "@sapper-agents/client";
import { privateKeyToAccount } from "viem/accounts";

const ADDRESS = /0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/g;
const ORDER = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

const setting = (runtime: IAgentRuntime, key: string) => {
  const v = runtime.getSetting(key);
  return v === null || v === undefined || v === "" ? undefined : String(v);
};

const chainIdSetting = (runtime: IAgentRuntime, key: string) => {
  const raw = setting(runtime, key);
  if (raw === undefined) return undefined;
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id <= 0) throw new SapperError("invalid_option", `${key} must be a chain id such as 99901, got "${raw}".`);
  return id;
};

const LOCAL = ["localhost", "127.0.0.1", "[::1]"];

// URLs are never repeated in these messages: an RPC URL often carries a provider key.
function urlSetting(runtime: IAgentRuntime, key: string, allowed: (url: URL) => boolean, rule: string) {
  const raw = setting(runtime, key);
  if (raw === undefined) return undefined;
  if (!URL.canParse(raw) || !allowed(new URL(raw))) throw new SapperError("invalid_option", `${key} must be ${rule}.`);
  return raw;
}

// Every setting the plugin reads. `init` checks them, so a bad one stops the agent at startup with the setting's name.
function settings(runtime: IAgentRuntime) {
  const apiUrl = urlSetting(runtime, "SAPPER_API_URL", (u) => u.protocol === "https:" || (u.protocol === "http:" && LOCAL.includes(u.hostname)), "an https URL such as https://api.sapperagents.com; plain http works only on localhost or 127.0.0.1") ?? DEFAULT_API_URL;
  const rpcUrl = urlSetting(runtime, "SAPPER_RPC_URL", (u) => u.protocol === "https:" || u.protocol === "http:", "an http or https URL");
  const lane = setting(runtime, "SAPPER_LANE");
  if (lane && !LANE_KINDS.includes(lane as LaneKind)) throw new SapperError("invalid_option", `SAPPER_LANE must be one of ${LANE_KINDS.join(", ")}, got "${lane}".`);
  const approve = setting(runtime, "SAPPER_APPROVE_PERMIT2")?.trim().toLowerCase();
  if (approve !== undefined && approve !== "true" && approve !== "false") throw new SapperError("invalid_option", `SAPPER_APPROVE_PERMIT2 must be true or false, got "${setting(runtime, "SAPPER_APPROVE_PERMIT2")}".`);
  const maxPrice = setting(runtime, "SAPPER_MAX_PRICE");
  let cap: bigint | undefined;
  try {
    cap = maxPrice ? dollarUnits(maxPrice) : undefined;
  } catch {
    throw new SapperError("invalid_max_price", `SAPPER_MAX_PRICE must be an amount in US dollars from 0.01 to 1,000, such as 25, got "${maxPrice}".`);
  }
  const raw = setting(runtime, "SAPPER_PRIVATE_KEY");
  // Checked here, in range too, because viem's own error for a key off the curve repeats the key.
  const key = raw === undefined ? undefined : privateKey(raw, "SAPPER_PRIVATE_KEY");
  return { apiUrl, rpcUrl, lane: lane as LaneKind | undefined, approve: approve === "true", maxPrice: cap, chainId: chainIdSetting(runtime, "SAPPER_CHAIN_ID"), rpcChainId: chainIdSetting(runtime, "SAPPER_RPC_CHAIN_ID") ?? 99901, key };
}

// SAPPER_CHAIN_ID against the chains Sapper's API lists. While the list does not answer, the client refuses an
// uncovered chain at the first status check instead.
async function coveredChain(runtime: IAgentRuntime, chainId: number) {
  const chains = (await sapperClient(runtime).home().catch(() => null))?.chains;
  if (!chains?.length || chains.some((c) => c.id === chainId)) return;
  const named = chains.map((c) => `${c.name} (${c.id})`);
  const list = named.length > 1 ? `${named.slice(0, -1).join(", ")} and ${named.at(-1)}` : named[0];
  throw new SapperError("unsupported_chain", `SAPPER_CHAIN_ID must be a chain Sapper covers, got "${setting(runtime, "SAPPER_CHAIN_ID")}". It covers ${list}.`);
}

const clients = new WeakMap<IAgentRuntime, SapperClient>();
export function sapperClient(runtime: IAgentRuntime) {
  let client = clients.get(runtime);
  if (!client) {
    const { apiUrl, chainId, maxPrice, lane } = settings(runtime);
    client = new SapperClient({ apiUrl, chainId, maxPrice, lane, fetch: (runtime.fetch as typeof fetch | null | undefined) ?? undefined });
    clients.set(runtime, client);
  }
  return client;
}

/** The wallet that pays for scans. Only SAPPER_PRIVATE_KEY is read: paying is something the agent's owner turns on. */
export function sapperSigner(runtime: IAgentRuntime): SapperSigner | null {
  const { key, rpcUrl, rpcChainId } = settings(runtime);
  if (!key) return null;
  return signerFromAccount(privateKeyToAccount(key), rpcUrl ? { rpcUrls: { [rpcChainId]: rpcUrl } } : {});
}

const param = (options: unknown, name: string) => {
  const value = (options as { parameters?: Record<string, unknown> } | undefined)?.parameters?.[name];
  return value === null || value === undefined || value === "" ? undefined : value;
};

const addressIn = (options: unknown, message: Memory) => (param(options, "contract") as string | undefined) ?? message.content.text?.match(ADDRESS)?.[0];

// Any failure comes back as "Sapper: ..." text, never as a throw. Only a SapperError, whose message quotes no URL, is
// passed on as the error itself.
async function reply(name: string, callback: HandlerCallback | undefined, work: () => Promise<{ text: string; data: object }>): Promise<ActionResult> {
  let result: ActionResult;
  try {
    const { text, data } = await work();
    result = { success: true, text, data: data as ProviderDataRecord };
  } catch (err) {
    const text = errorText(err);
    result = err instanceof SapperError ? { success: false, text, error: err, data: { code: err.code } } : { success: false, text, error: text };
  }
  await callback?.({ text: result.text, actions: [name] });
  return result;
}

const missing = async (name: string, callback: HandlerCallback | undefined, what: string): Promise<ActionResult> => {
  const text = `Sapper: ${what}`;
  await callback?.({ text, actions: [name] });
  return { success: false, text };
};

export const checkContractStatus: Action = {
  name: "SAPPER_CHECK_CONTRACT",
  similes: ["CHECK_CONTRACT_WITH_SAPPER", "SAPPER_STATUS", "IS_CONTRACT_WATCHED"],
  description: descriptions.checkContractStatus,
  parameters: [
    { name: "contract", description: argDescriptions.contract, required: true, schema: { type: "string", pattern: "^0x[0-9a-fA-F]{40}$" } },
    { name: "chainId", description: argDescriptions.chainId, required: false, schema: { type: "number" } },
  ],
  validate: async () => true,
  handler: async (runtime, message, _state, options, callback) => {
    const contract = addressIn(options, message);
    if (!contract) return missing("SAPPER_CHECK_CONTRACT", callback, "No contract address in the message. Give the address of the contract to check.");
    const chainId = param(options, "chainId");
    return reply("SAPPER_CHECK_CONTRACT", callback, async () => {
      const s = await sapperClient(runtime).status(contract, { chainId: chainId === undefined ? undefined : Number(chainId) });
      return { text: statusText(s), data: statusOutput(s) };
    });
  },
  examples: [
    [
      { name: "{{user1}}", content: { text: "Before we deposit, check 0x5FbDB2315678afecb367f032d93F642f64180aa3 with Sapper." } },
      { name: "{{agentName}}", content: { text: "Checking it with Sapper.", actions: ["SAPPER_CHECK_CONTRACT"] } },
    ],
  ],
};

export const scanContract: Action = {
  name: "SAPPER_SCAN_CONTRACT",
  similes: ["SCAN_MY_CONTRACT", "BUY_SAPPER_SCAN"],
  description: descriptions.scanContract,
  parameters: [
    { name: "contract", description: argDescriptions.contract, required: true, schema: { type: "string", pattern: "^0x[0-9a-fA-F]{40}$" } },
    { name: "rules", description: argDescriptions.rules, required: false, schema: { type: "array", items: { type: "object", additionalProperties: true } } },
    { name: "scanTime", description: argDescriptions.scanTime, required: false, schema: { type: "boolean" } },
  ],
  validate: async (runtime) => Boolean(setting(runtime, "SAPPER_PRIVATE_KEY")),
  handler: async (runtime, message, _state, options, callback) => {
    const contract = addressIn(options, message);
    if (!contract) return missing("SAPPER_SCAN_CONTRACT", callback, "No contract address in the message. Give the address of a contract this agent's wallet controls.");
    return reply("SAPPER_SCAN_CONTRACT", callback, async () => {
      const signer = sapperSigner(runtime);
      if (!signer) throw new SapperError("no_signer", "No wallet is set for paid scans. Set SAPPER_PRIVATE_KEY to the key that controls your contract.");
      const scanTime = param(options, "scanTime");
      const order = await sapperClient(runtime).scan({ contract, signer, rules: cleanRules(param(options, "rules")), pay: scanTime === true || scanTime === "true" ? "scan-time" : "x402", approve: settings(runtime).approve });
      return { text: orderText(order), data: orderOutput(order) };
    });
  },
  examples: [
    [
      { name: "{{user1}}", content: { text: "We just deployed our vault at 0x5FbDB2315678afecb367f032d93F642f64180aa3. Have Sapper scan it." } },
      { name: "{{agentName}}", content: { text: "Starting a one-off Sapper scan of our vault.", actions: ["SAPPER_SCAN_CONTRACT"] } },
    ],
  ],
};

export const getScanResult: Action = {
  name: "SAPPER_SCAN_RESULT",
  similes: ["SAPPER_SCAN_STATUS", "CHECK_SCAN_PROGRESS"],
  description: descriptions.getScanResult,
  parameters: [{ name: "order", description: argDescriptions.order, required: true, schema: { type: "string" } }],
  validate: async () => true,
  handler: async (runtime, message, _state, options, callback) => {
    const order = (param(options, "order") as string | undefined) ?? message.content.text?.match(ORDER)?.[0];
    if (!order) return missing("SAPPER_SCAN_RESULT", callback, "No scan order id in the message. Give the order id the scan returned.");
    return reply("SAPPER_SCAN_RESULT", callback, async () => {
      const r = await sapperClient(runtime).scanResult(order);
      return { text: resultText(r), data: resultOutput(r) };
    });
  },
  examples: [
    [
      { name: "{{user1}}", content: { text: "Is Sapper done with order 3f1c2a9e-8b7d-4c6e-9a51-2d0e7b4f6a10?" } },
      { name: "{{agentName}}", content: { text: "Checking the scan.", actions: ["SAPPER_SCAN_RESULT"] } },
    ],
  ],
};

/** Adds Sapper's public watch status of every contract address in the message (up to three) to the agent's context. */
export const watchStatusProvider: Provider = {
  name: "SAPPER_WATCH_STATUS",
  description: "Sapper's public watch status of contract addresses mentioned in the message",
  // Ordinary chat turns, and the wallet and crypto turns where a contract is about to be used.
  contexts: ["general", "wallet", "crypto"],
  get: async (runtime, message) => {
    const found = [...new Set((message.content.text?.match(ADDRESS) ?? []).map((a) => a.toLowerCase()))].slice(0, 3);
    if (!found.length) return { text: "" };
    let client: SapperClient;
    try {
      client = sapperClient(runtime);
    } catch {
      return { text: "" };
    }
    const statuses = await Promise.all(found.map((a) => client.status(a).catch(() => null)));
    const known = statuses.filter((s) => s !== null);
    if (!known.length) return { text: "" };
    return {
      text: ["# Sapper watch status (public)", ...known.map((s) => `- ${statusText(s)}`)].join("\n"),
      values: { sapperWatched: known.filter((s) => s.watched).map((s) => s.address).join(",") },
      data: { sapper: known },
    };
  },
};

export const sapperPlugin: Plugin = {
  name: "sapper",
  description: "Checks whether Sapper watches a contract before the agent touches it, and buys one-off scans of contracts the agent's wallet controls.",
  config: {
    SAPPER_API_URL: DEFAULT_API_URL,
    SAPPER_CHAIN_ID: null,
    SAPPER_MAX_PRICE: null,
    SAPPER_LANE: null,
    SAPPER_APPROVE_PERMIT2: null,
    SAPPER_RPC_URL: null,
    SAPPER_RPC_CHAIN_ID: null,
    SAPPER_PRIVATE_KEY: null,
  },
  init: async (_config, runtime) => {
    const { chainId, key } = settings(runtime);
    if (chainId !== undefined) await coveredChain(runtime, chainId);
    // Registered here rather than listed, so an agent without a wallet has no scan action at all.
    if (key) runtime.registerAction(scanContract);
  },
  actions: [checkContractStatus, getScanResult],
  providers: [watchStatusProvider],
};

export default sapperPlugin;
