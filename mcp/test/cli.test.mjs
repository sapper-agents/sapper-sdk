import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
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
const CHAINS = [[99901, "Elysium"], [4663, "Robinhood Chain"], [8453, "Base"], [42161, "Arbitrum One"], [1, "Ethereum"]].map(([id, name]) => ({ id, name, settlement: id === 99901 }));
const server = createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  if (req.url === "/chains") return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ settlement: 99901, chains: CHAINS }));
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
  assert.equal(r.stderr, "A scan costs $30 (30 USDC on Elysium), above --max-price $25. Nothing was signed.\n");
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

// The CLI as a user runs it: its own --url, and an environment of their choosing.
function run(args, env = { SAPPER_KEY: KEY }) {
  return new Promise((resolve) => {
    execFile(process.execPath, [new URL("../bin/sapper-mcp.mjs", import.meta.url).pathname, ...args], { env: { PATH: process.env.PATH, ...env } }, (err, stdout, stderr) => resolve({ code: err ? err.code : 0, stdout, stderr }));
  });
}
const oneLine = (r) => {
  assert.equal(r.code, 1);
  assert.equal(r.stderr.trim().split("\n").length, 1, r.stderr);
  assert.doesNotMatch(r.stderr, /node:internal|\n\s+at /);
  return r.stderr.trim();
};

test("a mistake on the command line gets one line and exit 1, with no stack", async () => {
  const dead = ["--url", "http://127.0.0.1:9/mcp"];
  for (const [args, said] of [
    [["--bogus"], "Unknown option --bogus. Run sapper-mcp --help for the options."],
    [["prepare", TARGET, "--url"], "--url needs a value."],
    [["prepare", TARGET, "--max-price", "-5"], "--max-price must be an amount in US dollars above 0 and at most 1,000, such as 25."],
    [["prepare", TARGET, "--max-price=-5", ...dead], '--max-price must be an amount in US dollars above 0 and at most 1,000, such as 25, got "-5".'],
    [["prepare", TARGET, "--max-price", "25000000", ...dead], '--max-price must be an amount in US dollars above 0 and at most 1,000, such as 25, got "25000000".'],
    [["scan", TARGET, "--approve=yes", ...dead], "--approve takes no value."],
    [["prepare", TARGET, "--rules", "/nonexistent/rules.json", ...dead], "No rules file at /nonexistent/rules.json."],
    [["prepare", TARGET, "--url", "not a url"], "--url must be an https URL; plain http works only on localhost or 127.0.0.1."],
    [["prepare", TARGET, "--url", "http://api.example.com/mcp"], "--url must be an https URL; plain http works only on localhost or 127.0.0.1."],
    [["key", "0x12", ...dead], "sapper-mcp key takes no argument, and was given 0x12."],
    [["status", ORDER, "extra", ...dead], "sapper-mcp status takes one argument, and was given 2."],
    [["status", ORDER, "--lane", "base", ...dead], "--lane is not an option of sapper-mcp status. Run sapper-mcp --help for the options."],
    [["--approve", ...dead], "--approve is not an option of the server. Run sapper-mcp --help for the options."],
    [["scan", TARGET, "--rpc", "ftp://u:SECRETRPCKEY444@rpc.test", ...dead], "--rpc must be an http or https URL."],
  ]) {
    assert.equal(oneLine(await run(args)), said);
  }
});

test("the command, its argument and SAPPER_KEY are checked before anything is sent", async () => {
  const dead = ["--url", "http://127.0.0.1:9/mcp"];
  const flipped = `0x5Fbdb2315678afecb367f032d93f642f64180aa3`;
  for (const [args, env, said] of [
    [["frobnicate"], undefined, 'Unknown command "frobnicate". Run sapper-mcp --help for the commands.'],
    [["prepare"], undefined, "Give the address of the contract to scan: sapper-mcp prepare 0x..."],
    [["prepare", "0x12"], undefined, "0x12 is not a contract address: it needs 0x and 40 hex characters."],
    [["scan", flipped], undefined, `${flipped} fails its EIP-55 checksum: the case of its letters does not match, so a character may be mistyped. Check it, or write it in lowercase.`],
    [["status", "../chains"], undefined, "Give the scan order id: sapper-mcp status <order>."],
    [["prepare", TARGET], {}, "Set SAPPER_KEY to the private key of the wallet that pays and controls the contract."],
    [["prepare", TARGET], { SAPPER_KEY: "0x12" }, "SAPPER_KEY is not a private key: it needs 64 hex characters, with or without 0x."],
    [["prepare", TARGET], { SAPPER_KEY: `0x${"f".repeat(64)}` }, "SAPPER_KEY is not a private key an Ethereum account can have."],
    [["key"], { SAPPER_KEY: "0".repeat(64) }, "SAPPER_KEY is not a private key an Ethereum account can have."],
    [["open", ORDER], {}, "Set SAPPER_KEY to the private key of the wallet that pays and controls the contract."],
  ]) {
    const r = await run([...args, ...dead], env);
    assert.equal(oneLine(r), said);
    assert.ok(!r.stderr.includes(BigInt(`0x${"f".repeat(64)}`).toString()));
  }
  // A key without 0x works, and the key command needs no network.
  assert.equal((await run(["key", ...dead], { SAPPER_KEY: KEY.slice(2) })).code, 0);
});

test("an MCP endpoint that answers 404 is named by its origin, in one line", async () => {
  const closed = createServer((req, res) => res.writeHead(404, { "content-type": "text/plain" }).end("404 Not Found"));
  await new Promise((ok) => closed.listen(0, "127.0.0.1", ok));
  const at = `http://127.0.0.1:${closed.address().port}`;
  try {
    for (const args of [["status", ORDER], []]) {
      const r = await run([...args, "--url", `${at}/mcp?key=SECRETKEY123`]);
      assert.equal(oneLine(r), `Sapper's API at ${at} does not offer an MCP server.`);
    }
  } finally {
    closed.close();
  }
});

test("an HTML error page or a long answer from a server comes back as one line, and never as the page", async () => {
  const page = "<!DOCTYPE html>\n<html>\n<head><title>502 Bad Gateway</title></head>\n<body><h1>502 Bad Gateway</h1><p>cloudflare</p></body>\n</html>\n";
  const proxy = createServer((req, res) => res.writeHead(502, { "content-type": "text/html" }).end(page));
  await new Promise((ok) => proxy.listen(0, "127.0.0.1", ok));
  const at = `http://127.0.0.1:${proxy.address().port}`;
  try {
    const r = await run(["status", ORDER, "--url", `${at}/mcp`]);
    assert.equal(oneLine(r), `Could not connect to the MCP server at ${at}: Streamable HTTP error: Error POSTing to endpoint: an HTML page (502 Bad Gateway)`);
    assert.doesNotMatch(r.stderr, /<h1>|cloudflare/);
  } finally {
    proxy.close();
  }
  tools = { sapper_scan_status: () => ({ isError: true, content: [{ type: "text", text: "No scan order with that id.\nCheck the id the scan returned." }] }) };
  assert.equal(oneLine(await cli(["status", ORDER])), "No scan order with that id.");
});

test("the server refuses a status check on a chain Sapper does not list, and forwards the rest", async () => {
  tools = { sapper_status: (p) => ok({ chainId: p.arguments.chainId ?? 99901 }, `status on ${p.arguments.chainId ?? "the home chain"}`) };
  called.length = 0;
  const client = new Client({ name: "test", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [new URL("../bin/sapper-mcp.mjs", import.meta.url).pathname, "--url", url], env: { PATH: process.env.PATH } }));
  try {
    const refused = await client.callTool({ name: "sapper_status", arguments: { contract: TARGET, chainId: 10 } });
    assert.equal(refused.isError, true);
    assert.equal(refused.content[0].text, "Chain 10 is not a chain Sapper covers. It covers Elysium (99901), Robinhood Chain (4663), Base (8453), Arbitrum One (42161) and Ethereum (1).");
    assert.deepEqual(called, []);
    for (const chainId of [8453, undefined]) {
      const answered = await client.callTool({ name: "sapper_status", arguments: { contract: TARGET, ...(chainId ? { chainId } : {}) } });
      assert.equal(answered.content[0].text, `status on ${chainId ?? "the home chain"}`);
    }
    assert.deepEqual(called, ["sapper_status", "sapper_status"]);
  } finally {
    await client.close();
  }
});

test("prepare checks the rules as the client does, and names what the payment authorizes in the token's units", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sapper-mcp-"));
  const vectors = JSON.parse(readFileSync(new URL("../../agents/rule-vectors.json", import.meta.url), "utf8"));
  const file = join(dir, "rules.json");
  for (const { rules, said } of vectors.refused.slice(0, 4)) {
    writeFileSync(file, JSON.stringify(rules));
    tools = { ...quote(), ...challenge() };
    assert.equal(oneLine(await cli(["prepare", TARGET, "--rules", file])), `${file}: ${said}`);
    assert.deepEqual(called, []);
  }
  const { rules, sent } = vectors.accepted[1];
  writeFileSync(file, JSON.stringify(rules));
  const sapr = { ...usdc, amount: "5000000000000000000000000", asset: "0x00000000000000000000000000000000000005a9", extra: { assetTransferMethod: "permit2", quote: { id: "q-1", charged: "20000000", amount: "5000000000000000000000000", decimals: 18 } } };
  tools = { ...quote([usdc, sapr]), ...challenge() };
  const r = await cli(["prepare", TARGET, "--rules", file]);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).rules, sent);
  assert.equal(r.stderr, "The payment authorizes 25 USDC on Elysium to Sapper. It moves only when Sapper starts the scan, and only once.\n");
  const named = await cli(["prepare", TARGET, "--lane", "sapr"]);
  assert.match(named.stderr, /^The payment authorizes 5,000,000 \$SAPR on Elysium \(20 USDC of value\) to Sapper\./);
});

test("an approval through a failing RPC names the chain, never the RPC URL", async () => {
  const SECRET = "SECRETRPCKEY444";
  const rpc = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const call = JSON.parse(Buffer.concat(chunks).toString());
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: call.id, result: call.method === "eth_chainId" ? "0x1" : null }));
  });
  await new Promise((ok) => rpc.listen(0, "127.0.0.1", ok));
  tools = { ...quote(), ...challenge(), sapper_scan: () => ({ isError: true, content: [{ type: "text", text: "Approve Permit2 first." }], structuredContent: { approve: { to: USDC, data: approveExact }, network: "eip155:99901" } }) };
  try {
    for (const [at, said] of [
      [`http://127.0.0.1:1/v2/${SECRET}`, "The RPC endpoint for Elysium did not answer, so the approval was not sent: HTTP request failed. Nothing was charged."],
      [`http://127.0.0.1:${rpc.address().port}/v2/${SECRET}`, "The RPC endpoint for Elysium serves chain 1, and the approval belongs on Elysium. Nothing was sent."],
    ]) {
      const r = await cli(["scan", TARGET, "--approve", "--rpc", at]);
      assert.equal(oneLine(r), said);
      assert.ok(!r.stderr.includes(SECRET));
    }
  } finally {
    rpc.close();
  }
});
