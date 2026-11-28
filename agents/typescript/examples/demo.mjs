// Shared by the example agents: settings from the environment and a readable transcript.
const api = process.env.SAPPER_API_URL ?? "https://api.sapperagents.com";
// The chain Sapper settles on, where one-off scans run, unless SAPPER_CHAIN_ID names another.
const chains = await (await fetch(`${api}/chains`)).json();
export const env = {
  api,
  chainId: Number(process.env.SAPPER_CHAIN_ID ?? chains.settlement),
  chainName: chains.chains?.find((c) => c.id === chains.settlement)?.name ?? `Chain ${chains.settlement}`,
  lane: process.env.SAPPER_LANE,
  approve: process.env.SAPPER_APPROVE_PERMIT2 === "true",
  rpc: process.env.RPC_URL ?? "http://127.0.0.1:8545",
  key: process.env.AGENT_KEY,
  watched: process.env.WATCHED,
  own: process.env.OWN,
};
if (!env.key || !env.watched || !env.own) throw new Error("Set AGENT_KEY, WATCHED and OWN (see agents/README.md).");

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
export async function until(fn, done, every = 3000) {
  for (;;) {
    const out = await fn();
    if (done(out)) return out;
    await new Promise((r) => setTimeout(r, every));
  }
}
export function report(r) {
  console.log(`${dim("■")} Report opened on this machine with the agent's key: ${bold(r.severity)} · ${r.title} · ${r.measurement?.reason ?? ""} · reproduction ${r.reproduction.split("\n").length} lines${r.patch ? " · patch drafted" : ""}`);
}
