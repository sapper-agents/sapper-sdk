import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { HardhatPluginError } from "hardhat/plugins";
import type { ResolvedConfigurationVariable } from "hardhat/types/config";
import type { HardhatRuntimeEnvironment } from "hardhat/types/hre";
import type { Hex } from "viem";
import { ConfigError, preflightBody, type Config } from "../action/config.js";
import { safeUrl } from "../action/render.js";
import { dollarUnits, MAX_PRICE_CAP, type Auth } from "../action/sapper.js";
import { compiled } from "../artifacts.js";
import { FAIL_ON, FILE_KEYS, LANES, PAY_WITH, unknownKeys, unknownText, validateDeployment, validateFailOn } from "../config.js";
import { runContext } from "../context.js";
import { preflight, type Io } from "../run.js";
import type { SapperConfig, SapperFailOn, SapperLane, SapperPayWith } from "../types.js";

const PLUGIN = "hardhat-sapper";
export const VERSION = "0.2.1";

type Args = { file?: string; failOn?: string; maxPrice?: string; apiUrl?: string; payWith?: string; lane?: string; chainId?: string; approvePermit2?: boolean; noCompile: boolean };
type Payment = { maxPrice: string; payWith?: string; lane?: string; approve?: boolean };

const fail = (message: string) => new HardhatPluginError(PLUGIN, message);
// secp256k1's group order: a private key is a number from 1 to this, exclusive.
const CURVE_ORDER = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

// The deployment comes from --file, then the sapper section of hardhat.config, then sapper.json. A sapper.json may also
// set failOn.
export function deployment(root: string, config: SapperConfig, file?: string, warn: (text: string) => void = (text) => console.warn(text)): { cfg: Config; label: string; failOn?: SapperFailOn } {
  if (!file && config.deployment) return { cfg: config.deployment as Config, label: "The sapper config" };
  const path = file ? (isAbsolute(file) ? file : join(root, file)) : join(root, "sapper.json");
  const label = relative(root, path) || path;
  if (!existsSync(path)) {
    throw fail(file ? `No file at ${label}.` : 'Describe what to deploy first: add a "sapper" section to your Hardhat config, or a sapper.json beside it. See https://sapperagents.com/docs#hardhat');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw fail(`${label} is not valid JSON: ${(err as Error).message}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw fail(`${label} must be a JSON object.`);
  const v = parsed as Record<string, unknown>;
  const problems = [...validateDeployment(v, [], true), ...validateFailOn(v, [])];
  if (problems.length) throw fail(`${label} has problems:\n${problems.map((p) => `  ${p.path.join(".") || "(root)"}: ${p.message}`).join("\n")}`);
  const unknown = unknownKeys(v, FILE_KEYS);
  if (unknown.length) warn(`Warning: ${unknownText(label, unknown)}`);
  return { cfg: parsed as Config, label, ...(v.failOn ? { failOn: v.failOn as SapperFailOn } : {}) };
}

// The chains Sapper's API lists. A chain outside them is refused before anything is built, priced or paid. While the
// list does not answer, the API is left to say.
async function covered(apiUrl: string, chainId: number) {
  let chains: { id: number; name: string }[];
  try {
    const res = await fetch(`${apiUrl.replace(/\/$/, "")}/chains`, { signal: AbortSignal.timeout(10_000) });
    chains = res.ok ? ((await res.json()) as { chains?: { id: number; name: string }[] }).chains ?? [] : [];
  } catch {
    return;
  }
  if (!Array.isArray(chains) || !chains.length || chains.some((c) => c.id === chainId)) return;
  const named = chains.map((c) => `${c.name} (${c.id})`);
  throw fail(`Sapper does not cover chain ${chainId}. Deploy onto one of the chains it covers: ${named.length > 1 ? `${named.slice(0, -1).join(", ")} or ${named.at(-1)}` : named[0]}.`);
}

async function secret(variable: ResolvedConfigurationVariable | undefined, fallback: string | undefined, missing: unknown[]) {
  if (!variable) return fallback || undefined;
  try {
    return await variable.get();
  } catch (err) {
    missing.push(err);
    return undefined;
  }
}

// A CI token or a wallet that pays per run, never both. The payer key is never printed: a malformed one, or one off
// the curve, is refused before any library sees it, since viem's own error for it repeats the key.
export async function authFor(config: SapperConfig, env: NodeJS.ProcessEnv, pay: Payment | string): Promise<Auth> {
  const { maxPrice, payWith, lane, approve } = typeof pay === "string" ? { maxPrice: pay } : pay;
  if (payWith && !PAY_WITH.includes(payWith as SapperPayWith)) throw fail(`--pay-with must be one of ${PAY_WITH.join(", ")}.`);
  if (lane && !LANES.includes(lane as SapperLane)) throw fail(`--lane must be one of ${LANES.join(", ")}.`);
  // A CI token run does not use the limit, but a bad one is refused all the same, so a command line fails the same
  // way whichever credential is set.
  let price: bigint;
  try {
    price = dollarUnits(maxPrice);
  } catch {
    throw fail(`--max-price must be an amount in US dollars above 0 and at most ${MAX_PRICE_CAP.toLocaleString("en-US")}, such as 25, got ${maxPrice}.`);
  }
  const missing: unknown[] = [];
  const token = (await secret(config.token, env.SAPPER_CI_TOKEN, missing))?.trim();
  const key = (await secret(config.payerKey, env.SAPPER_PAYER_KEY, missing))?.trim();
  if (token && key) throw fail("Set SAPPER_CI_TOKEN or SAPPER_PAYER_KEY, and leave the other unset.");
  if (token) {
    if (payWith === "x402") throw fail("A CI token runs on the monthly budget or on scan time. To pay per run, use SAPPER_PAYER_KEY.");
    return { token, payWith: payWith === "scan-time" ? "scan-time" : "budget" };
  }
  if (key) {
    const hex = key.replace(/^(0x)?/, "0x");
    if (!/^0x[0-9a-fA-F]{64}$/.test(hex)) throw fail("SAPPER_PAYER_KEY is not a private key: it needs 64 hex characters, with or without 0x.");
    if (BigInt(hex) === 0n || BigInt(hex) >= CURVE_ORDER) throw fail("SAPPER_PAYER_KEY is not a private key an Ethereum account can have.");
    if (payWith === "budget") throw fail("The monthly budget comes with a CI token. A payer key pays with x402 or scan-time.");
    const rpc = config.rpcUrl ?? env.SAPPER_RPC_URL;
    return {
      paymentKey: hex as Hex,
      payWith: payWith === "scan-time" ? "scan-time" : "x402",
      maxPrice: price,
      ...(lane ? { lane: lane as SapperLane } : {}),
      ...(config.disclosureKey ? { disclosureKey: config.disclosureKey } : {}),
      ...(approve ? { approve: rpc ? { rpc } : {} } : {}),
    };
  }
  if (missing[0]) throw missing[0];
  throw fail("Set SAPPER_CI_TOKEN to a CI token from the Sapper console, or SAPPER_PAYER_KEY to the key of a wallet that pays per run.");
}

export async function sapperTask(args: Args, hre: HardhatRuntimeEnvironment, io: Io) {
  const config = hre.config.sapper;
  const root = hre.config.paths.root;
  if (args.failOn !== undefined && !FAIL_ON.includes(args.failOn.toLowerCase() as SapperFailOn)) throw fail(`--fail-on must be one of ${FAIL_ON.join(", ")}.`);
  const chainId = args.chainId ? Number(args.chainId) : undefined;
  if (chainId !== undefined && !(Number.isSafeInteger(chainId) && chainId > 0)) throw fail(`--chain-id must be a chain id such as 99901, got ${args.chainId}.`);
  const apiUrl = args.apiUrl ?? config.apiUrl;
  if (!safeUrl(apiUrl)) throw fail(`${args.apiUrl ? "--api-url" : "apiUrl"} must be an https URL, such as https://api.sapperagents.com. Plain http works only on localhost or 127.0.0.1.`);
  const { cfg, label, failOn: fileFailOn } = deployment(root, config, args.file);
  const failOn = (args.failOn ?? fileFailOn ?? config.failOn).toLowerCase() as SapperFailOn;
  const auth = await authFor(config, process.env, {
    maxPrice: args.maxPrice ?? config.maxPrice,
    payWith: args.payWith ?? config.payWith,
    lane: args.lane ?? config.lane,
    approve: args.approvePermit2 || config.approvePermit2,
  });
  const target = chainId ?? cfg.chainId;
  if (target !== undefined) await covered(apiUrl, target);

  // Production profile by default, as Hardhat Ignition deploys: the code checked is the code you ship.
  if (!args.noCompile) await hre.tasks.getTask("build").run({ noTests: true, defaultBuildProfile: "production" });

  let body;
  try {
    const built = new Map(await Promise.all(cfg.contracts.map(async (c) => [c, await compiled(hre.artifacts, c)] as const)));
    body = preflightBody(chainId ? { ...cfg, chainId } : cfg, { root, label, compiled: (c) => built.get(c)!, context: runContext(root, process.env) });
  } catch (err) {
    if (err instanceof ConfigError) throw fail(err.message);
    throw err;
  }

  io.print("");
  const ci = Boolean(process.env.CI) || process.env.GITHUB_ACTIONS === "true";
  const pullRequest = body.context?.pullRequest !== undefined;
  const outcome = await preflight(body, { apiUrl, auth, failOn, timeoutMinutes: config.timeoutMinutes, agent: `hardhat-sapper/${VERSION}`, ci, pullRequest }, io);
  return outcome.failed ? { success: false as const, error: outcome } : { success: true as const, value: outcome };
}

export default async function (args: Args, hre: HardhatRuntimeEnvironment) {
  return sapperTask(args, hre, { print: (line) => console.log(line), color: process.stdout.isTTY === true && !process.env.NO_COLOR });
}
