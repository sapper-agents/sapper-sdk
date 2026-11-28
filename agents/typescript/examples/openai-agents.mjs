// OpenAI Agents SDK function tools, run through the SDK's own invoke path with no model attached.
import { RunContext } from "@openai/agents";
import { SapperClient, signerFromAccount } from "@sapper-agents/client";
import { sapperTools } from "@sapper-agents/client/openai-agents";
import { privateKeyToAccount } from "viem/accounts";
import { call, env, reply, report, reserveRule, title, until } from "./demo.mjs";

const account = privateKeyToAccount(env.key);
const signer = signerFromAccount(account, { rpcUrls: { [env.chainId]: env.rpc } });
const client = new SapperClient({ apiUrl: env.api, chainId: env.chainId, lane: env.lane });
const tools = Object.fromEntries(sapperTools({ client, signer, approve: env.approve }).map((t) => [t.name, t]));
const ctx = new RunContext();
const run = async (name, args) => {
  call(name, args);
  const out = await tools[name].invoke(ctx, JSON.stringify(args));
  reply(out);
  return JSON.parse(out.startsWith("{") ? out : "{}");
};

title(`OpenAI Agents SDK agent ${account.address}, tools: ${Object.keys(tools).join(", ")}`);
await run("sapper_check_contract", { contract: env.watched, chainId: env.chainId });
await run("sapper_check_contract", { contract: env.own, chainId: env.chainId });
const { order } = await run("sapper_scan_contract", { contract: env.own, rules: [{ ...reserveRule(env.own), severity: null }], scanTime: null });
await until(() => run("sapper_scan_result", { order }), (r) => r.done && (r.reportReady || !r.found));
report(await client.openReport(order, signer));
