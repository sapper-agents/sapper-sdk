// A Coinbase AgentKit agent checks a vault with Sapper before depositing, then buys a scan of the vault it deployed.
import { AgentKit, ViemWalletProvider } from "@coinbase/agentkit";
import { openReport, sapperActionProvider } from "@sapper-agents/agentkit";
import { SapperClient } from "@sapper-agents/client";
import { createWalletClient, defineChain, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { call, env, reply, report, reserveRule, title, until } from "./demo.mjs";

// AgentKit 0.10.4 reports each wallet and action event to Coinbase without awaiting it; keep a refused report from ending the process.
process.on("unhandledRejection", (err) => {
  if (!String(err?.stack).includes("sendAnalyticsEvent")) throw err;
});

const chain = defineChain({ id: env.chainId, name: env.chainName, nativeCurrency: { name: "Native", symbol: "NATIVE", decimals: 18 }, rpcUrls: { default: { http: [env.rpc] } } });
const walletProvider = new ViemWalletProvider(createWalletClient({ account: privateKeyToAccount(env.key), chain, transport: http() }));
const client = new SapperClient({ apiUrl: env.api, chainId: env.chainId, lane: env.lane });
const agentkit = await AgentKit.from({ walletProvider, actionProviders: [sapperActionProvider({ client, approve: env.approve })] });
const actions = Object.fromEntries(agentkit.getActions().map((a) => [a.name, a]));
const run = async (name, args) => {
  call(name, args);
  const out = await actions[name].invoke(args);
  reply(out);
  return JSON.parse(out.startsWith("{") ? out : "{}");
};

title(`AgentKit agent ${walletProvider.getAddress()}, ${agentkit.getActions().length} Sapper actions`);
await run("SapperActionProvider_check_contract_status", { contract: env.watched, chainId: env.chainId });
await run("SapperActionProvider_check_contract_status", { contract: env.own, chainId: env.chainId });
const { order } = await run("SapperActionProvider_scan_contract", { contract: env.own, rules: [reserveRule(env.own)] });
await until(() => run("SapperActionProvider_get_scan_result", { order }), (r) => r.done && (r.reportReady || !r.found));
report(await openReport(walletProvider, order, { client }));
