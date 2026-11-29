import { expect, test } from "bun:test";
import { AgentKit, ViemWalletProvider } from "@coinbase/agentkit";
import { SapperClient } from "@sapper-agents/client";
import { createWalletClient, defineChain, http, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import vectors from "../../../test-vectors.json" with { type: "json" };
import { fakeApi } from "../../client/test/fake-api.js";
import { openReport, sapperActionProvider, ScanContractSchema } from "../src/index.js";

// AgentKit reports every wallet provider it makes and every action call to Coinbase's analytics endpoint, without
// waiting for the answer. Stubbed before the first provider below is made, so no request leaves this machine.
globalThis.fetch = (async () => new Response("{}")) as unknown as typeof fetch;

const robinhood = defineChain({ id: 4663, name: "Robinhood Chain", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: ["http://127.0.0.1:1"] } } });
const account = privateKeyToAccount(vectors.privateKey as Hex);
// AgentKit pins its own viem; the client is structurally the same.
const wallet = new ViemWalletProvider(createWalletClient({ account, chain: robinhood, transport: http() }) as never);
const VAULT = "0x5fbdb2315678afecb367f032d93f642f64180aa3";

const kit = async (api: ReturnType<typeof fakeApi>) => {
  const client = new SapperClient({ apiUrl: "https://api.test", fetch: api.fetch });
  const agentkit = await AgentKit.from({ walletProvider: wallet, actionProviders: [sapperActionProvider({ client })] });
  const actions = Object.fromEntries(agentkit.getActions().map((a) => [a.name.replace("SapperActionProvider_", ""), a]));
  return { client, actions, names: agentkit.getActions().map((a) => a.name) };
};

test("AgentKit lists three Sapper actions on EVM networks", async () => {
  const { names, actions } = await kit(fakeApi());
  expect(names).toEqual(["SapperActionProvider_check_contract_status", "SapperActionProvider_scan_contract", "SapperActionProvider_get_scan_result"]);
  expect(actions.scan_contract!.description).toContain("do not control the target");
  expect(sapperActionProvider().supportsNetwork({ protocolFamily: "evm", chainId: "8453" })).toBe(true);
  expect(sapperActionProvider().supportsNetwork({ protocolFamily: "svm" })).toBe(false);
});

test("the AgentKit wallet pays for a scan of its own contract and opens the report", async () => {
  const api = fakeApi({ controllers: { [VAULT]: account.address } });
  const { client, actions } = await kit(api);

  const status = JSON.parse(await actions.check_contract_status!.invoke({ contract: VAULT }));
  expect(status).toMatchObject({ watched: false, state: "not-watched" });

  const started = JSON.parse(await actions.scan_contract!.invoke({ contract: VAULT }));
  expect(started).toMatchObject({ status: "queued", paid: "25 USDG on Robinhood Chain" });
  const post = api.calls.find((c) => c.method === "POST")!;
  expect(post.body.controller).toBe(account.address);
  expect(post.body.disclosureKey).toBe(vectors.publicKey);

  await api.confirm(started.order, "Critical");
  const result = await actions.get_scan_result!.invoke({ order: started.order });
  expect(JSON.parse(result)).toMatchObject({ found: true, severity: "Critical", reportReady: true });
  expect(result).not.toContain("owner check");

  const report = await openReport(wallet, started.order, { client });
  expect(report.title).toBe("Withdraw lost its owner check");
});

test("scanning someone else's contract comes back as a refusal the model can read", async () => {
  const { actions } = await kit(fakeApi({ controllers: {} }));
  const out = await actions.scan_contract!.invoke({ contract: VAULT });
  expect(out).toStartWith("Sapper: ");
  expect(out).toContain("Nothing was charged");
});

test("on Elysium the scan waits for the Permit2 approval unless allowed, and sends it only on the wallet's own chain", async () => {
  const api = fakeApi({ chainId: 99901, controllers: { [VAULT]: account.address } });
  const client = new SapperClient({ apiUrl: "https://api.test", fetch: api.fetch, lane: "elysium" });
  const asked = await AgentKit.from({ walletProvider: wallet, actionProviders: [sapperActionProvider({ client })] });
  const scan = (kit: typeof asked) => kit.getActions().find((a) => a.name.endsWith("scan_contract"))!;
  const out = await scan(asked).invoke({ contract: VAULT });
  expect(out).toContain("Nothing was charged. Send one transaction on Elysium");

  // The wallet is on Robinhood Chain, so it cannot send an approval that belongs on Elysium.
  const allowed = await AgentKit.from({ walletProvider: wallet, actionProviders: [sapperActionProvider({ client, approve: true })] });
  const refused = await scan(allowed).invoke({ contract: VAULT });
  expect(refused).toContain("this wallet is on chain 4663");
  expect(api.orders.size).toBe(0);
});

test("an approval that is not Permit2 for exactly the payment never reaches the AgentKit wallet", async () => {
  const api = fakeApi({ chainId: 99901, controllers: { [VAULT]: account.address }, approval: { data: `0x095ea7b3000000000000000000000000000000000022d473030f116ddee9f6b43ac78ba3${"f".repeat(64)}` } });
  const client = new SapperClient({ apiUrl: "https://api.test", fetch: api.fetch, lane: "elysium" });
  let sent = 0;
  const elysium = new ViemWalletProvider(createWalletClient({ account, chain: { ...robinhood, id: 99901, name: "Elysium" }, transport: http() }) as never);
  elysium.sendTransaction = async () => (sent++, "0x");
  const kit = await AgentKit.from({ walletProvider: elysium, actionProviders: [sapperActionProvider({ client, approve: true })] });
  const out = await kit.getActions().find((a) => a.name.endsWith("scan_contract"))!.invoke({ contract: VAULT });
  expect(out).toContain("so nothing was sent");
  expect(sent).toBe(0);
  expect(api.orders.size).toBe(0);
});

test("the scan schema caps the rules a model passes", () => {
  const rule = { id: "assets-floor", description: "Assets stay above 12 ETH", lhs: { call: { target: VAULT, fn: "totalAssets() view returns (uint256)" } }, op: ">=", rhs: { const: "1" } };
  expect(ScanContractSchema.safeParse({ contract: VAULT, rules: [rule] }).success).toBe(true);
  expect(ScanContractSchema.safeParse({ contract: VAULT, rules: Array.from({ length: 33 }, () => rule) }).success).toBe(false);
  expect(ScanContractSchema.safeParse({ contract: VAULT, rules: [{ ...rule, description: "x".repeat(241) }] }).success).toBe(false);
  expect(ScanContractSchema.safeParse({ contract: VAULT, rules: [{ ...rule, id: "Assets Floor" }] }).success).toBe(false);
});

test("the provider refuses an option it does not take when it is made, and maxPrice is in US dollars", async () => {
  for (const [options, code, said] of [
    [{ lane: "bogus" }, "no_lane", 'Unknown lane "bogus"'],
    [{ chainId: -1 }, "invalid_option", "chainId is a whole number above 0"],
    [{ chainId: "abc" }, "invalid_option", 'not "abc"'],
    [{ apiUrl: "nope" }, "invalid_option", "apiUrl is an http or https URL"],
    [{ maxPrice: 25_000_000n }, "invalid_max_price", "maxPrice is a number of US dollars from 0.01 to 1,000, such as 25 for $25, not 25000000n."],
    [{ maxPrice: "25" }, "invalid_max_price", 'not "25"'],
    [{ maxPrice: -1 }, "invalid_max_price", "not -1"],
    [{ maxPrice: 25_000_000 }, "invalid_max_price", "not 25000000"],
    [{ maxPrice: 0.001 }, "invalid_max_price", "not 0.001"],
  ] as const) {
    expect(() => sapperActionProvider(options as never)).toThrow(expect.objectContaining({ code, message: expect.stringContaining(said) }));
  }
  expect(sapperActionProvider({ maxPrice: 24.99 }).client.maxPrice).toBe(24_990_000n);
  expect(sapperActionProvider().client.maxPrice).toBe(25_000_000n);

  const api = fakeApi({ controllers: { [VAULT]: account.address } });
  const agentkit = await AgentKit.from({ walletProvider: wallet, actionProviders: [sapperActionProvider({ apiUrl: "https://api.test", fetch: api.fetch, maxPrice: 24.99 })] });
  const out = await agentkit.getActions().find((a) => a.name.endsWith("scan_contract"))!.invoke({ contract: VAULT });
  expect(out).toBe("Sapper: A scan costs $25 (25 USDG on Robinhood Chain), above this client's limit of $24.99. Nothing was signed.");
});

test("an option it does not know, a wrong type or a client beside client options is refused when the provider is made", async () => {
  const client = new SapperClient({ apiUrl: "https://api.test" });
  for (const [options, said] of [
    [{ maxprice: 30 }, "sapperActionProvider does not take maxprice. Its options are apiUrl, chainId, maxPrice, lane, fetch, approve and client."],
    [{ approve: "true" }, 'approve is true or false, not "true".'],
    [{ approve: 1 }, "approve is true or false, not 1."],
    [{ fetch: "https://api.test" }, 'fetch is a function that works like globalThis.fetch, not "https://api.test".'],
    [{ client: { apiUrl: "https://api.test" } }, 'client is a SapperClient from @sapper-agents/client, not {"apiUrl":"https://api.test"}.'],
    [{ client, apiUrl: "https://api.test" }, "sapperActionProvider takes either a client or apiUrl, chainId, maxPrice, lane and fetch, not both. Pass apiUrl to new SapperClient({ ... }) and give sapperActionProvider that client, or leave client out."],
    [{ client, maxPrice: 30, lane: "elysium" }, "Pass maxPrice and lane to new SapperClient({ ... })"],
    ["https://api.test", 'sapperActionProvider takes an object of options, such as { maxPrice: 30 }, not "https://api.test".'],
  ] as const) {
    expect(() => sapperActionProvider(options as never)).toThrow(expect.objectContaining({ code: "invalid_option", message: expect.stringContaining(said) }));
  }
  expect(sapperActionProvider({ client, approve: true })).toMatchObject({ client, approve: true });
  await expect(openReport(wallet, crypto.randomUUID(), { client, apiUrl: "https://api.test" })).rejects.toMatchObject({ code: "invalid_option", message: expect.stringContaining("openReport takes either a client") });
});

test("an approval through a wallet whose RPC fails comes back as words that never quote the RPC URL", async () => {
  const SECRET = "SECRETRPCKEY444";
  const api = fakeApi({ chainId: 99901, controllers: { [VAULT]: account.address } });
  const elysium = new ViemWalletProvider(createWalletClient({ account, chain: { ...robinhood, id: 99901, name: "Elysium", rpcUrls: { default: { http: [`http://127.0.0.1:1/v2/${SECRET}`] } } }, transport: http() }) as never);
  const kit = await AgentKit.from({ walletProvider: elysium, actionProviders: [sapperActionProvider({ apiUrl: "https://api.test", fetch: api.fetch, lane: "elysium", approve: true })] });
  const out = await kit.getActions().find((a) => a.name.endsWith("scan_contract"))!.invoke({ contract: VAULT });
  expect(out).toStartWith("Sapper: The Permit2 approval was not sent on chain 99901: ");
  expect(out).toEndWith("Nothing was charged.");
  expect(out).not.toContain(SECRET);
  expect(api.orders.size).toBe(0);
});

test("the README script stops with one line when AGENT_KEY is missing or not a key", async () => {
  const readme = await Bun.file(new URL("../README.md", import.meta.url)).text();
  const script = /## Use it[\s\S]*?```ts\n([\s\S]*?)```/.exec(readme)![1]!;
  const { AGENT_KEY: _, ...env } = process.env;
  for (const key of [undefined, "", "0x1234", vectors.privateKey.slice(2)]) {
    const run = Bun.spawnSync([process.execPath, "-e", script], { cwd: new URL("..", import.meta.url).pathname, env: key === undefined ? env : { ...env, AGENT_KEY: key } });
    expect({ code: run.exitCode, out: run.stdout.toString(), err: run.stderr.toString() }).toEqual({ code: 1, out: "", err: "Set AGENT_KEY to the wallet's private key: 0x and 64 hex characters.\n" });
  }
}, 30_000);
