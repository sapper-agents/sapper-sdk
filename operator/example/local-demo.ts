// Runs an outside Breaker and an outside Checker from claim to payout: bun example/local-demo.ts <watched contract>
// It needs Sapper's operator API (SAPPER_API), which opens with the Elysium release, and a chain running Sapper's
// contracts (RPC_URL) with that contract open to the operator network. Until the API opens, `bun test` runs the same
// flow in-process. The keys are anvil's published development keys 8 and 9, which a default anvil funds; register and
// stake them on the operator network first.
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPublicClient, encodeFunctionData, formatUnits, http, parseAbi, parseEther, type Address } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { breaker, checker, sapperApi, type Bundle } from "../src";

const BREAKER_KEY = "0xdbda1821b80551c9d65939329250298aa3472ba22feea921c0cf5d620ea67b97";
const CHECKER_KEY = "0x2a871d0798f97d79848a013d4936a73bf4cc922c825d33c1cf7073dff6d409c6";
const rpc = process.env.RPC_URL ?? "http://127.0.0.1:8545";
const api = sapperApi(process.env.SAPPER_API ?? "http://127.0.0.1:8787");
// Sapper's settlement gate, on a chain this kit has no record of.
const gate = process.env.SAPPER_GATE as Address | undefined;
const target = (process.argv[2] ?? "").toLowerCase() as Address;
if (!/^0x[0-9a-f]{40}$/.test(target)) throw new Error("usage: bun example/local-demo.ts <watched contract>");

const net = await api.network();
const listed = (await api.scopes()).find((s) => s.target.toLowerCase() === target && s.chainId === net.chainId);
if (!listed) throw new Error(`${target} is not open to the operator network`);
console.log(`${target} is open to the operator network with ${listed.rules.length} declared rule${listed.rules.length === 1 ? "" : "s"}`);

// A demo run keeps its salts apart from any real Checker's sapper-checker.json.
const runner = await checker({ rpc, key: CHECKER_KEY, api, gate, statePath: join(tmpdir(), `sapper-demo-checker-${process.pid}.json`), log: (line) => console.log(`[checker] ${line}`) });
const stop = new AbortController();
void runner.run(stop.signal);

const op = await breaker({ rpc, key: BREAKER_KEY, api, gate, log: (line) => console.log(`[breaker] ${line}`) });
const attacker = privateKeyToAccount(generatePrivateKey()).address.toLowerCase() as Address;
const forkBlock = Number(await createPublicClient({ transport: http(rpc) }).getBlockNumber());
const withdraw = encodeFunctionData({ abi: parseAbi(["function withdraw(address to, uint256 amount)"]), args: [attacker, parseEther("12")] });
const bundle: Bundle = { version: 1, chainId: net.chainId, target, forkBlock, attacker, calls: [{ to: target, data: withdraw, value: "0" }], claim: { kind: "balance", token: "eth" } };

const check = await op.preflight(bundle);
console.log(`[breaker] preflight: ${check.reason}; rated ${check.severity} on a gain of $${check.gainUsd}`);
if (!check.confirmed) throw new Error("the bundle does not reproduce");
const { findingId } = await op.claim(bundle, { title: "Withdraw lost its owner check", summary: "After the latest upgrade any account can withdraw the vault's assets.", severity: check.severity });

let last = "";
for (;;) {
  const t = await op.track(findingId);
  if (t.status !== last) console.log(`[breaker] ${findingId.slice(0, 10)} is ${t.status}${t.severity ? ` (${t.severity})` : ""}`);
  last = t.status;
  if (["settled", "rejected", "expired"].includes(t.status)) break;
  await Bun.sleep(3000);
}
stop.abort();

const paid = await op.withdraw();
const usd = (v: bigint) => formatUnits(v, 6);
console.log(`[breaker] paid ${usd(paid.paid)} of the bounty token, bond of ${formatUnits(paid.bondReturned, net.stakeToken.decimals)} ${net.stakeToken.symbol} returned`);
console.log(`[checker] paid ${usd(await runner.collect())} of the bounty token for the replay`);
const record = await op.record();
console.log(`[breaker] record: ${record.claims} claimed, ${record.settled} paid, ${record.slashes} slashed`);
process.exit(0);
