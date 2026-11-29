#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { chmod, readFile, stat, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListResourcesRequestSchema, ListToolsRequestSchema, ReadResourceRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import sodium from "libsodium-wrappers";
import { createPublicClient, createWalletClient, defineChain, http, isAddress, keccak256, toBytes } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { chainIdOf, chainName, checkApproval, costOf, laneText, pickLane, readOffer, signPayment } from "../lib/pay.mjs";
import { cleanRules } from "../lib/rules.mjs";

const { version: VERSION } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
// Public endpoints for the one transaction a Permit2 lane may need first: the payer's approval of Permit2.
const RPC = { 99901: "https://rpc.elysium.kinetiq.xyz", 4663: "https://rpc.mainnet.chain.robinhood.com", 8453: "https://base-rpc.publicnode.com" };
// Must match the message the Sapper console signs; a different message derives a different key.
const DISCLOSURE_MESSAGE = "Sapper disclosure key\n\nSigning this message creates the key that opens your private Sapper findings. It does not authorize any transaction.";
// The control proof the API words for a one-off scan. Anything else a server asks SAPPER_KEY to sign is refused.
const challengeMessage = (target, chainId, challenge) => `Sapper one-off scan\nTarget: ${target}\nChain: ${chainId}\nChallenge: ${challenge}`;
// A rules file is a JSON array of at most 32 rules, as Sapper takes them; anything larger is refused unread.
const MAX_RULES_BYTES = 64 * 1024;
// secp256k1's group order: a private key is a number from 1 to this, exclusive.
const CURVE_ORDER = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const MAX_PRICE = "--max-price must be an amount in US dollars above 0 and at most 1,000, such as 25";
const ORDER = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const COMMANDS = ["key", "prepare", "scan", "status", "open", "help"];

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
  --max-price <usd>    for prepare and scan: the most one scan may cost, in US dollars, above 0 and at most
                       1,000 (default 25). On $SAPR it is checked against the dollar value of Sapper's quote
  --approve            for scan: if the lane needs a Permit2 approval first, send it from SAPPER_KEY's wallet
  --rpc <url>          RPC for that approval (default $SAPPER_RPC_URL, else the chain's public endpoint)
  --signature <0x..>   disclosure-key signature, instead of SAPPER_KEY, for key and open
  --rules <file>       JSON array of invariants to test, for prepare and scan (at most 32, 64 KB)
  --out <file>         write the opened report to a file readable by you only, instead of stdout

SAPPER_KEY is the private key of the wallet that pays, owns the contract and opens the report: 64 hex
characters, with or without 0x. It stays on this machine: only signatures leave it, and with --approve
the one approval transaction.
A Solana wallet pays the Solana lane with a stock x402 SVM client instead.`;

function die(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

// One line, with no URL in it: an RPC URL often carries a provider key, and viem's errors quote the URL they called.
function quiet(err) {
  const text = typeof err?.shortMessage === "string" ? err.shortMessage : err instanceof Error ? err.message : String(err);
  return (text.split("\n")[0] ?? "").replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>()]+/gi, "the endpoint").trim();
}

// parseArgs explains a mistake in a paragraph and a stack; one line is enough.
function parse() {
  try {
    return parseArgs({
      allowPositionals: true,
      options: { url: { type: "string" }, lane: { type: "string" }, "max-price": { type: "string" }, approve: { type: "boolean" }, rpc: { type: "string" }, signature: { type: "string" }, rules: { type: "string" }, out: { type: "string" }, help: { type: "boolean", short: "h" }, version: { type: "boolean", short: "v" } },
    });
  } catch (err) {
    const name = /'(?:-\w, )?(--?[\w-]+)/.exec(err.message)?.[1] ?? "An option";
    if (err.code === "ERR_PARSE_ARGS_UNKNOWN_OPTION") die(`Unknown option ${name}. Run sapper-mcp --help for the options.`);
    if (/does not take an argument/.test(err.message)) die(`${name} takes no value.`);
    if (name === "--max-price") die(`${MAX_PRICE}.`);
    if (err.code === "ERR_PARSE_ARGS_INVALID_OPTION_VALUE") die(`${name} needs a value.`);
    die(err.message.split("\n")[0]);
  }
}

// Never repeats the URL: one given here may carry a key.
function endpoint(raw, name) {
  const url = URL.canParse(raw) ? new URL(raw) : null;
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) die(`${name} must be an http or https URL.`);
  return url;
}

const { values: opts, positionals } = parse();
const [command, arg] = positionals;
const url = endpoint(opts.url ?? process.env.SAPPER_MCP_URL ?? "https://api.sapperagents.com/mcp", opts.url ? "--url" : "SAPPER_MCP_URL");

let wallet;
// Checked in range too, because viem's own error for a key off the curve repeats the key.
function account() {
  if (wallet) return wallet;
  const raw = (process.env.SAPPER_KEY ?? "").trim();
  if (!raw) die("Set SAPPER_KEY to the private key of the wallet that pays and controls the contract.");
  const hex = /^(?:0x)?([0-9a-f]{64})$/i.exec(raw)?.[1];
  if (!hex) die("SAPPER_KEY is not a private key: it needs 64 hex characters, with or without 0x.");
  const n = BigInt(`0x${hex}`);
  if (n === 0n || n >= CURVE_ORDER) die("SAPPER_KEY is not a private key an Ethereum account can have.");
  return (wallet = privateKeyToAccount(`0x${hex}`));
}

async function connect() {
  const client = new Client({ name: "sapper-mcp", version: VERSION });
  try {
    await client.connect(new StreamableHTTPClientTransport(url));
  } catch (err) {
    if (err?.code === 404) die(`Sapper's API at ${url.origin} does not offer an MCP server.`);
    die(`Could not connect to the MCP server at ${url.origin}: ${quiet(err)}`);
  }
  return client;
}

async function call(client, name, args, meta) {
  const res = await client.callTool({ name, arguments: args, ...(meta ? { _meta: meta } : {}) });
  if (res.isError && !res.structuredContent?.x402Version && !res.structuredContent?.approve) die(res.content?.map((c) => c.text).join("\n") || `${name} failed`);
  return res;
}

// "25" or "$2.5" in US dollars to micro-dollars: above 0 and at most $1,000, as in the GitHub Action.
function maxPrice() {
  const m = /^\$?(\d+)(?:\.(\d{1,6}))?$/.exec((opts["max-price"] ?? "25").trim());
  const micro = m ? BigInt(m[1]) * 1_000_000n + BigInt((m[2] ?? "").padEnd(6, "0")) : 0n;
  if (micro <= 0n || micro > 1_000_000_000n) die(`${MAX_PRICE}, got "${opts["max-price"]}".`);
  return micro;
}

const dollars = (micro) => `$${(Number(micro) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 6 })}`;

// The rules as a scan takes them, checked as @sapper-agents/client checks them, before anything is signed.
async function readRules(file) {
  const info = await stat(file).catch((err) => die(err.code === "ENOENT" ? `No rules file at ${file}.` : `Could not read the rules file ${file} (${err.code ?? err.message}).`));
  if (!info.isFile()) die(`${file} is not a file.`);
  if (info.size > MAX_RULES_BYTES) die(`${file} is larger than ${MAX_RULES_BYTES / 1024} KB. A scan takes at most 32 rules.`);
  let rules;
  try {
    rules = JSON.parse(await readFile(file, "utf8"));
  } catch (err) {
    die(`${file} is not valid JSON: ${err.message}`);
  }
  try {
    return cleanRules(rules);
  } catch (err) {
    die(`${file}: ${err.message}`);
  }
}

function checkSignature() {
  if (opts.signature !== undefined && !/^0x[0-9a-fA-F]{130}$/.test(opts.signature)) die("--signature must be the 65-byte 0x-prefixed signature of the disclosure message.");
}

async function disclosureKey() {
  await sodium.ready;
  checkSignature();
  const signature = opts.signature ?? (await account().signMessage({ message: DISCLOSURE_MESSAGE }));
  const kp = sodium.crypto_box_seed_keypair(toBytes(keccak256(signature)));
  return { publicKey: sodium.to_base64(kp.publicKey), secretKey: kp.privateKey };
}

const LANES = ["base", "elysium", "sapr", "home", "scan-time"];

// Everything prepare and scan need from the command line and SAPPER_KEY, checked before anything is sent. A mixed-case
// address must pass its EIP-55 checksum.
async function scanInput(contract) {
  if (!contract || !isAddress(contract, { strict: false })) die(`Give the address of the contract to scan: sapper-mcp ${command} 0x...`);
  if (!isAddress(contract) && contract !== `0x${contract.slice(2).toUpperCase()}`) die(`${contract} fails its EIP-55 checksum: the case of its letters does not match, so a character may be mistyped. Check it, or write it in lowercase.`);
  if (opts.lane && !LANES.includes(opts.lane)) die(`--lane is one of ${LANES.join(", ")}.`);
  if (opts.rpc !== undefined) endpoint(opts.rpc, "--rpc");
  return { target: contract.toLowerCase(), limit: maxPrice(), rules: opts.rules ? await readRules(opts.rules) : undefined, me: account() };
}

async function prepare(client, { target, limit, rules, me }) {
  let quote, lane;
  if (opts.lane !== "scan-time") {
    quote = readOffer((await call(client, "sapper_quote", {})).structuredContent);
    try {
      lane = pickLane(quote, opts.lane);
    } catch (err) {
      die(err.message);
    }
    if (costOf(lane) > limit) die(`A scan costs ${dollars(costOf(lane))} (${laneText(lane)}), above --max-price ${dollars(limit)}. Nothing was signed.`);
  }
  const issued = (await call(client, "sapper_scan_challenge", { contract: target })).structuredContent;
  const message = challengeMessage(target, issued?.chainId, issued?.challenge);
  if (!/^0x[0-9a-f]{64}$/.test(String(issued?.challenge)) || !Number.isSafeInteger(issued?.chainId) || issued.message !== message) {
    die("Sapper asked SAPPER_KEY to sign something other than a one-off scan challenge for this contract, so nothing was signed.");
  }
  const args = { contract: target, controller: me.address, controlSignature: await me.signMessage({ message }), challenge: issued.challenge, disclosureKey: (await disclosureKey()).publicKey, ...(rules ? { rules } : {}) };
  if (!lane) return { args: { ...args, scanTime: true }, payment: null, paying: "one scan of your scan time" };
  const { payment } = await signPayment(me, lane);
  // Worded from the lane that was signed, so the message says what the signature pays.
  return { args, payment, lane, paying: laneText(lane) };
}

// The approval a Permit2 payment asks for, sent from the paying wallet on the lane's chain and waited for.
// The RPC URL often carries a provider key, so no message here repeats it; they name the chain instead.
async function approve(lane, tx) {
  const chainId = chainIdOf(lane);
  const where = chainName(chainId);
  const rpc = opts.rpc ?? process.env.SAPPER_RPC_URL ?? RPC[chainId];
  if (!rpc) die(`Give an RPC endpoint for ${where} with --rpc to send the approval.`);
  if (!opts.rpc && process.env.SAPPER_RPC_URL) endpoint(rpc, "SAPPER_RPC_URL");
  const chain = defineChain({ id: chainId, name: where, nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } });
  const transport = http(rpc, { timeout: 30_000 });
  const pub = createPublicClient({ chain, transport });
  const failed = (what) => (err) => die(`${what}: ${quiet(err).replace(/\.$/, "")}. Nothing was charged.`);
  const served = await pub.getChainId().catch(failed(`The RPC endpoint for ${where} did not answer, so the approval was not sent`));
  if (served !== chainId) die(`The RPC endpoint for ${where} serves ${chainName(served)}, and the approval belongs on ${where}. Nothing was sent.`);
  const hash = await createWalletClient({ account: account(), chain, transport }).sendTransaction({ to: tx.to, data: tx.data }).catch(failed(`The approval was not sent on ${where}`));
  const receipt = await pub.waitForTransactionReceipt({ hash, timeout: 120_000 }).catch(failed(`The approval ${hash} was sent on ${where}, and its receipt could not be read`));
  if (receipt.status !== "success") die(`The approval ${hash} reverted on ${where}. Nothing was charged.`);
  process.stderr.write(`Approved Permit2 on ${where} in ${hash}.\n`);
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

// What a command takes, checked before any request.
async function checked() {
  if (!COMMANDS.includes(command)) die(`Unknown command "${command}". Run sapper-mcp --help for the commands.`);
  if (positionals.length > 2) die(`sapper-mcp ${command} takes one argument.`);
  if (command === "prepare" || command === "scan") return scanInput(arg);
  if (command === "status" || command === "open") {
    if (!arg || !ORDER.test(arg)) die(`Give the scan order id: sapper-mcp ${command} <order>.`);
    if (command === "open" && opts.signature === undefined) account();
    checkSignature();
  }
}

async function main() {
  if (opts.version) return console.log(VERSION);
  if (opts.help || command === "help") return console.log(HELP);
  if (!command) return serve();

  const input = await checked();
  if (command === "key") return console.log((await disclosureKey()).publicKey);

  const client = await connect();
  try {
    if (command === "prepare") {
      const p = await prepare(client, input);
      process.stderr.write(p.payment ? `The payment authorizes ${p.paying} to Sapper. It moves only when Sapper starts the scan, and only once.\n` : `The scan will use ${p.paying}.\n`);
      return console.log(JSON.stringify({ ...p.args, ...(p.payment ? { payment: p.payment } : {}) }, null, 2));
    }
    if (command === "scan") {
      const p = await prepare(client, input);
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
      // The payment is in, so a reply without the usual fields still ends without an error.
      const settled = res._meta?.["x402/payment-response"];
      const order = res.structuredContent?.scan?.order;
      return console.log([res.content?.[0]?.text ?? "The scan started.", order && `Order: ${order}`, settled && `Payment: ${settled.transaction} on ${settled.network}`].filter(Boolean).join("\n"));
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
        // mode only applies to a new file, so an existing one is narrowed first.
        await chmod(opts.out, 0o600).catch((err) => err.code === "ENOENT" || Promise.reject(err));
        await writeFile(opts.out, `${pretty}\n`, { mode: 0o600 });
        return console.log(`Report written to ${opts.out}`);
      }
      return console.log(pretty);
    }
  } finally {
    await client.close();
  }
}

main().catch((err) => die(quiet(err)));
