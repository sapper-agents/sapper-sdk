import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import sodium from "libsodium-wrappers";
import { keccak256, toBytes } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const DISCLOSURE_MESSAGE = "Sapper disclosure key\n\nSigning this message creates the key that opens your private Sapper findings. It does not authorize any transaction.";
const TARGET = "0x5fbdb2315678afecb367f032d93f642f64180aa3";
const CHALLENGE = `0x${"ab".repeat(32)}`;
const TREASURY = "0x000000000000000000000000000000000000BEEF";
const USDC = "0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65";
const ORDER = "6b848222-0000-4000-8000-000000000000";
const usdc = { scheme: "exact", network: "eip155:99901", amount: "25000000", asset: USDC, payTo: TREASURY, maxTimeoutSeconds: 600, extra: { assetTransferMethod: "permit2", name: "USDC", version: "1" } };
const approveExact = `0x095ea7b3000000000000000000000000000000000022d473030f116ddee9f6b43ac78ba3${(25_000_000).toString(16).padStart(64, "0")}`;

// Stands in for Sapper's hosted MCP server; each test sets what its tools answer.
let tools = {};
const called = [];
const server = createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const mcp = new Server({ name: "sapper", version: "test" }, { capabilities: { tools: {} } });
  mcp.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [] }));
  mcp.setRequestHandler(CallToolRequestSchema, async (r) => {
    called.push(r.params.name);
    return tools[r.params.name]?.(r.params) ?? { isError: true, content: [{ type: "text", text: `no ${r.params.name}` }] };
  });
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await mcp.connect(transport);
  await transport.handleRequest(req, res, chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined);
});
let url;
before(() => new Promise((ok) => server.listen(0, "127.0.0.1", () => ok((url = `http://127.0.0.1:${server.address().port}/mcp`)))));
after(() => server.close());

const ok = (structuredContent, text = "ok") => ({ content: [{ type: "text", text }], structuredContent });
const challenge = (message = `Sapper one-off scan\nTarget: ${TARGET}\nChain: 99901\nChallenge: ${CHALLENGE}`) => ({ sapper_scan_challenge: () => ok({ challenge: CHALLENGE, target: TARGET, chainId: 99901, message }) });
const quote = (accepts = [usdc]) => ({ sapper_quote: () => ok({ chainId: 99901, accepts }) });

function cli(args) {
  called.length = 0;
  return new Promise((resolve) => {
    execFile(process.execPath, [new URL("../bin/sapper-mcp.mjs", import.meta.url).pathname, ...args, "--url", url], { env: { PATH: process.env.PATH, SAPPER_KEY: KEY } }, (err, stdout, stderr) => resolve({ code: err ? err.code : 0, stdout, stderr }));
  });
}

test("the control proof is signed only over a one-off scan challenge for the contract", async () => {
  tools = { ...quote(), ...challenge(DISCLOSURE_MESSAGE) };
  const r = await cli(["prepare", TARGET]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /something other than a one-off scan challenge for this contract, so nothing was signed/);
  tools = { ...quote(), ...challenge() };
  const good = await cli(["prepare", TARGET]);
  assert.equal(good.code, 0, good.stderr);
  assert.equal(JSON.parse(good.stdout).challenge, CHALLENGE);
});

test("--max-price stops a dearer lane before anything is signed, and a v1 offer's price is read", async () => {
  const { amount, ...v1 } = { ...usdc, amount: undefined, maxAmountRequired: "30000000" };
  tools = { ...quote([v1]), ...challenge() };
  const r = await cli(["prepare", TARGET]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /A scan costs \$30 on this lane, above --max-price \$25\. Nothing was signed\./);
  assert.deepEqual(called, ["sapper_quote"]);
  const paid = await cli(["prepare", TARGET, "--max-price", "30"]);
  assert.equal(paid.code, 0, paid.stderr);
  assert.equal(JSON.parse(paid.stdout).payment.accepted.amount, "30000000");
});

test("an approval other than Permit2 for exactly the payment is refused, with --approve too", async () => {
  const unlimited = `${approveExact.slice(0, 74)}${"f".repeat(64)}`;
  tools = { ...quote(), ...challenge(), sapper_scan: () => ({ isError: true, content: [{ type: "text", text: `Send one transaction to ${USDC} with data ${unlimited}.` }], structuredContent: { approve: { to: USDC, data: unlimited }, network: "eip155:99901" } }) };
  for (const extra of [[], ["--approve", "--rpc", "http://127.0.0.1:9"]]) {
    const r = await cli(["scan", TARGET, ...extra]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /other than the Permit2 approval of exactly this payment, so nothing was sent/);
    assert.ok(!r.stderr.includes(unlimited));
  }
});

test("a rules file is capped in size, --signature is checked, and --out is readable by its owner only", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sapper-mcp-"));
  writeFileSync(join(dir, "rules.json"), JSON.stringify([{ id: "x", description: "y".repeat(70_000) }]));
  tools = { ...quote(), ...challenge() };
  const big = await cli(["prepare", TARGET, "--rules", join(dir, "rules.json")]);
  assert.equal(big.code, 1);
  assert.match(big.stderr, /larger than 64 KB/);
  assert.deepEqual(called, []);

  assert.match((await cli(["key", "--signature", "0x1234"])).stderr, /--signature must be the 65-byte/);

  await sodium.ready;
  const signature = await privateKeyToAccount(KEY).signMessage({ message: DISCLOSURE_MESSAGE });
  const kp = sodium.crypto_box_seed_keypair(toBytes(keccak256(signature)));
  const report = sodium.to_base64(sodium.crypto_box_seal(sodium.from_string(JSON.stringify({ order: ORDER, title: "t" })), kp.publicKey));
  tools = { sapper_report: () => ok({ order: ORDER, status: "finding", ready: true, sealedTo: sodium.to_base64(kp.publicKey), report }) };
  const out = join(dir, "report.json");
  writeFileSync(out, "old", { mode: 0o644 });
  const r = await cli(["open", ORDER, "--out", out, "--signature", signature]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(statSync(out).mode & 0o777, 0o600);
});
