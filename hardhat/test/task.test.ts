import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, it, mock } from "node:test";
import type { HardhatRuntimeEnvironment } from "hardhat/types/hre";
import { verifyMessage } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { DISCLOSURE_MESSAGE } from "../src/action/disclosure.js";
import { preflightMessage } from "../src/action/pay.js";
import { fixtureHre } from "./helpers.js";

const TOKEN = `sapper_ci_${"a".repeat(43)}`;
const KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const ID = "0b7c4e1e-1f7a-4d43-9a43-2d6f1d3c9a10";
const REPORT = `https://sapperagents.com/dashboard#ci/${ID}`;
const TITLE = "Vault ownership can be taken over";
const SUMMARY = "initialize has no guard, so any account can make itself the owner.";
const PAY_TO = "0x000000000000000000000000000000000000bEEF";
const USDG = "0x1111111111111111111111111111111111111111";
const USDC_ELYSIUM = "0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65";
const SAPR = "0x00000000000000000000000000000000000000cc";
const PROXY = "0x402085c248EeA27D92E8b30b2C58ed07f9E20001";

type Call = { method: string; path: string; headers: Record<string, string>; body: any };
type Summary = { status: string; findings: Record<string, number> };

// The door's v2 offer with Elysium as home: USDC on Elysium, then $SAPR at its quote, both over Permit2.
const elysiumOffer = (sapr: { amount: string; charged: string }) => ({
  x402Version: 2,
  resource: { url: "https://api.sapperagents.com/preflight", description: "Sapper pull request check", mimeType: "application/json" },
  accepts: [
    { scheme: "exact", network: "eip155:99901", amount: "25000000", asset: USDC_ELYSIUM, payTo: PAY_TO, maxTimeoutSeconds: 600, extra: { assetTransferMethod: "permit2", name: "USDC", version: "1" } },
    { scheme: "exact", network: "eip155:99901", amount: sapr.amount, asset: SAPR, payTo: PAY_TO, maxTimeoutSeconds: 300, extra: { assetTransferMethod: "permit2", quote: { id: "q-1", charged: sapr.charged, amount: sapr.amount, decimals: 18, discountBps: 2000 } } },
  ],
});

// Stands in for Sapper's API. The status it returns also carries fields a public summary never has, to
// prove the plugin prints none of them. `home: "elysium"` answers with the Elysium offer; `approve` refuses the
// first Permit2 payment with the 412 a missing approval gets.
function api(result: Summary, opts: { refuse?: [number, string]; price?: string; home?: "elysium"; sapr?: { amount: string; charged: string }; approve?: boolean | string; disclosure?: Response } = {}) {
  const calls: Call[] = [];
  let approvals = opts.approve ? 1 : 0;
  const homeId = opts.home === "elysium" ? 99901 : 4663;
  const homeName = opts.home === "elysium" ? "Elysium" : "Robinhood Chain";
  const fetch: typeof globalThis.fetch = (async (url: string | URL | Request, init: RequestInit = {}) => {
    const u = new URL(String(url));
    const headers = Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
    const call = { method: init.method ?? "GET", path: u.pathname, headers, body: init.body ? JSON.parse(String(init.body)) : null };
    calls.push(call);
    if (call.path === "/disclosure/message") return opts.disclosure?.clone() ?? Response.json({ message: DISCLOSURE_MESSAGE });
    if (call.path === "/chains") return Response.json({ settlement: homeId, chains: [{ id: homeId, name: homeName, settlement: true }] });
    if (call.path === "/preflight/challenge") return Response.json({ challenge: "c-1", payer: u.searchParams.get("payer"), chainId: homeId, expiresAt: "2026-11-28T12:00:00Z", scans: 1 });
    if (call.path === "/preflight" && opts.refuse) return Response.json({ error: opts.refuse[1] }, { status: opts.refuse[0] });
    const paid = headers.authorization || headers["x-payment"] || headers["payment-signature"] || headers["sapper-payment"];
    if (call.path === "/preflight" && !paid) {
      if (opts.home === "elysium") {
        const offer = elysiumOffer(opts.sapr ?? { amount: "5387566983263000000000000", charged: "20000000" });
        return Response.json({ x402Version: 1, error: "Payment required.", accepts: [] }, { status: 402, headers: { "payment-required": Buffer.from(JSON.stringify(offer)).toString("base64") } });
      }
      return Response.json({ x402Version: 1, accepts: [{ scheme: "exact", network: "eip155:4663", maxAmountRequired: opts.price ?? "25000000", payTo: PAY_TO, asset: USDG, resource: "/preflight", extra: { name: "Global Dollar", version: "1" } }] }, { status: 402 });
    }
    if (call.path === "/preflight" && headers["payment-signature"] && approvals-- > 0) {
      const data = typeof opts.approve === "string" ? opts.approve : "0x095ea7b3000000000000000000000000000000000022d473030f116ddee9f6b43ac78ba300000000000000000000000000000000000000000000000000000000017d7840";
      return Response.json({ error: "Approve Permit2 to move USDC from your wallet first, then pay again.", code: "permit2_allowance_required", approve: { to: USDC_ELYSIUM, data, spender: "0x000000000022D473030F116dDEE9F6B43aC78BA3" } }, { status: 412 });
    }
    if (call.path === "/preflight") return Response.json({ id: ID, status: "queued", chainId: homeId, chain: homeName, forkBlock: 124316004, contracts: ["Vault"], poll: `/preflight/${ID}`, report: REPORT }, { status: 202 });
    if (call.path === `/preflight/${ID}`) {
      return Response.json({ id: ID, chainId: homeId, chain: homeName, forkBlock: 124316004, contracts: ["Vault"], rules: 2, report: REPORT, ...result, title: TITLE, summary: SUMMARY, reproduction: "vm.startPrank(attacker)" });
    }
    return Response.json({ error: "not found" }, { status: 404 });
  }) as typeof globalThis.fetch;
  return { calls, fetch };
}

describe("npx hardhat sapper", () => {
  let hre: HardhatRuntimeEnvironment;
  let lines: string[];
  const saved = { ...process.env };
  const realFetch = globalThis.fetch;

  const run = async (args: Record<string, unknown>, stub: ReturnType<typeof api>) => {
    globalThis.fetch = stub.fetch;
    try {
      return (await hre.tasks.getTask("sapper").run({ noCompile: true, ...args })) as { success: boolean; error?: { reason?: string } };
    } finally {
      globalThis.fetch = realFetch;
    }
  };
  const printed = () => lines.join("\n");

  before(async () => {
    hre = await fixtureHre();
    await hre.tasks.getTask("build").run({ noTests: true, quiet: true, defaultBuildProfile: "production" });
  });

  beforeEach(() => {
    lines = [];
    mock.method(console, "log", (line = "") => lines.push(String(line)));
    const dir = mkdtempSync(join(tmpdir(), "sapper-hh-event-"));
    writeFileSync(join(dir, "event.json"), JSON.stringify({ pull_request: { number: 42, head: { sha: "8f3c2a1d9b7e4f60a5c3d2e1f0b9a8c7d6e5f4a3" } } }));
    for (const k of Object.keys(process.env)) if (k.startsWith("SAPPER_") || k.startsWith("GITHUB_")) delete process.env[k];
    Object.assign(process.env, { GITHUB_ACTIONS: "true", GITHUB_REPOSITORY: "acme/vaults", GITHUB_EVENT_PATH: join(dir, "event.json"), GITHUB_HEAD_REF: "vault", NO_COLOR: "1" });
  });

  after(() => {
    mock.restoreAll();
    process.env = saved;
  });

  it("builds, sends the request the preflight API takes, and fails on a Critical", async () => {
    process.env.SAPPER_CI_TOKEN = TOKEN;
    const stub = api({ status: "found", findings: { Critical: 1, High: 0, Medium: 0, Low: 0 } });
    const result = await run({ noCompile: false }, stub);
    assert.equal(result.success, false);

    const post = stub.calls.find((c) => c.method === "POST")!;
    assert.equal(post.headers.authorization, `Bearer ${TOKEN}`);
    assert.equal(post.headers["user-agent"], `hardhat-sapper/${JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version}`);
    const [vault] = post.body.contracts;
    assert.equal(vault.name, "Vault");
    assert.match(vault.bytecode, /^0x60/);
    assert.deepEqual(vault.args, ["5000000000000000000"]);
    assert.equal(vault.value, "0");
    assert.deepEqual(Object.keys(vault.source), ["contracts/Vault.sol", "contracts/Owned.sol"]);
    assert.deepEqual(post.body.setup, [
      { to: "$Vault", fn: "initialize(address)", args: ["$deployer"], value: "0" },
      { to: "$Vault", fn: "fund()", args: [], value: "1500000000000000000" },
    ]);
    assert.deepEqual(post.body.rules.map((r: any) => r.rhs), [{ const: "$deployer" }, { const: "1000000000000000000" }]);
    assert.deepEqual(post.body.watchTokens, []);
    assert.deepEqual(post.body.context, { repository: "acme/vaults", ref: "vault", sha: "8f3c2a1d9b7e4f60a5c3d2e1f0b9a8c7d6e5f4a3", pullRequest: 42 });

    const out = printed();
    assert.match(out, /Started run 0b7c4e1e, on your monthly compute budget\./);
    assert.match(out, /1 confirmed finding\n {2}Critical {2}1\n {2}High {6}0\n {2}Medium {4}0\n {2}Low {7}0/);
    assert.ok(out.includes(REPORT));
    assert.ok(lines.every((l) => l.length <= 90 || l.includes(REPORT)), "lines fit a 90-column terminal");
    assert.match(out, /This check fails on High or higher\./);
    for (const secret of [TITLE, SUMMARY, "vm.startPrank", "owner-fixed", TOKEN]) assert.ok(!out.includes(secret), secret);
  });

  it("moves the line with --fail-on", async () => {
    process.env.SAPPER_CI_TOKEN = TOKEN;
    const high = { status: "found", findings: { Critical: 0, High: 1, Medium: 0, Low: 0 } };
    assert.equal((await run({ failOn: "critical" }, api(high))).success, true);
    assert.ok(!printed().includes("This check fails"));
    assert.equal((await run({}, api(high))).success, false);
    assert.equal((await run({ failOn: "never" }, api({ ...high, findings: { Critical: 1, High: 0, Medium: 0, Low: 0 } }))).success, true);
    await assert.rejects(run({ failOn: "severe" }, api(high)), /--fail-on must be one of critical, high, medium, low, never/);
  });

  it("passes on a pass, and does not fail a check that could not finish", async () => {
    process.env.SAPPER_CI_TOKEN = TOKEN;
    const zero = { Critical: 0, High: 0, Medium: 0, Low: 0 };
    assert.equal((await run({}, api({ status: "passed", findings: zero }))).success, true);
    assert.match(printed(), /No confirmed findings\nNo attack broke a rule or moved value to an outside account\non a private fork of Robinhood Chain at block 124,316,004\./);
    assert.equal((await run({}, api({ status: "incomplete", findings: zero }))).success, true);
    assert.match(printed(), /Check did not finish/);
  });

  it("pays per run from SAPPER_PAYER_KEY and never prints it", async () => {
    process.env.SAPPER_PAYER_KEY = KEY;
    const stub = api({ status: "found", findings: { Critical: 1, High: 0, Medium: 0, Low: 0 } });
    assert.equal((await run({}, stub)).success, false);
    const posts = stub.calls.filter((c) => c.method === "POST");
    assert.equal(posts.length, 2);
    assert.equal(posts[0]!.headers["x-payment"], undefined);
    const payment = JSON.parse(Buffer.from(posts[1]!.headers["x-payment"]!, "base64").toString());
    assert.equal(payment.network, "eip155:4663");
    assert.equal(payment.payload.authorization.from, privateKeyToAccount(KEY).address.toLowerCase());
    assert.equal(payment.payload.authorization.to, PAY_TO.toLowerCase());
    assert.equal(payment.payload.authorization.value, "25000000");
    assert.match(posts[1]!.body.disclosureKey, /^[A-Za-z0-9_-]{43}$/);
    assert.match(printed(), /Started run 0b7c4e1e, paid 25 USDG on Robinhood Chain\./);
    const everything = printed() + JSON.stringify(stub.calls);
    assert.ok(!everything.includes(KEY.slice(2)));
  });

  it("will not pay more than --max-price", async () => {
    process.env.SAPPER_PAYER_KEY = KEY;
    const stub = api({ status: "passed", findings: {} }, { price: "50000000" });
    const result = await run({ maxPrice: "25" }, stub);
    assert.equal(result.success, false);
    assert.match(printed(), /Not started\. Sapper asks \$50 per run \(50 USDG on Robinhood Chain\), above the max-price of \$25/);
    assert.ok(stub.calls.every((c) => !c.headers["x-payment"]));
  });

  it("pays on Elysium with a Permit2 transfer sent as signed in PAYMENT-SIGNATURE", async () => {
    process.env.SAPPER_PAYER_KEY = KEY;
    const stub = api({ status: "passed", findings: { Critical: 0, High: 0, Medium: 0, Low: 0 } }, { home: "elysium" });
    assert.equal((await run({}, stub)).success, true);
    const posts = stub.calls.filter((c) => c.method === "POST");
    assert.equal(posts.length, 2);
    assert.equal(posts[1]!.headers["x-payment"], undefined);
    const payment = JSON.parse(Buffer.from(posts[1]!.headers["payment-signature"]!, "base64").toString());
    assert.equal(payment.x402Version, 2);
    assert.equal(payment.resource.url, "https://api.sapperagents.com/preflight");
    assert.deepEqual(payment.accepted, elysiumOffer({ amount: "5387566983263000000000000", charged: "20000000" }).accepts[0]);
    const permit = payment.payload.permit2Authorization;
    assert.equal(permit.from, privateKeyToAccount(KEY).address);
    assert.equal(permit.spender, PROXY);
    assert.equal(permit.witness.to.toLowerCase(), PAY_TO.toLowerCase());
    assert.deepEqual(permit.permitted, { token: USDC_ELYSIUM, amount: "25000000" });
    assert.match(printed(), /Started run 0b7c4e1e, paid 25 USDC on Elysium\./);
    assert.match(printed(), /on a private fork of Elysium at block 124,316,004\./);
    assert.ok(!(printed() + JSON.stringify(stub.calls)).includes(KEY.slice(2)));
  });

  it("pays in $SAPR at its quote, capped by the quote's dollar value", async () => {
    process.env.SAPPER_PAYER_KEY = KEY;
    const refused = api({ status: "passed", findings: {} }, { home: "elysium" });
    assert.equal((await run({ lane: "sapr", maxPrice: "19.99" }, refused)).success, false);
    assert.match(printed(), /Sapper asks \$20 per run \(5,387,566\.983263 \$SAPR on Elysium \(20 USDC of value\)\), above the max-price of \$19\.99/);
    assert.ok(refused.calls.every((c) => !c.headers["payment-signature"]));
    const stub = api({ status: "passed", findings: { Critical: 0, High: 0, Medium: 0, Low: 0 } }, { home: "elysium" });
    assert.equal((await run({ lane: "sapr" }, stub)).success, true);
    const payment = JSON.parse(Buffer.from(stub.calls.filter((c) => c.method === "POST")[1]!.headers["payment-signature"]!, "base64").toString());
    assert.equal(payment.accepted.asset, SAPR);
    assert.equal(payment.accepted.extra.quote.id, "q-1");
    assert.equal(payment.payload.permit2Authorization.permitted.amount, "5387566983263000000000000");
  });

  it("stops before paying when Permit2 needs an approval, and prints the one transaction to send", async () => {
    process.env.SAPPER_PAYER_KEY = KEY;
    const stub = api({ status: "passed", findings: {} }, { home: "elysium", approve: true });
    const result = await run({}, stub);
    assert.equal(result.success, false);
    const out = printed();
    assert.match(out, /Not started\. Approve Permit2 to move USDC from your wallet first, then pay again\. Nothing was charged\./);
    assert.match(out, /on chain 99901, then run the task again, or run it with --approve-permit2/);
    assert.match(out, new RegExp(`to {4}${USDC_ELYSIUM}`));
    assert.match(out, /data {2}0x095ea7b3/);
    assert.equal(stub.calls.filter((c) => c.path === `/preflight/${ID}`).length, 0);
  });

  it("refuses an approval that is not Permit2 for exactly the run's price, and prints no transaction", async () => {
    process.env.SAPPER_PAYER_KEY = KEY;
    const unlimited = `0x095ea7b3000000000000000000000000000000000022d473030f116ddee9f6b43ac78ba3${"f".repeat(64)}`;
    for (const approvePermit2 of [false, true]) {
      lines = [];
      const stub = api({ status: "passed", findings: {} }, { home: "elysium", approve: unlimited });
      assert.equal((await run({ approvePermit2 }, stub)).success, false);
      assert.match(printed(), /Not started\. Sapper asked this wallet to send a transaction other than the Permit2 approval of exactly this payment, so nothing was sent\./);
      assert.ok(!printed().includes(unlimited.slice(10)));
    }
  });

  it("seals to the console's disclosure key, and stops when Sapper's disclosure message differs", async () => {
    process.env.SAPPER_PAYER_KEY = KEY;
    for (const [disclosure, said] of [
      [new Response("upstream timed out", { status: 503 }), /Not started\. Sapper did not return its disclosure message \(HTTP 503\)\. Nothing was charged\./],
      [Response.json({ message: "Sign this to continue" }), /Not started\. Sapper's disclosure message is not the one the Sapper console signs/],
    ] as const) {
      lines = [];
      const stub = api({ status: "passed", findings: {} }, { disclosure });
      assert.equal((await run({}, stub)).success, false);
      assert.match(printed(), said);
      assert.equal(stub.calls.filter((c) => c.method === "POST").length, 0);
    }
  });

  it("keeps the start of a refusal that is not JSON, and names a timeout", async () => {
    process.env.SAPPER_CI_TOKEN = TOKEN;
    const html = `<html>${"x".repeat(400)}</html>`;
    const stub = { calls: [], fetch: (async () => new Response(html, { status: 502 })) as typeof globalThis.fetch };
    assert.equal((await run({}, stub)).success, false);
    assert.ok(printed().includes(`Not started. Sapper answered 502: ${html.slice(0, 300)}`));
    assert.ok(!printed().includes(html.slice(0, 301)));
    lines = [];
    const slow = { calls: [], fetch: (async () => { throw new DOMException("The operation timed out.", "TimeoutError"); }) as typeof globalThis.fetch };
    assert.equal((await run({}, slow)).success, false);
    assert.match(printed(), /Not started\. Sapper at https:\/\/api\.sapperagents\.com did not answer within 30 seconds\./);
  });

  it("pays with the payer's scan time by signing the check's challenge", async () => {
    process.env.SAPPER_PAYER_KEY = KEY;
    const stub = api({ status: "passed", findings: { Critical: 0, High: 0, Medium: 0, Low: 0 } }, { home: "elysium" });
    assert.equal((await run({ payWith: "scan-time" }, stub)).success, true);
    const address = privateKeyToAccount(KEY).address;
    assert.ok(stub.calls.some((c) => c.path === "/preflight/challenge"));
    const posts = stub.calls.filter((c) => c.method === "POST");
    assert.equal(posts.length, 1);
    assert.equal(posts[0]!.headers["sapper-payment"], "scan-time");
    const st = posts[0]!.body.scanTime;
    assert.equal(st.payer, address);
    assert.equal(st.challenge, "c-1");
    assert.ok(await verifyMessage({ address, message: preflightMessage(address, 99901, "c-1", { repository: "acme/vaults", sha: "8f3c2a1d9b7e4f60a5c3d2e1f0b9a8c7d6e5f4a3" }), signature: st.signature }));
    assert.match(printed(), /paid with the scan time of 0x/);
  });

  it("spends a CI token's scan time with --pay-with scan-time, and deploys onto --chain-id", async () => {
    process.env.SAPPER_CI_TOKEN = TOKEN;
    const stub = api({ status: "passed", findings: { Critical: 0, High: 0, Medium: 0, Low: 0 } });
    assert.equal((await run({ payWith: "scan-time", chainId: "4663" }, stub)).success, true);
    const post = stub.calls.find((c) => c.method === "POST")!;
    assert.equal(post.headers["sapper-payment"], "scan-time");
    assert.equal(post.headers.authorization, `Bearer ${TOKEN}`);
    assert.equal(post.body.chainId, 4663);
    assert.match(printed(), /paid with your workspace's scan time/);
  });

  it("ends on an advisory without failing, and says nothing was confirmed", async () => {
    process.env.SAPPER_CI_TOKEN = TOKEN;
    const result = await run({}, api({ status: "advisory", findings: { Critical: 0, High: 0, Medium: 0, Low: 0 } }));
    assert.equal(result.success, true);
    assert.match(printed(), /Advisory, nothing confirmed\nThe attack path Sapper found calls HyperCore/);
  });

  it("fails with Sapper's reason when it refuses the request", async () => {
    process.env.SAPPER_CI_TOKEN = TOKEN;
    const result = await run({}, api({ status: "queued", findings: {} }, { refuse: [422, "Your contracts did not deploy on the fork: setup call 1 (Vault.initialize) reverted."] }));
    assert.equal(result.success, false);
    assert.match(printed(), /Not started\. Your contracts did not deploy on the fork: setup call 1 \(Vault.initialize\) reverted\./);
  });

  it("reads a sapper.json named with --file", async () => {
    process.env.SAPPER_CI_TOKEN = TOKEN;
    const dir = mkdtempSync(join(tmpdir(), "sapper-hh-file-"));
    writeFileSync(join(dir, "sapper.json"), JSON.stringify({ contracts: [{ name: "Token", path: "contracts/a/Token.sol" }] }));
    const stub = api({ status: "passed", findings: {} });
    await run({ file: join(dir, "sapper.json") }, stub);
    const post = stub.calls.find((c) => c.method === "POST")!;
    assert.deepEqual(post.body.contracts.map((c: { name: string }) => c.name), ["Token"]);
    assert.deepEqual(post.body.rules, []);
    assert.match(printed(), /Rules {6}none, so only value moved to an outside account counts/);
  });
});
