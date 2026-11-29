import type { ConfigurationVariableResolver, HardhatConfig, HardhatUserConfig } from "hardhat/types/config";
import type { HardhatUserConfigValidationError } from "hardhat/types/hooks";
import { safeUrl } from "./action/render.js";
import { MAX_PRICE_CAP } from "./action/sapper.js";
import type { SapperConfig, SapperDeployment, SapperFailOn, SapperLane, SapperPayWith, SapperUserConfig } from "./types.js";

export const DEFAULT_API = "https://api.sapperagents.com";
export const FAIL_ON: readonly SapperFailOn[] = ["critical", "high", "medium", "low", "never"];
export const PAY_WITH: readonly SapperPayWith[] = ["budget", "x402", "scan-time"];
export const LANES: readonly SapperLane[] = ["base", "elysium", "sapr", "home"];

type Path = Array<string | number>;
type Problem = HardhatUserConfigValidationError;

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const ADDRESS_OR_REF = /^(0x[0-9a-fA-F]{40}|\$[A-Za-z_][A-Za-z0-9_]{0,63})$/;
const OPS = ["==", "!=", ">=", "<=", ">", "<"];
const SEVERITIES = ["Critical", "High", "Medium", "Low"];

// The keys a deployment description takes, in hardhat.config's sapper section and in a sapper.json. A sapper.json also
// takes failOn, and the GitHub Action's `out`, which the plugin does not read.
const DEPLOYMENT_KEYS = ["contracts", "setup", "rules", "watchTokens", "primary", "chainId"];
export const FILE_KEYS = [...DEPLOYMENT_KEYS, "failOn", "out"];
export const SECTION_KEYS = [...DEPLOYMENT_KEYS, "failOn", "maxPrice", "payWith", "lane", "approvePermit2", "rpcUrl", "timeoutMinutes", "apiUrl", "token", "payerKey", "disclosureKey"];

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

// The known key a mistyped one resembles: the same word in another case, or with or without a plural s.
const meant = (key: string, known: string[]) => known.find((k) => [key, `${key}s`, key.replace(/s$/, "")].some((c) => c.toLowerCase() === k.toLowerCase()));

/**
 * Keys the plugin does not read, each with the known key it resembles. TypeScript names these; in a JavaScript
 * config they would pass unnoticed.
 */
export function unknownKeys(v: Record<string, unknown>, known: string[]) {
  return Object.keys(v)
    .filter((k) => !known.includes(k))
    .map((key) => ({ key, meant: meant(key, known) }));
}

export const unknownText = (where: string, unknown: { key: string; meant?: string }[]) =>
  `${where} has ${unknown.length === 1 ? "a key" : "keys"} hardhat-sapper does not read, and ignores: ${unknown.map((u) => `${u.key}${u.meant ? ` (did you mean ${u.meant}?)` : ""}`).join(", ")}.`;
const isAmount = (v: unknown) => typeof v === "bigint" || (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) || (typeof v === "string" && /^\d+(\.\d+)?\s*(ether|gwei|wei)?$/.test(v.trim()));
const isConfigVariable = (v: unknown) => isObject(v) && v._type === "ConfigurationVariable" && typeof v.name === "string";

function operand(v: unknown, at: Path, out: Problem[]) {
  if (isObject(v) && isObject(v.call)) {
    if (typeof v.call.target !== "string" || !ADDRESS_OR_REF.test(v.call.target)) out.push({ path: [...at, "call", "target"], message: "Expected an address or a $ContractName reference." });
    if (typeof v.call.fn !== "string" || !v.call.fn.includes("(")) out.push({ path: [...at, "call", "fn"], message: 'Expected a view function signature, such as "owner() view returns (address)".' });
    if (v.call.args !== undefined && (!Array.isArray(v.call.args) || v.call.args.some((a) => typeof a !== "string"))) out.push({ path: [...at, "call", "args"], message: "Expected an array of strings." });
  } else if (!(isObject(v) && "const" in v && ["string", "number", "bigint"].includes(typeof v.const))) {
    out.push({ path: at, message: "Expected { call: { target, fn } } or { const: value }." });
  }
}

function rules(v: unknown, at: Path, out: Problem[]) {
  if (typeof v === "string") return;
  if (!Array.isArray(v)) return out.push({ path: at, message: "Expected a path to a rules file, or an array of rules." });
  v.forEach((r, i) => {
    if (!isObject(r)) return out.push({ path: [...at, i], message: "Expected a rule object." });
    if (typeof r.id !== "string" || !r.id) out.push({ path: [...at, i, "id"], message: "Expected a non-empty string." });
    if (typeof r.description !== "string") out.push({ path: [...at, i, "description"], message: "Expected a string." });
    if (typeof r.op !== "string" || !OPS.includes(r.op)) out.push({ path: [...at, i, "op"], message: `Expected one of ${OPS.join(" ")}.` });
    if (r.severity !== undefined && !SEVERITIES.includes(String(r.severity))) out.push({ path: [...at, i, "severity"], message: `Expected one of ${SEVERITIES.join(", ")}.` });
    operand(r.lhs, [...at, i, "lhs"], out);
    operand(r.rhs, [...at, i, "rhs"], out);
  });
}

/** Checks a deployment description: the `sapper` section of hardhat.config, or a sapper.json. */
export function validateDeployment(v: Record<string, unknown>, at: Path, required: boolean): Problem[] {
  const out: Problem[] = [];
  // "contract" for "contracts" leaves nothing to deploy, so it is an error where other unknown keys only warn.
  const misnamed = v.contracts === undefined ? Object.keys(v).find((k) => k !== "contracts" && meant(k, ["contracts"])) : undefined;
  if (misnamed) {
    out.push({ path: [...at, misnamed], message: `Unknown key. The contracts to deploy go in "contracts", an array such as [{ "name": "RewardsVault" }].` });
  } else if (v.contracts === undefined) {
    if (required) out.push({ path: [...at, "contracts"], message: "List at least one contract to deploy." });
  } else if (!Array.isArray(v.contracts) || v.contracts.length === 0) {
    out.push({ path: [...at, "contracts"], message: "Expected a non-empty array of contracts." });
  } else {
    v.contracts.forEach((c, i) => {
      if (!isObject(c)) return out.push({ path: [...at, "contracts", i], message: "Expected { name, args?, value?, path? }." });
      if (typeof c.name !== "string" || !IDENTIFIER.test(c.name)) out.push({ path: [...at, "contracts", i, "name"], message: "Expected a contract name, such as RewardsVault." });
      if (c.path !== undefined && (typeof c.path !== "string" || !c.path.endsWith(".sol"))) out.push({ path: [...at, "contracts", i, "path"], message: 'Expected a Solidity file, such as "contracts/Vault.sol".' });
      if (c.args !== undefined && !Array.isArray(c.args)) out.push({ path: [...at, "contracts", i, "args"], message: "Expected an array." });
      if (c.value !== undefined && !isAmount(c.value)) out.push({ path: [...at, "contracts", i, "value"], message: 'Expected an amount in wei, or with a unit such as "1 ether".' });
    });
  }
  if (v.setup !== undefined) {
    if (!Array.isArray(v.setup)) out.push({ path: [...at, "setup"], message: "Expected an array of calls." });
    else
      v.setup.forEach((s, i) => {
        if (!isObject(s)) return out.push({ path: [...at, "setup", i], message: "Expected { to, fn?, args?, value? }." });
        if (typeof s.to !== "string" || !ADDRESS_OR_REF.test(s.to)) out.push({ path: [...at, "setup", i, "to"], message: "Expected an address or a $ContractName reference." });
        if (s.fn !== undefined && (typeof s.fn !== "string" || !s.fn.includes("("))) out.push({ path: [...at, "setup", i, "fn"], message: 'Expected a function signature, such as "initialize(address)".' });
        if (s.args !== undefined && !Array.isArray(s.args)) out.push({ path: [...at, "setup", i, "args"], message: "Expected an array." });
        if (s.value !== undefined && !isAmount(s.value)) out.push({ path: [...at, "setup", i, "value"], message: 'Expected an amount in wei, or with a unit such as "1 ether".' });
      });
  }
  if (v.rules !== undefined) rules(v.rules, [...at, "rules"], out);
  if (v.watchTokens !== undefined && (!Array.isArray(v.watchTokens) || v.watchTokens.some((t) => typeof t !== "string" || !ADDRESS_OR_REF.test(t)))) {
    out.push({ path: [...at, "watchTokens"], message: "Expected an array of addresses or $ContractName references." });
  }
  if (v.chainId !== undefined && !(typeof v.chainId === "number" && Number.isSafeInteger(v.chainId) && v.chainId > 0)) out.push({ path: [...at, "chainId"], message: "Expected a chain id, such as 99901." });
  if (v.primary !== undefined && (typeof v.primary !== "string" || !IDENTIFIER.test(v.primary))) out.push({ path: [...at, "primary"], message: "Expected a contract name from contracts." });
  else if (typeof v.primary === "string" && Array.isArray(v.contracts) && !v.contracts.some((c) => isObject(c) && c.name === v.primary)) {
    out.push({ path: [...at, "primary"], message: `${v.primary} is not one of the contracts listed.` });
  }
  return out;
}

/** A failOn from hardhat.config or a sapper.json. */
export function validateFailOn(v: Record<string, unknown>, at: Path): Problem[] {
  return v.failOn !== undefined && !FAIL_ON.includes(v.failOn as SapperFailOn) ? [{ path: [...at, "failOn"], message: `Expected one of ${FAIL_ON.join(", ")}.` }] : [];
}

export async function validateSapperConfig(userConfig: HardhatUserConfig, warn: (text: string) => void = (text) => console.warn(text)): Promise<Problem[]> {
  const v: unknown = userConfig.sapper;
  if (v === undefined) return [];
  if (!isObject(v)) return [{ path: ["sapper"], message: "Expected an object." }];
  const out = [...validateDeployment(v, ["sapper"], false), ...validateFailOn(v, ["sapper"])];
  const unknown = unknownKeys(v, SECTION_KEYS).filter((u) => !out.some((p) => p.path[1] === u.key));
  if (unknown.length) warn(`Warning: ${unknownText("The sapper section of the Hardhat config", unknown)}`);
  if (v.maxPrice !== undefined && !(/^\d+(\.\d{1,6})?$/.test(String(v.maxPrice)) && Number(v.maxPrice) > 0 && Number(v.maxPrice) <= MAX_PRICE_CAP)) {
    out.push({ path: ["sapper", "maxPrice"], message: `Expected an amount in US dollars above 0 and at most ${MAX_PRICE_CAP.toLocaleString("en-US")}, such as 25.` });
  }
  if (v.payWith !== undefined && !PAY_WITH.includes(v.payWith as SapperPayWith)) out.push({ path: ["sapper", "payWith"], message: `Expected one of ${PAY_WITH.join(", ")}.` });
  if (v.lane !== undefined && !LANES.includes(v.lane as SapperLane)) out.push({ path: ["sapper", "lane"], message: `Expected one of ${LANES.join(", ")}.` });
  if (v.approvePermit2 !== undefined && typeof v.approvePermit2 !== "boolean") out.push({ path: ["sapper", "approvePermit2"], message: "Expected true or false." });
  if (v.rpcUrl !== undefined && !(typeof v.rpcUrl === "string" && URL.canParse(v.rpcUrl) && /^https?:$/.test(new URL(v.rpcUrl).protocol))) out.push({ path: ["sapper", "rpcUrl"], message: "Expected an http or https URL." });
  if (v.timeoutMinutes !== undefined && !(typeof v.timeoutMinutes === "number" && v.timeoutMinutes > 0)) out.push({ path: ["sapper", "timeoutMinutes"], message: "Expected a positive number of minutes." });
  if (v.apiUrl !== undefined && !safeUrl(v.apiUrl)) out.push({ path: ["sapper", "apiUrl"], message: "Expected an https URL. Plain http works only on localhost or 127.0.0.1." });
  for (const key of ["token", "payerKey"] as const) {
    if (v[key] !== undefined && typeof v[key] !== "string" && !isConfigVariable(v[key])) out.push({ path: ["sapper", key], message: 'Expected a string or configVariable("…").' });
  }
  if (v.disclosureKey !== undefined && !(typeof v.disclosureKey === "string" && /^[A-Za-z0-9_-]{43}$/.test(v.disclosureKey))) {
    out.push({ path: ["sapper", "disclosureKey"], message: "Expected a 43-character base64url X25519 public key." });
  }
  return out;
}

export function resolveSapper(user: SapperUserConfig | undefined, resolveVariable: ConfigurationVariableResolver): SapperConfig {
  const u = user ?? {};
  const deployment: SapperDeployment | undefined = u.contracts
    ? { contracts: u.contracts, setup: u.setup, rules: u.rules, watchTokens: u.watchTokens, primary: u.primary, ...(u.chainId ? { chainId: u.chainId } : {}) }
    : undefined;
  return {
    ...(deployment ? { deployment } : {}),
    failOn: u.failOn ?? "high",
    maxPrice: String(u.maxPrice ?? "25"),
    ...(u.payWith ? { payWith: u.payWith } : {}),
    ...(u.lane ? { lane: u.lane } : {}),
    approvePermit2: u.approvePermit2 ?? false,
    ...(u.rpcUrl ? { rpcUrl: u.rpcUrl } : {}),
    timeoutMinutes: u.timeoutMinutes ?? 30,
    apiUrl: u.apiUrl ?? DEFAULT_API,
    ...(u.token !== undefined ? { token: resolveVariable(u.token) } : {}),
    ...(u.payerKey !== undefined ? { payerKey: resolveVariable(u.payerKey) } : {}),
    ...(u.disclosureKey ? { disclosureKey: u.disclosureKey } : {}),
  };
}

export async function resolveSapperConfig(userConfig: HardhatUserConfig, partial: HardhatConfig, resolveVariable: ConfigurationVariableResolver): Promise<HardhatConfig> {
  return { ...partial, sapper: resolveSapper(userConfig.sapper, resolveVariable) };
}
