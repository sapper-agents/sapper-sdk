#!/usr/bin/env node
import { readFile, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListResourcesRequestSchema, ListToolsRequestSchema, ReadResourceRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import sodium from "libsodium-wrappers";
import { createPublicClient, createWalletClient, defineChain, http, isAddress, keccak256, toBytes } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { chainIdOf, checkApproval, costOf, pickLane, readOffer, signPayment } from "../lib/pay.mjs";

const VERSION = "0.2.0";
// Public endpoints for the one transaction a Permit2 lane may need first: the payer's approval of Permit2.
const RPC = { 99901: "https://rpc.elysium.kinetiq.xyz", 4663: "https://rpc.mainnet.chain.robinhood.com", 8453: "https://base-rpc.publicnode.com" };
// Must match the message the Sapper console signs; a different message derives a different key.
const DISCLOSURE_MESSAGE = "Sapper disclosure key\n\nSigning this message creates the key that opens your private Sapper findings. It does not authorize any transaction.";
// The control proof the API words for a one-off scan. Anything else a server asks SAPPER_KEY to sign is refused.
const challengeMessage = (target, chainId, challenge) => `Sapper one-off scan\nTarget: ${target}\nChain: ${chainId}\nChallenge: ${challenge}`;

const HELP = `sapper-mcp ${VERSION}: Sapper for MCP clients without remote server support, plus local helpers.

Usage:
  sapper-mcp                      stdio MCP server that forwards to Sapper's hosted server
  sapper-mcp key                  print the disclosure key to seal reports to
  sapper-mcp prepare <contract>   sign a payment and control proof; prints sapper_scan arguments
  sapper-mcp scan <contract>      prepare, then buy the scan over x402 (charges the quoted price)
  sapper-mcp status <order>       progress of a one-off scan
  sapper-mcp open <order>         open a sealed report on this machine

Options:
  --url <url>          MCP endpoint (default $SAPPER_MCP_URL or https://api.sapperagents.com/mcp)
  --lane <lane>        how to pay, for prepare and scan: base (USDC on Base), elysium (USDC on Elysium),
                       sapr ($SAPR on Elysium, at its quote), home (the home chain's EIP-3009 lane) or
                       scan-time (scan time from holding $SAPR). Default: the first lane on offer this helper can pay,
                       except $SAPR, which pays only when named
  --max-price <usd>    for prepare and scan: the most one scan may cost, in US dollars (default 25). On $SAPR
                       it is checked against the dollar value of Sapper's quote
  --approve            for scan: if the lane needs a Permit2 approval first, send it from SAPPER_KEY's wallet
  --rpc <url>          RPC for that approval (default $SAPPER_RPC_URL, else the chain's public endpoint)
  --signature <0x..>   disclosure-key signature, instead of SAPPER_KEY, for key and open
  --rules <file>       JSON array of invariants to test, for prepare and scan
  --out <file>         write the opened report to a file instead of stdout

SAPPER_KEY is the private key of the wallet that pays, owns the contract and opens the report.
It stays on this machine: only signatures leave it, and with --approve the one approval transaction.
A Solana wallet pays the Solana lane with a stock x402 SVM client instead.`;

const { values: opts, positionals } = parseArgs({
  allowPositionals: true,
  options: { url: { type: "string" }, lane: { type: "string" }, "max-price": { type: "string" }, approve: { type: "boolean" }, rpc: { type: "string" }, signature: { type: "string" }, rules: { type: "string" }, out: { type: "string" }, help: { type: "boolean", short: "h" }, version: { type: "boolean", short: "v" } },
});
const url = new URL(opts.url ?? process.env.SAPPER_MCP_URL ?? "https://api.sapperagents.com/mcp");
const [command, arg] = positionals;

function die(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

function account() {
  const key = process.env.SAPPER_KEY;
  if (!key) die("Set SAPPER_KEY to the private key of the wallet that pays and controls the contract.");
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) die("SAPPER_KEY must be a 0x-prefixed 32-byte hex private key.");
  return privateKeyToAccount(key);
}

async function connect() {
  const client = new Client({ name: "sapper-mcp", version: VERSION });
  await client.connect(new StreamableHTTPClientTransport(url));
  return client;
}

async function call(client, name, args, meta) {
  const res = await client.callTool({ name, arguments: args, ...(meta ? { _meta: meta } : {}) });
  if (res.isError && !res.structuredContent?.x402Version && !res.structuredContent?.approve) die(res.content?.map((c) => c.text).join("\n") || `${name} failed`);
  return res;
}

// "25" or "$2.5" in US dollars to micro-dollars.
function maxPrice() {
  const m = /^\$?(\d+)(?:\.(\d{1,6}))?$/.exec((opts["max-price"] ?? "25").trim());
  if (!m) die(`--max-price must be an amount in US dollars such as 25, got "${opts["max-price"]}".`);
  return BigInt(m[1]) * 1_000_000n + BigInt((m[2] ?? "").padEnd(6, "0"));
}

const dollars = (micro) => `$${(Number(micro) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 6 })}`;

async function disclosureKey() {
  await sodium.ready;
  const signature = opts.signature ?? (await account().signMessage({ message: DISCLOSURE_MESSAGE }));
  const kp = sodium.crypto_box_seed_keypair(toBytes(keccak256(signature)));
  return { publicKey: sodium.to_base64(kp.publicKey), secretKey: kp.privateKey };
}

const LANES = ["base", "elysium", "sapr", "home", "scan-time"];

async function prepare(client, contract) {
  if (!contract || !isAddress(contract)) die("Give the contract address: sapper-mcp prepare 0x...");
  if (opts.lane && !LANES.includes(opts.lane)) die(`--lane is one of ${LANES.join(", ")}.`);
  const me = account();
  const target = contract.toLowerCase();
  const limit = maxPrice();
  const rules = opts.rules ? JSON.parse(await readFile(opts.rules, "utf8")) : undefined;
  let quote, lane;
  if (opts.lane !== "scan-time") {
    quote = readOffer((await call(client, "sapper_quote", {})).structuredContent);
    try {
      lane = pickLane(quote, opts.lane);
    } catch (err) {
      die(err.message);
    }
    if (costOf(lane) > limit) die(`A scan costs ${dollars(costOf(lane))} on this lane, above --max-price ${dollars(limit)}. Nothing was signed.`);
  }
  const issued = (await call(client, "sapper_scan_challenge", { contract: target })).structuredContent;
  const message = challengeMessage(target, issued?.chainId, issued?.challenge);
  if (!/^0x[0-9a-f]{64}$/.test(String(issued?.challenge)) || !Number.isSafeInteger(issued?.chainId) || issued.message !== message) {
    die("Sapper asked SAPPER_KEY to sign something other than a one-off scan challenge for this contract, so nothing was signed.");
  }
  const args = { contract: target, controller: me.address, controlSignature: await me.signMessage({ message }), challenge: issued.challenge, disclosureKey: (await disclosureKey()).publicKey, ...(rules ? { rules } : {}) };
  if (!lane) return { args: { ...args, scanTime: true }, payment: null, paying: "one scan of your scan time" };
  const { payment } = await signPayment(me, lane);
  return { args, payment, lane, paying: quote.ways?.[quote.accepts.indexOf(lane)] ?? `${lane.amount} on ${lane.network}` };
}

// The approval a Permit2 lane asks for once per token, sent from the paying wallet on the lane's chain and waited for.
async function approve(lane, tx) {
  const chainId = chainIdOf(lane);
  const rpc = opts.rpc ?? process.env.SAPPER_RPC_URL ?? RPC[chainId];
  if (!rpc) die(`Give an RPC for chain ${chainId} with --rpc to send the approval.`);
  const chain = defineChain({ id: chainId, name: `chain ${chainId}`, nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } });
  const pub = createPublicClient({ chain, transport: http(rpc) });
  const served = await pub.getChainId();
  if (served !== chainId) die(`The RPC ${rpc} serves chain ${served}, and the approval belongs on chain ${chainId}. Nothing was sent.`);
  const hash = await createWalletClient({ account: account(), chain, transport: http(rpc) }).sendTransaction({ to: tx.to, data: tx.data });
  const receipt = await pub.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") die(`The approval ${hash} reverted. Nothing was charged.`);
  process.stderr.write(`Approved Permit2 in ${hash}.\n`);
}

async function serve() {
  const remote = await connect();
  const server = new Server(remote.getServerVersion() ?? { name: "sapper", version: VERSION }, { capabilities: { tools: {}, resources: {} }, instructions: remote.getInstructions() });
  server.setRequestHandler(ListToolsRequestSchema, (req) => remote.listTools(req.params));
  server.setRequestHandler(CallToolRequestSchema, (req) => remote.callTool(req.params));
  server.setRequestHandler(ListResourcesRequestSchema, (req) => remote.listResources(req.params));
  server.setRequestHandler(ReadResourceRequestSchema, (req) => remote.readResource(req.params));
  await server.connect(new StdioServerTransport());
}

async function main() {
  if (opts.version) return console.log(VERSION);
  if (opts.help || command === "help") return console.log(HELP);
  if (!command) return serve();

  if (command === "key") return console.log((await disclosureKey()).publicKey);

  const client = await connect();
  try {
    if (command === "prepare") {
      const p = await prepare(client, arg);
      process.stderr.write(p.payment ? `The payment authorizes ${p.paying} to Sapper. It moves only when Sapper starts the scan, and only once.\n` : `The scan will use ${p.paying}.\n`);
      return console.log(JSON.stringify({ ...p.args, ...(p.payment ? { payment: p.payment } : {}) }, null, 2));
    }
    if (command === "scan") {
      const p = await prepare(client, arg);
      const meta = p.payment ? { "x402/payment": p.payment } : undefined;
      let res = await call(client, "sapper_scan", p.args, meta);
      if (res.isError && res.structuredContent?.approve) {
        try {
          checkApproval(p.lane, { ...res.structuredContent.approve, chainId: chainIdOf(p.lane) });
        } catch (err) {
          die(err.message);
        }
        if (!opts.approve) die(`${res.content[0].text}\nRun again with --approve to send that approval from SAPPER_KEY's wallet.`);
        await approve(p.lane, res.structuredContent.approve);
        res = await call(client, "sapper_scan", p.args, meta);
      }
      if (res.isError) die(res.structuredContent?.error ?? res.content[0].text);
      const settled = res._meta?.["x402/payment-response"];
      return console.log(`${res.content[0].text}\nOrder: ${res.structuredContent.scan.order}${settled ? `\nPayment: ${settled.transaction} on ${settled.network}` : ""}`);
    }
    if (command === "status") return console.log((await call(client, "sapper_scan_status", { order: arg })).content[0].text);
    if (command === "open") {
      const r = (await call(client, "sapper_report", { order: arg })).structuredContent;
      if (!r.ready) die(`No report to open yet (${r.status}).`);
      const key = await disclosureKey();
      if (key.publicKey !== r.sealedTo) die(`This report is sealed to ${r.sealedTo}, and your key is ${key.publicKey}. Use the wallet or signature you bought the scan with.`);
      const plain = sodium.to_string(sodium.crypto_box_seal_open(sodium.from_base64(r.report), sodium.from_base64(key.publicKey), key.secretKey));
      const pretty = JSON.stringify(JSON.parse(plain), null, 2);
      if (opts.out) {
        await writeFile(opts.out, `${pretty}\n`, { mode: 0o600 });
        return console.log(`Report written to ${opts.out}`);
      }
      return console.log(pretty);
    }
    die(`Unknown command "${command}".\n\n${HELP}`);
  } finally {
    await client.close();
  }
}

main().catch((err) => die(err instanceof Error ? err.message : String(err)));
