import { expect, test } from "bun:test";
import { AgentRuntime, type Content, type Memory } from "@elizaos/core";
import { getAddress, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import vectors from "../../../test-vectors.json" with { type: "json" };
import { fakeApi } from "../../client/test/fake-api.js";
import { sapperPlugin, scanContract } from "../src/index.js";
import { openSapperReport } from "./report.js";

process.env.SECRET_SALT ??= "sapper-plugin-tests";
const owner = privateKeyToAccount(vectors.privateKey as Hex);
const VAULT = "0x5fbdb2315678afecb367f032d93f642f64180aa3";
const WATCHED = "0x00000000000000000000000000000000000000aa";

async function agent(api: ReturnType<typeof fakeApi>, secrets: Record<string, string> = {}, warnings: string[] = []) {
  const runtime = new AgentRuntime({ character: { name: "Treasurer", bio: ["Runs the treasury"], secrets: { SAPPER_API_URL: "https://api.test", ...secrets } } as never, fetch: api.fetch as never, logLevel: "fatal" });
  const warn = runtime.logger.warn.bind(runtime.logger);
  runtime.logger.warn = ((...args: unknown[]) => (warnings.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ")), warn(...(args as [string])))) as typeof runtime.logger.warn;
  await runtime.registerPlugin(sapperPlugin);
  const action = (name: string) => runtime.actions.find((a) => a.name === name)!;
  const said: Content[] = [];
  const callback = async (c: Content) => (said.push(c), []);
  const message = (text: string) => ({ content: { text } }) as Memory;
  return { runtime, action, said, callback, message };
}

test("the provider adds public watch status for addresses in the message", async () => {
  const { runtime, message } = await agent(fakeApi({ watched: [WATCHED] }));
  const provider = runtime.providers.find((p) => p.name === "SAPPER_WATCH_STATUS")!;
  const out = await provider.get(runtime, message(`Should we deposit into ${WATCHED} or ${VAULT}?`), {} as never);
  expect(out.text).toContain(`Sapper watches ${getAddress(WATCHED)}`);
  expect(out.text).toContain(`Sapper does not watch ${getAddress(VAULT)}`);
  expect(out.values).toEqual({ sapperWatched: getAddress(WATCHED) });
  expect((await provider.get(runtime, message("hello"), {} as never)).text).toBe("");
});

test("the scan action is registered only when the owner set a wallet", async () => {
  const api = fakeApi();
  const names = (runtime: AgentRuntime) => runtime.actions.map((a) => a.name).filter((n) => n.startsWith("SAPPER_")).sort();
  const without = await agent(api);
  expect(names(without.runtime)).toEqual(["SAPPER_CHECK_CONTRACT", "SAPPER_SCAN_RESULT"]);
  const withKey = await agent(api, { SAPPER_PRIVATE_KEY: vectors.privateKey });
  expect(names(withKey.runtime)).toEqual(["SAPPER_CHECK_CONTRACT", "SAPPER_SCAN_CONTRACT", "SAPPER_SCAN_RESULT"]);
  expect(await withKey.action("SAPPER_SCAN_CONTRACT").validate(withKey.runtime, withKey.message(""), undefined)).toBe(true);
  // A runtime that never had a wallet keeps none: the action is registered per runtime, not on the shared plugin.
  expect(names((await agent(api)).runtime)).toEqual(["SAPPER_CHECK_CONTRACT", "SAPPER_SCAN_RESULT"]);
});

test("check, scan and result run through the runtime's actions without finding detail", async () => {
  const api = fakeApi({ controllers: { [VAULT]: owner.address } });
  const { runtime, action, said, callback, message } = await agent(api, { SAPPER_PRIVATE_KEY: vectors.privateKey });

  const status = await action("SAPPER_CHECK_CONTRACT").handler(runtime, message(`check ${VAULT}`), undefined, {}, callback);
  expect(status).toMatchObject({ success: true, data: { watched: false } });

  const scan = await action("SAPPER_SCAN_CONTRACT").handler(runtime, message("scan our vault"), undefined, { parameters: { contract: VAULT } }, callback);
  expect(scan.success).toBe(true);
  const order = (scan.data as { order: string }).order;
  expect(api.calls.find((c) => c.method === "POST")!.body.controller).toBe(owner.address);

  await api.confirm(order, "High");
  const result = await action("SAPPER_SCAN_RESULT").handler(runtime, message(`how is ${order} going?`), undefined, {}, callback);
  expect(result).toMatchObject({ success: true, data: { found: true, severity: "High", reportReady: true } });
  expect(JSON.stringify([status, scan, result, said])).not.toContain("owner check");
  expect(said.map((c) => c.actions![0])).toEqual(["SAPPER_CHECK_CONTRACT", "SAPPER_SCAN_CONTRACT", "SAPPER_SCAN_RESULT"]);
});

test("a contract the wallet does not control is refused with a readable reason", async () => {
  const { runtime, action, callback, message } = await agent(fakeApi({ controllers: {} }), { SAPPER_PRIVATE_KEY: vectors.privateKey });
  const out = await action("SAPPER_SCAN_CONTRACT").handler(runtime, message(`scan ${VAULT}`), undefined, {}, callback);
  expect(out.success).toBe(false);
  expect(out.text).toContain("Nothing was charged");
});

test("the price cap is in US dollars, and the scan names the lane it paid", async () => {
  const api = fakeApi({ controllers: { [VAULT]: owner.address } });
  const capped = await agent(api, { SAPPER_PRIVATE_KEY: vectors.privateKey, SAPPER_MAX_PRICE: "24.99" });
  const refused = await capped.action("SAPPER_SCAN_CONTRACT").handler(capped.runtime, capped.message(`scan ${VAULT}`), undefined, {}, capped.callback);
  expect(refused).toMatchObject({ success: false, data: { code: "price_too_high" } });
  expect(refused.text).toContain("above this client's limit of $24.99");

  const paying = await agent(api, { SAPPER_PRIVATE_KEY: vectors.privateKey, SAPPER_MAX_PRICE: "25" });
  const scan = await paying.action("SAPPER_SCAN_CONTRACT").handler(paying.runtime, paying.message(`scan ${VAULT}`), undefined, {}, paying.callback);
  expect(scan).toMatchObject({ success: true, data: { paid: "25 USDG on Robinhood Chain" } });
});

test("a bad setting stops the agent at startup with the setting's name, and the provider never throws", async () => {
  for (const [key, value, said] of [
    ["SAPPER_CHAIN_ID", "elysium", 'SAPPER_CHAIN_ID must be a chain id such as 99901, got "elysium".'],
    ["SAPPER_CHAIN_ID", "10", 'SAPPER_CHAIN_ID must be a chain Sapper covers, got "10". It covers Elysium (99901), Robinhood Chain (4663), Base (8453), Arbitrum One (42161) and Ethereum (1).'],
    ["SAPPER_LANE", "usdt", 'SAPPER_LANE must be one of base, elysium, sapr, home, got "usdt".'],
    ["SAPPER_MAX_PRICE", "twenty", 'SAPPER_MAX_PRICE must be an amount in US dollars from 0.01 to 1,000, such as 25, got "twenty".'],
    ["SAPPER_MAX_PRICE", "0", 'got "0".'],
    ["SAPPER_MAX_PRICE", "-5", 'got "-5".'],
    ["SAPPER_MAX_PRICE", "25000000", 'got "25000000".'],
    ["SAPPER_RPC_CHAIN_ID", "-1", 'SAPPER_RPC_CHAIN_ID must be a chain id such as 99901, got "-1".'],
    ["SAPPER_PRIVATE_KEY", "0x1234", "SAPPER_PRIVATE_KEY is not a private key: it needs 64 hex characters, with or without 0x."],
    ["SAPPER_PRIVATE_KEY", `0x${"f".repeat(64)}`, "SAPPER_PRIVATE_KEY is not a private key an Ethereum account can have."],
    ["SAPPER_PRIVATE_KEY", `0x${"0".repeat(64)}`, "SAPPER_PRIVATE_KEY is not a private key an Ethereum account can have."],
    ["SAPPER_API_URL", "not a url", "SAPPER_API_URL must be an https URL such as https://api.sapperagents.com; plain http works only on localhost or 127.0.0.1."],
    ["SAPPER_API_URL", "http://api.example.com", "SAPPER_API_URL must be an https URL"],
    ["SAPPER_RPC_URL", "ftp://u:SECRETRPCKEY444@rpc.example.com", "SAPPER_RPC_URL must be an http or https URL."],
    ["SAPPER_APPROVE_PERMIT2", "yes", 'SAPPER_APPROVE_PERMIT2 must be true or false, got "yes".'],
  ]) {
    const err = await agent(fakeApi(), { [key!]: value! }).catch((e) => e);
    expect(err.message).toContain(said!);
    expect(err.message).not.toContain("SECRETRPCKEY444");
    if (key === "SAPPER_PRIVATE_KEY") expect(err.message).not.toContain(BigInt(value!).toString());
  }
  for (const [key, value] of [["SAPPER_CHAIN_ID", "4663"], ["SAPPER_APPROVE_PERMIT2", "TRUE"], ["SAPPER_APPROVE_PERMIT2", "False"], ["SAPPER_API_URL", "http://127.0.0.1:8800"], ["SAPPER_MAX_PRICE", "$30"], ["SAPPER_PRIVATE_KEY", vectors.privateKey.slice(2)]]) {
    await agent(fakeApi(), { [key!]: value! });
  }
  // While the chain list does not answer, the agent starts.
  const listless = await agent(fakeApi({ answers: { "/chains": () => new Response("Bad gateway", { status: 502 }) } }), { SAPPER_CHAIN_ID: "10" });
  expect(listless.runtime.plugins.some((p) => p.name === "sapper")).toBe(true);
  // A setting changed to a bad value after startup leaves the context without Sapper's status.
  const { runtime, message } = await agent(fakeApi());
  runtime.setSetting("SAPPER_LANE", "usdt");
  expect(await runtime.providers.find((p) => p.name === "SAPPER_WATCH_STATUS")!.get(runtime, message(`is ${VAULT} watched?`), {} as never)).toEqual({ text: "" });
});

test("an action never throws, and an RPC failure is told without the RPC URL", async () => {
  const SECRET = "SECRETRPCKEY444";
  const api = fakeApi({ chainId: 99901, controllers: { [VAULT]: owner.address } });
  const { runtime, action, said, callback, message } = await agent(api, { SAPPER_PRIVATE_KEY: vectors.privateKey, SAPPER_LANE: "elysium", SAPPER_APPROVE_PERMIT2: "true", SAPPER_RPC_URL: `http://127.0.0.1:1/v2/${SECRET}` });
  const out = await action("SAPPER_SCAN_CONTRACT").handler(runtime, message(`scan ${VAULT}`), undefined, {}, callback);
  expect(out).toMatchObject({ success: false, data: { code: "unavailable" } });
  expect(out.text).toStartWith("Sapper: The RPC endpoint for Elysium did not answer, so the Permit2 approval was not sent");
  expect(JSON.stringify([out.text, String(out.error), said])).not.toContain(SECRET);

  runtime.setSetting("SAPPER_LANE", "usdt");
  const unexpected = await action("SAPPER_SCAN_CONTRACT").handler(runtime, message(`scan ${VAULT}`), undefined, {}, callback);
  expect(unexpected).toMatchObject({ success: false, text: 'Sapper: SAPPER_LANE must be one of base, elysium, sapr, home, got "usdt".', data: { code: "invalid_option" } });
});

test("every failure an action reports starts with Sapper:, a missing address or order included", async () => {
  const { runtime, action, said, callback, message } = await agent(fakeApi({ chainId: 99901 }));
  // As a host that lists the scan action itself would, so its answer without a wallet is tested too.
  runtime.registerAction(scanContract);
  const texts: string[] = [];
  for (const name of ["SAPPER_CHECK_CONTRACT", "SAPPER_SCAN_CONTRACT", "SAPPER_SCAN_RESULT"]) {
    const out = await action(name).handler(runtime, message("hello"), undefined, {}, callback);
    expect(out!.success).toBe(false);
    texts.push(out!.text!);
  }
  expect(texts).toEqual([
    "Sapper: No contract address in the message. Give the address of the contract to check.",
    "Sapper: No contract address in the message. Give the address of a contract this agent's wallet controls.",
    "Sapper: No scan order id in the message. Give the order id the scan returned.",
  ]);
  const noWallet = await action("SAPPER_SCAN_CONTRACT").handler(runtime, message(`scan ${VAULT}`), undefined, {}, callback);
  expect(noWallet).toMatchObject({ success: false, text: "Sapper: No wallet is set for paid scans. Set SAPPER_PRIVATE_KEY to the key that controls your contract.", data: { code: "no_signer" } });
  const elsewhere = await action("SAPPER_CHECK_CONTRACT").handler(runtime, message(`check ${VAULT}`), undefined, { parameters: { chainId: 10 } }, callback);
  expect(elsewhere).toMatchObject({ success: false, data: { code: "unsupported_chain" } });
  expect(elsewhere!.text).toStartWith("Sapper: Chain 10 is not a chain Sapper covers. It covers Elysium (99901)");
  for (const c of said) expect(c.text).toStartWith("Sapper: ");
});

test("the provider declares its contexts, so ElizaOS registers it without a warning", async () => {
  const warnings: string[] = [];
  const { runtime } = await agent(fakeApi(), {}, warnings);
  expect(runtime.providers.find((p) => p.name === "SAPPER_WATCH_STATUS")!.contexts).toEqual(["general", "wallet", "crypto"]);
  expect(warnings.filter((w) => w.includes("SAPPER"))).toEqual([]);
});

test("the README's report snippet opens a report with the agent's wallet, and says when there is none", async () => {
  const readme = await Bun.file(new URL("../README.md", import.meta.url)).text();
  const snippet = /## Reports[\s\S]*?```ts\n([\s\S]*?)```/.exec(readme)?.[1];
  expect(snippet).toBe(await Bun.file(new URL("./report.ts", import.meta.url)).text());

  const api = fakeApi({ controllers: { [VAULT]: owner.address } });
  const paid = await agent(api, { SAPPER_PRIVATE_KEY: vectors.privateKey });
  const scan = await paid.action("SAPPER_SCAN_CONTRACT").handler(paid.runtime, paid.message(`scan ${VAULT}`), undefined, {}, paid.callback);
  const order = (scan!.data as { order: string }).order;
  await api.confirm(order, "High");
  expect((await openSapperReport(paid.runtime, order)).title).toBe("Withdraw lost its owner check");

  const unpaid = await agent(api);
  await expect(openSapperReport(unpaid.runtime, order)).rejects.toThrow("Set SAPPER_PRIVATE_KEY to the key of the wallet that bought the scan.");
});

test("rules past a scan's limits are refused before anything is signed", async () => {
  const api = fakeApi({ controllers: { [VAULT]: owner.address } });
  const { runtime, action, callback, message } = await agent(api, { SAPPER_PRIVATE_KEY: vectors.privateKey });
  const rule = { id: "assets-floor", description: "Assets stay above 12 ETH", lhs: { call: { target: VAULT, fn: "totalAssets() view returns (uint256)", args: [] } }, op: ">=", rhs: { const: "1" } };
  const out = await action("SAPPER_SCAN_CONTRACT").handler(runtime, message(`scan ${VAULT}`), undefined, { parameters: { contract: VAULT, rules: Array.from({ length: 33 }, () => rule) } }, callback);
  expect(out).toMatchObject({ success: false, data: { code: "invalid_rules" } });
  expect(out.text).toContain("A scan tests at most 32 rules, and these are 33.");
  expect(api.calls.some((c) => c.method === "POST")).toBe(false);
});
