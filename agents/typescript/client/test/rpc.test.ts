import { afterAll, expect, test } from "bun:test";
import { RunContext } from "@openai/agents";
import { encodeFunctionData, erc20Abi, getAddress, toHex, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { errorText, SapperClient, signerFromAccount } from "../src/index.js";
import { sapperTools } from "../src/openai-agents.js";
import { PERMIT2 } from "../src/pay.js";
import vectors from "../../../test-vectors.json" with { type: "json" };
import { ASSET, fakeApi } from "./fake-api.js";

const SECRET = "SECRETRPCKEY444";
const owner = privateKeyToAccount(vectors.privateKey as Hex);
const VAULT = "0x5fbdb2315678afecb367f032d93f642f64180aa3";
const approval = { chainId: 99901, to: getAddress(ASSET), data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [PERMIT2, 25_000_000n] }) };

// A JSON-RPC endpoint whose URL carries a provider key, serving `chainId`, that fails `failing` with an RPC error
// quoting the URL, and mines every transaction as reverted.
const servers: { stop: (force: boolean) => void }[] = [];
function rpc(chainId: number, failing?: string) {
  const hash = `0x${"ab".repeat(32)}`;
  const answers: Record<string, unknown> = {
    eth_chainId: toHex(chainId),
    eth_getTransactionCount: "0x0",
    eth_estimateGas: "0x5208",
    eth_gasPrice: "0x3b9aca00",
    eth_maxPriorityFeePerGas: "0x1",
    eth_getBlockByNumber: { number: "0x1", hash: `0x${"11".repeat(32)}`, timestamp: "0x1", baseFeePerGas: "0x1", transactions: [] },
    eth_sendRawTransaction: hash,
    eth_blockNumber: "0x1",
    eth_getTransactionReceipt: { transactionHash: hash, transactionIndex: "0x0", blockHash: `0x${"11".repeat(32)}`, blockNumber: "0x1", from: owner.address, to: approval.to, status: "0x0", logs: [], logsBloom: `0x${"00".repeat(256)}`, gasUsed: "0x5208", cumulativeGasUsed: "0x5208", effectiveGasPrice: "0x1", type: "0x2", contractAddress: null },
  };
  const server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const call = (await req.json()) as { id: number; method: string };
      if (call.method === failing) return Response.json({ jsonrpc: "2.0", id: call.id, error: { code: -32000, message: `insufficient funds for gas * price + value, see http://127.0.0.1/${SECRET}` } });
      return Response.json({ jsonrpc: "2.0", id: call.id, result: answers[call.method] ?? null });
    },
  });
  servers.push(server);
  return `http://127.0.0.1:${server.port}/v2/${SECRET}`;
}
afterAll(() => servers.forEach((s) => s.stop(true)));

const sent = (url: string) => signerFromAccount(owner, { rpcUrls: { 99901: url } }).sendTransaction!(approval).catch((e) => e);

test("every RPC failure on the approval path is a SapperError that names the chain and never the endpoint", async () => {
  for (const [url, code, said] of [
    [`http://127.0.0.1:1/v2/${SECRET}`, "unavailable", "The RPC endpoint for Elysium did not answer, so the Permit2 approval was not sent: HTTP request failed. Nothing was charged."],
    [rpc(31337), "approval_needed", "The RPC endpoint for Elysium serves chain 31337, so the Permit2 approval was not sent. Nothing was charged."],
    [rpc(99901, "eth_estimateGas"), "request_failed", "The Permit2 approval was not sent on Elysium: "],
    [rpc(99901, "eth_sendRawTransaction"), "request_failed", "The Permit2 approval was not sent on Elysium: "],
    [rpc(99901), "payment_refused", `The Permit2 approval 0x${"ab".repeat(32)} reverted on Elysium. Nothing was charged.`],
  ] as const) {
    const err = await sent(url);
    expect(err).toMatchObject({ name: "SapperError", code });
    expect(err.message).toStartWith(said);
    expect(err.message).toContain("Nothing was charged.");
    expect(`${err.message} ${err.stack} ${String(err.cause)}`).not.toContain(SECRET);
    expect(err.cause).toBeUndefined();
  }
});

test("a tool that hits a failing RPC answers in words, and never throws or quotes the endpoint", async () => {
  const api = fakeApi({ chainId: 99901, controllers: { [VAULT]: owner.address } });
  const client = new SapperClient({ apiUrl: "https://api.test", fetch: api.fetch, lane: "elysium" });
  const signer = signerFromAccount(owner, { rpcUrls: { 99901: `http://127.0.0.1:1/v2/${SECRET}` } });
  const [, , scan] = sapperTools({ client, signer, approve: true }) as any[];
  const out: string = await scan.invoke(new RunContext(), JSON.stringify({ contract: VAULT, rules: null, scanTime: null }));
  expect(out).toStartWith("Sapper: The RPC endpoint for Elysium did not answer");
  expect(out).not.toContain(SECRET);

  const unexpected = new Error(`HTTP request failed.\n\nURL: http://127.0.0.1:1/v2/${SECRET}\nDetails: fetch failed`);
  expect(errorText(unexpected)).toBe("Sapper: The request stopped on an unexpected error: HTTP request failed.");
  expect(errorText(new TypeError(`Failed to parse URL from https://rpc.test/${SECRET}`))).toBe("Sapper: The request stopped on an unexpected error: Failed to parse URL from the endpoint");
  expect(errorText("plain")).toBe("Sapper: The request stopped on an unexpected error: plain");
});
