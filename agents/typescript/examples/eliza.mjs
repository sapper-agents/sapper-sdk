// An ElizaOS runtime with the Sapper plugin: the provider adds watch status to context, the actions scan and follow.
import { AgentRuntime } from "@elizaos/core";
import sapperPlugin, { sapperClient, sapperSigner } from "@sapper-agents/plugin-sapper";
import { privateKeyToAccount } from "viem/accounts";
import { call, env, reply, report, reserveRule, title, until } from "./demo.mjs";

process.env.SECRET_SALT ??= "sapper-example";
const runtime = new AgentRuntime({
  character: { name: "Treasurer", bio: ["Moves the team's treasury between vaults."], secrets: { SAPPER_API_URL: env.api, SAPPER_CHAIN_ID: String(env.chainId), SAPPER_PRIVATE_KEY: env.key, ...(env.lane ? { SAPPER_LANE: env.lane } : {}), SAPPER_APPROVE_PERMIT2: String(env.approve), SAPPER_RPC_URL: env.rpc, SAPPER_RPC_CHAIN_ID: String(env.chainId) } },
  logLevel: "fatal",
});
await runtime.registerPlugin(sapperPlugin);
const message = (text) => ({ entityId: runtime.agentId, roomId: runtime.agentId, content: { text } });
const action = (name) => runtime.actions.find((a) => a.name === name);
const run = async (name, text, parameters) => {
  call(name, parameters ?? { text });
  const out = await action(name).handler(runtime, message(text), undefined, parameters ? { parameters } : {}, async () => []);
  reply(out.text);
  return out.data ?? {};
};

title(`ElizaOS agent ${privateKeyToAccount(env.key).address}, plugin "${sapperPlugin.name}": ${runtime.actions.filter((a) => a.name.startsWith("SAPPER")).map((a) => a.name).join(", ")}`);
const text = `Should we move treasury funds into ${env.watched}, or keep them in our own vault ${env.own}?`;
call("SAPPER_WATCH_STATUS provider", { text: "user message naming two contracts" });
const context = await runtime.providers.find((p) => p.name === "SAPPER_WATCH_STATUS").get(runtime, message(text), {});
reply(context.text);
const { order } = await run("SAPPER_SCAN_CONTRACT", `Have Sapper scan our vault ${env.own}`, { contract: env.own, rules: [reserveRule(env.own)] });
await until(() => run("SAPPER_SCAN_RESULT", `How is Sapper order ${order} going?`), (r) => r.done && (r.reportReady || !r.found));
report(await sapperClient(runtime).openReport(order, sapperSigner(runtime)));
