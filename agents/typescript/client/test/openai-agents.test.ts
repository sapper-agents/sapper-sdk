import { expect, test } from "bun:test";
import { RunContext } from "@openai/agents";
import { privateKeyToAccount } from "viem/accounts";
import type { Hex } from "viem";
import { cleanRules, SapperClient, signerFromAccount } from "../src/index.js";
import { sapperTools } from "../src/openai-agents.js";
import ruleVectors from "../../../rule-vectors.json" with { type: "json" };
import vectors from "../../../test-vectors.json" with { type: "json" };
import { fakeApi } from "./fake-api.js";

const owner = privateKeyToAccount(vectors.privateKey as Hex);
const VAULT = "0x5fbdb2315678afecb367f032d93f642f64180aa3";

test("without a wallet the agent gets the free tools only", () => {
  expect(sapperTools().map((t) => t.name)).toEqual(["sapper_check_contract", "sapper_scan_result"]);
  const tools = sapperTools({ signer: signerFromAccount(owner) });
  expect(tools.map((t) => t.name)).toEqual(["sapper_check_contract", "sapper_scan_result", "sapper_scan_contract"]);
  const scan = tools[2]!;
  expect(scan.type === "function" && scan.description).toContain("do not control the target");
  expect(scan.type === "function" && scan.strict).toBe(true);
  expect(scan.type === "function" && Object.keys((scan.parameters as { properties: object }).properties)).toEqual(["contract", "rules", "scanTime"]);
});

test("on Elysium the scan tool returns the Permit2 approval for the owner to send, with nothing charged", async () => {
  const api = fakeApi({ chainId: 99901, controllers: { [VAULT]: owner.address } });
  const client = new SapperClient({ apiUrl: "https://api.test", fetch: api.fetch, lane: "elysium" });
  const [, , scan] = sapperTools({ client, signer: signerFromAccount(owner) }) as any[];
  const out = await scan.invoke(new RunContext(), JSON.stringify({ contract: VAULT, rules: null, scanTime: null }));
  expect(out).toStartWith("Sapper: ");
  expect(out).toContain("Nothing was charged. Send one transaction on Elysium");
  expect(api.orders.size).toBe(0);
});

test("tools run through the SDK's invoke path and keep finding detail out", async () => {
  const api = fakeApi({ controllers: { [VAULT]: owner.address } });
  const client = new SapperClient({ apiUrl: "https://api.test", fetch: api.fetch });
  const [check, result, scan] = sapperTools({ client, signer: signerFromAccount(owner) }) as any[];
  const ctx = new RunContext();

  const status = JSON.parse(await check.invoke(ctx, JSON.stringify({ contract: VAULT, chainId: null })));
  expect(status.summary).toContain("does not watch");

  const rule = { id: "assets-floor", description: "Assets stay above 12 ETH", lhs: { call: { target: VAULT, fn: "totalAssets() view returns (uint256)", args: [] } }, op: ">=", rhs: { const: "12000000000000000000" }, severity: null };
  const started = JSON.parse(await scan.invoke(ctx, JSON.stringify({ contract: VAULT, rules: [rule], scanTime: null })));
  expect(started.summary).toContain("Scan started");
  expect(started.paid).toBe("25 USDG on Robinhood Chain");
  const sent = api.calls.find((c) => c.method === "POST")!.body;
  expect(sent.rules[0]).not.toHaveProperty("severity");

  await api.confirm(started.order, "High");
  const done = await result.invoke(ctx, JSON.stringify({ order: started.order }));
  expect(JSON.parse(done)).toMatchObject({ found: true, severity: "High", reportReady: true });
  expect(done).not.toContain("owner check");

  const refused = await scan.invoke(ctx, JSON.stringify({ contract: "0x00000000000000000000000000000000000000aa", rules: null, scanTime: null }));
  expect(refused).toContain("Only the contract's owner, admin or default admin");
});

test("a chain Sapper does not cover comes back as that, never as a contract it does not watch", async () => {
  const api = fakeApi({ chainId: 99901 });
  const [check] = sapperTools({ client: new SapperClient({ apiUrl: "https://api.test", fetch: api.fetch }) }) as any[];
  const out = await check.invoke(new RunContext(), JSON.stringify({ contract: VAULT, chainId: 10 }));
  expect(out).toBe("Sapper: Chain 10 is not a chain Sapper covers. It covers Elysium (99901), Robinhood Chain (4663), Base (8453), Arbitrum One (42161) and Ethereum (1).");
  expect(api.calls.map((c) => c.path)).toEqual(["/chains"]);
});

test("rules from the model are held to what a scan takes, in the same words as every client", async () => {
  for (const { rules, said } of ruleVectors.refused) expect(() => cleanRules(rules)).toThrow(said);
  for (const { rules, sent } of ruleVectors.accepted) expect(cleanRules(rules)).toEqual(sent as never);
  expect(cleanRules(null)).toBeUndefined();
  expect(cleanRules([])).toBeUndefined();

  const api = fakeApi({ controllers: { [VAULT]: owner.address } });
  const [, , scan] = sapperTools({ client: new SapperClient({ apiUrl: "https://api.test", fetch: api.fetch }), signer: signerFromAccount(owner) }) as any[];
  const rule = { id: "assets-floor", description: "x".repeat(241), lhs: { call: { target: VAULT, fn: "totalAssets() view returns (uint256)", args: [] } }, op: ">=", rhs: { const: "1" }, severity: null };
  const out = await scan.invoke(new RunContext(), JSON.stringify({ contract: VAULT, rules: [rule], scanTime: null }));
  expect(out).toBe("Sapper: Rule 1: description is 4 to 240 characters. Nothing was signed.");
  expect(api.calls).toHaveLength(0);
});
