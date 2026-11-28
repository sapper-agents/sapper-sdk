// Shared by the example agents: settings from the environment and a readable transcript.
import { DEFAULT_API_URL, privateKey, SapperClient } from "@sapper-agents/client";

const fail = (message) => {
  console.error(message);
  process.exit(1);
};
const { AGENT_KEY, WATCHED: watched, OWN: own } = process.env;
if (!AGENT_KEY || !watched || !own) fail("Set AGENT_KEY, WATCHED and OWN (see agents/README.md).");
const approve = (process.env.SAPPER_APPROVE_PERMIT2 ?? "false").trim().toLowerCase();
if (approve !== "true" && approve !== "false") fail(`SAPPER_APPROVE_PERMIT2 must be true or false, got "${process.env.SAPPER_APPROVE_PERMIT2}".`);
const chosen = process.env.SAPPER_CHAIN_ID;
if (chosen !== undefined && !/^[1-9]\d*$/.test(chosen)) fail(`SAPPER_CHAIN_ID must be a chain id such as 99901, got "${chosen}".`);
const api = process.env.SAPPER_API_URL ?? DEFAULT_API_URL;
// The chain Sapper settles on, where one-off scans run, unless SAPPER_CHAIN_ID names another. The client's messages
// say what went wrong, including a route Sapper has not opened yet, and never repeat the key.
let key, home;
try {
  key = privateKey(AGENT_KEY, "AGENT_KEY");
  home = await new SapperClient({ apiUrl: api }).home();
} catch (err) {
  fail(err.message);
}
const chainId = Number(chosen ?? home.chainId);
export const env = {
  api,
  chainId,
  chainName: chainId === home.chainId ? home.chain : (home.chains.find((c) => c.id === chainId)?.name ?? `Chain ${chainId}`),
  lane: process.env.SAPPER_LANE,
  approve: approve === "true",
  rpc: process.env.RPC_URL ?? "http://127.0.0.1:8545",
  key,
  watched,
  own,
};

// The agent's own invariant for the vault it deployed: assets never fall below the 12 ETH reserve.
export const reserveRule = (vault) => ({ id: "rule-1", description: "Vault assets never fall below the 12 ETH reserve", lhs: { call: { target: vault, fn: "totalAssets() view returns (uint256)", args: [] } }, op: ">=", rhs: { const: "12000000000000000000" } });

const dim = (s) => `\x1b[2m${s}\x1b[0m`;
const bold = (s) => `\x1b[1m${s}\x1b[0m`;
const short = (v) => (typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v) ? `${v.slice(0, 6)}…${v.slice(-4)}` : v);
const summary = (out) => {
  try {
    return JSON.parse(out).summary ?? out;
  } catch {
    return out;
  }
};

export function title(text) {
  console.log(`\n${bold(text)}`);
}
export function call(tool, args) {
  console.log(`${dim("→")} ${tool} ${dim(JSON.stringify(args, (k, v) => (k === "rules" ? `[${v.length} rule]` : short(v))))}`);
}
export function reply(out) {
  console.log(`${dim("←")} ${summary(out)}`);
}
// Polls until `done`, for 20 minutes at most: scans usually finish within minutes.
export async function until(fn, done, every = 3000, timeoutMs = 20 * 60_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const out = await fn();
    if (done(out)) return out;
    if (Date.now() > deadline) throw new Error(`Gave up after ${timeoutMs / 60_000} minutes. The scan keeps running; ask for its result again later.`);
    await new Promise((r) => setTimeout(r, every));
  }
}
export function report(r) {
  console.log(`${dim("■")} Report opened on this machine with the agent's key: ${bold(r.severity)} · ${r.title} · ${r.measurement?.reason ?? ""} · reproduction ${r.reproduction.split("\n").length} lines${r.patch ? " · patch drafted" : ""}`);
}
