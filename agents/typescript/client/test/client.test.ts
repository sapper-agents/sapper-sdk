import { expect, test } from "bun:test";
import { privateKeyToAccount } from "viem/accounts";
import { encodeFunctionData, erc20Abi, getAddress, keccak256, maxUint256, toBytes, verifyMessage, type Hex } from "viem";
import { DEFAULT_API_URL, DISCLOSURE_MESSAGE, keypairFromSignature, openSealed, SapperClient, SapperError, signerFromAccount, type Approval, type SapperSigner } from "../src/index.js";
import { PERMIT2 } from "../src/pay.js";
import vectors from "../../../test-vectors.json" with { type: "json" };
import { ASSET, fakeApi, TREASURY, type FakeOptions } from "./fake-api.js";

const owner = privateKeyToAccount(vectors.privateKey as Hex);
const signer = signerFromAccount(owner);
const VAULT = "0x5FbDB2315678afecb367f032d93F642f64180aa3";
const vault = VAULT.toLowerCase();
const decode = (h: string) => JSON.parse(Buffer.from(h, "base64").toString());

const setup = (o: FakeOptions = {}, client: Partial<ConstructorParameters<typeof SapperClient>[0]> = {}) => {
  const api = fakeApi({ controllers: { [vault]: owner.address }, ...o });
  return { api, client: new SapperClient({ apiUrl: "https://api.test", fetch: api.fetch, ...client }) };
};
const elysium = (o: FakeOptions = {}, client: Partial<ConstructorParameters<typeof SapperClient>[0]> = {}) => setup({ chainId: 99901, ...o }, client);

const counting = (inner: SapperSigner) => {
  const calls = { message: 0, typed: 0, sent: [] as Approval[] };
  return {
    calls,
    signer: {
      address: inner.address,
      signMessage: (m: string) => (calls.message++, inner.signMessage(m)),
      signTypedData: ((t: any) => (calls.typed++, inner.signTypedData(t))) as SapperSigner["signTypedData"],
      sendTransaction: async (tx: Approval) => (calls.sent.push(tx), `0x${"ef".repeat(32)}` as Hex),
    } as SapperSigner,
  };
};
const posts = (api: ReturnType<typeof fakeApi>) => api.calls.filter((c) => c.method === "POST");

test("disclosure key and sealed box match the Sapper console", async () => {
  const signature = await owner.signMessage({ message: DISCLOSURE_MESSAGE });
  expect(signature).toBe(vectors.signature as Hex);
  const key = await keypairFromSignature(signature);
  expect(key.publicKey).toBe(vectors.publicKey);
  expect(await openSealed(vectors.sealed, key)).toBe(vectors.plaintext);
  expect(keccak256(toBytes(signature))).toMatch(/^0x/);
});

test("status checks the chain Sapper settles on by default, read from the API, and refuses bad addresses locally", async () => {
  const { api, client } = elysium({ watched: [vault] });
  const s = await client.status(VAULT);
  expect(api.calls.map((c) => c.path)).toEqual(["/chains", `/contracts/99901/${vault}`]);
  expect(s).toMatchObject({ state: "watched", watched: true, chain: "Elysium", findings: { confirmed: 1, settled: 0 } });
  await expect(client.status("0x1234")).rejects.toMatchObject({ code: "invalid_address" });
  expect((await client.status(VAULT, { chainId: 4663 })).chainId).toBe(4663);
  expect(api.calls.filter((c) => c.path === "/chains")).toHaveLength(1);
  const pinned = setup({ chainId: 99901 }, { chainId: 8453 });
  expect((await pinned.client.status(VAULT)).chainId).toBe(8453);
  expect(pinned.api.calls.map((c) => c.path)).toEqual(["/chains", `/contracts/8453/${vault}`]);
});

test("a chain Sapper does not list is refused with the chains it covers, for status and scan alike", async () => {
  const covers = "It covers Elysium (99901), Robinhood Chain (4663), Base (8453), Arbitrum One (42161) and Ethereum (1).";
  const { api, client } = elysium();
  for (const status of [() => client.status(VAULT, { chainId: 10 }), () => setup({ chainId: 99901 }, { chainId: 10 }).client.status(VAULT)]) {
    await expect(status()).rejects.toMatchObject({ code: "unsupported_chain", message: `Chain 10 is not a chain Sapper covers. ${covers}` });
  }
  expect(api.calls.map((c) => c.path)).toEqual(["/chains"]);

  const { calls, signer: wallet } = counting(signer);
  await expect(client.scan({ contract: VAULT, signer: wallet, chainId: 10 })).rejects.toMatchObject({ code: "unsupported_chain", message: "One-off scans cover contracts on Elysium (99901), and this one is on chain 10. Nothing was signed." });
  await expect(client.scan({ contract: VAULT, signer: wallet, chainId: 8453 })).rejects.toMatchObject({ code: "unsupported_chain", message: "One-off scans cover contracts on Elysium (99901), and this one is on Base (8453). Nothing was signed." });
  expect([calls.message, calls.typed, posts(api).length]).toEqual([0, 0, 0]);
  expect(await client.scan({ contract: VAULT, signer, chainId: 99901, lane: "elysium", approve: false }).catch((e) => e.code)).toBe("approval_needed");

  // While the chain list does not answer, the API is left to answer for the chain.
  const closed = setup({ answers: { "/chains": () => new Response("404 Not Found", { status: 404 }) } });
  expect((await closed.client.status(VAULT, { chainId: 10 })).chainId).toBe(10);
});

test("the quote names each lane a wallet can pay, in Sapper's order, with its price in dollars", async () => {
  const rh = await setup().client.quote();
  expect(rh).toMatchObject({ chainId: 4663, chain: "Robinhood Chain", price: 25_000_000n, priceLabel: "25 USDG on Robinhood Chain" });
  expect(rh.lanes.map((l) => l.kind)).toEqual(["home"]);

  const ey = await elysium().client.quote();
  expect(ey).toMatchObject({ chainId: 99901, chain: "Elysium", price: 25_000_000n, priceLabel: "25 USDC on Base" });
  expect(ey.lanes.map((l) => [l.kind, l.label, l.cost])).toEqual([
    ["base", "25 USDC on Base", 25_000_000n],
    ["elysium", "25 USDC on Elysium", 25_000_000n],
    ["sapr", "5,000,000 $SAPR on Elysium (20 USDC of value)", 20_000_000n],
  ]);
  expect(ey.offer.accepts).toHaveLength(4);
});

test("on Robinhood Chain a paid scan signs one EIP-3009 payment and proves control by the challenge", async () => {
  const { api, client } = setup();
  const order = await client.scan({ contract: VAULT, signer });
  expect(order).toMatchObject({ status: "queued", target: VAULT, chainId: 4663, paid: "25 USDG on Robinhood Chain" });
  const [post] = posts(api);
  expect(post!.headers["payment-signature"]).toBeUndefined();
  const payment = decode(post!.headers["x-payment"]!);
  expect(payment).toMatchObject({ x402Version: 1, scheme: "exact", network: "eip155:4663" });
  expect(payment.payload.authorization).toMatchObject({ from: owner.address.toLowerCase(), value: "25000000" });
  expect(Number(payment.payload.authorization.validBefore) - Math.floor(Date.now() / 1000)).toBeLessThanOrEqual(600);
  expect(post!.body).toMatchObject({ target: vault, controller: owner.address, disclosureKey: vectors.publicKey, rules: [], watchTokens: [] });
  const challenge = api.calls.find((c) => c.path === "/scan/challenge")!;
  expect(challenge).toBeDefined();
  expect(await verifyMessage({ address: owner.address, message: `Sapper one-off scan\nTarget: ${vault}\nChain: 4663\nChallenge: ${post!.body.challenge}`, signature: post!.body.controlSignature })).toBe(true);
});

test("on Elysium the Permit2 lane stops at the approval with nothing charged, or sends it and pays", async () => {
  const { api, client } = elysium({}, { lane: "elysium" });
  const w = counting(signer);
  const err = await client.scan({ contract: VAULT, signer: w.signer }).catch((e) => e);
  expect(err).toBeInstanceOf(SapperError);
  expect(err.code).toBe("approval_needed");
  expect(err.approve).toEqual({ chainId: 99901, to: getAddress(ASSET), data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [PERMIT2, 25_000_000n] }) });
  expect(err.message).toContain("Nothing was charged");
  expect(err.message).toContain("on Elysium");
  expect(api.orders.size).toBe(0);
  expect(w.calls.sent).toEqual([]);

  const sending: SapperSigner = { ...w.signer, sendTransaction: async (tx) => (w.calls.sent.push(tx), api.approved.add(owner.address.toLowerCase()), `0x${"ef".repeat(32)}`) };
  const order = await client.scan({ contract: VAULT, signer: sending, approve: true });
  expect(order).toMatchObject({ status: "queued", chainId: 99901, paid: "25 USDC on Elysium" });
  expect(w.calls.sent).toHaveLength(1);
  const paid = posts(api).at(-1)!;
  expect(paid.headers["x-payment"]).toBeUndefined();
  const payment = decode(paid.headers["payment-signature"]!);
  expect(payment).toMatchObject({ x402Version: 2, accepted: { network: "eip155:99901", extra: { assetTransferMethod: "permit2" } } });
  expect(payment.payload.permit2Authorization).toMatchObject({ from: owner.address, spender: "0x402085c248EeA27D92E8b30b2C58ed07f9E20001", permitted: { amount: "25000000" } });
  // The same signed payment goes again after the approval.
  expect(posts(api).at(-2)!.headers["payment-signature"]).toBe(paid.headers["payment-signature"]);
});

test("the first lane in Sapper's offer is the default, and another is chosen by name", async () => {
  const { api, client } = elysium();
  expect(await client.scan({ contract: VAULT, signer })).toMatchObject({ paid: "25 USDC on Base" });
  const base = decode(posts(api)[0]!.headers["payment-signature"]!);
  expect(base).toMatchObject({ accepted: { network: "eip155:8453" }, payload: { authorization: { to: "0x000000000000000000000000000000000000ba5e", value: "25000000" } } });
  await expect(client.scan({ contract: VAULT, signer, lane: "home" })).rejects.toMatchObject({ code: "no_lane" });
});

test("a $SAPR payment whose quote expired is signed again from the fresh offer once", async () => {
  const { api, client } = elysium({ approved: [owner.address], expireFirstQuote: true }, { lane: "sapr" });
  const order = await client.scan({ contract: VAULT, signer });
  expect(order.paid).toBe("5,000,000 $SAPR on Elysium (20 USDC of value)");
  const [first, second] = posts(api).map((p) => decode(p.headers["payment-signature"]!));
  expect(first.accepted.extra.quote.id).toBe("q-1");
  expect(second.accepted.extra.quote.id).not.toBe("q-1");
  expect(posts(api)).toHaveLength(2);
});

test("scan time pays with no transfer, and a wallet without enough is told so", async () => {
  const { api, client } = elysium({ scanTime: { [owner.address]: 1 } });
  const w = counting(signer);
  expect(await client.scan({ contract: VAULT, signer: w.signer, pay: "scan-time" })).toMatchObject({ paid: "one scan of scan time", paymentTx: null });
  const [post] = posts(api);
  expect(post!.headers).toMatchObject({ "sapper-payment": "scan-time" });
  expect(post!.headers["payment-signature"] ?? post!.headers["x-payment"]).toBeUndefined();
  expect(w.calls.typed).toBe(0);
  await expect(client.scan({ contract: VAULT, signer, pay: "scan-time" })).rejects.toMatchObject({ code: "no_scan_time" });
});

test("nothing is signed for a watched contract or a lane above the price limit", async () => {
  const watched = setup({ watched: [vault] });
  const w = counting(signer);
  await expect(watched.client.scan({ contract: VAULT, signer: w.signer })).rejects.toMatchObject({ code: "already_watched" });
  const dear = setup({ price: 30_000_000n });
  const err = await dear.client.scan({ contract: VAULT, signer: w.signer }).catch((e) => e);
  expect(err).toMatchObject({ code: "price_too_high" });
  expect(err.message).toBe("A scan costs $30 (30 USDG on Robinhood Chain), above this client's limit of $25. Nothing was signed.");
  const capped = setup({}, { maxPrice: 24_999_999n });
  await expect(capped.client.scan({ contract: VAULT, signer: w.signer })).rejects.toThrow("above this client's limit of $24.999999");
  expect(w.calls).toEqual({ message: 0, typed: 0, sent: [] });
  expect([...watched.api.calls, ...dear.api.calls, ...capped.api.calls].some((c) => c.method === "POST")).toBe(false);
});

test("a wallet that does not control the target is refused without a charge", async () => {
  const { api, client } = setup({ controllers: {} });
  const err = await client.scan({ contract: VAULT, signer }).catch((e) => e);
  expect(err).toBeInstanceOf(SapperError);
  expect(err.code).toBe("not_controller");
  expect(err.message).toContain("Nothing was charged");
  expect(api.orders.size).toBe(0);
});

test("smart-account and unstable signatures are caught before anything is sent", async () => {
  const other = privateKeyToAccount(`0x${"11".repeat(32)}`);
  const smart: SapperSigner = { ...signer, signTypedData: ((t: any) => other.signTypedData(t)) as SapperSigner["signTypedData"] };
  for (const { api, client } of [setup(), elysium({}, { lane: "elysium" })]) {
    await expect(client.scan({ contract: VAULT, signer: smart })).rejects.toMatchObject({ code: "unsupported_wallet" });
    expect(posts(api)).toHaveLength(0);
  }
  let n = 0;
  const unstable: SapperSigner = { ...signer, address: other.address, signMessage: (m) => other.signMessage({ message: `${m}${n++}` }) };
  const { api, client } = setup();
  await expect(client.scan({ contract: VAULT, signer: unstable })).rejects.toMatchObject({ code: "unstable_signature" });
  expect(posts(api)).toHaveLength(0);
});

test("results say found and severity only; the report opens with the buyer's key alone", async () => {
  const { api, client } = setup();
  const { order } = await client.scan({ contract: VAULT, signer });
  expect(await client.scanResult(order)).toMatchObject({ status: "queued", done: false, found: null, advisory: false, severity: null, reportReady: false });
  await expect(client.openReport(order, signer)).rejects.toMatchObject({ code: "not_ready" });

  await api.confirm(order, "Critical");
  const r = await client.scanResult(order);
  expect(r).toMatchObject({ status: "finding", done: true, found: true, advisory: false, severity: "Critical", reportReady: true, sealedTo: vectors.publicKey });
  expect(JSON.stringify(r)).not.toContain("owner check");

  const report = await client.openReport(order, signer);
  expect(report).toMatchObject({ order, severity: "Critical", title: "Withdraw lost its owner check" });
  const stranger = signerFromAccount(privateKeyToAccount(`0x${"22".repeat(32)}`));
  await expect(client.openReport(order, stranger)).rejects.toMatchObject({ code: "wrong_key" });
});

test("an advisory is done and found, and says no replay confirmed it", async () => {
  const { api, client } = setup();
  const { order } = await client.scan({ contract: VAULT, signer });
  await api.confirm(order, "High", "advisory");
  expect(await client.scanResult(order)).toMatchObject({ status: "advisory", done: true, found: true, advisory: true, severity: "High", reportReady: true });
});

test("waitForResult follows the scan to a clear result", async () => {
  const { api, client } = setup();
  const { order } = await client.scan({ contract: VAULT, signer });
  const seen: string[] = [];
  setTimeout(() => api.setStatus(order, "clear"), 30);
  const r = await client.waitForResult(order, { intervalMs: 10, onUpdate: (u) => seen.push(u.status) });
  expect(r).toMatchObject({ done: true, found: false, severity: null });
  expect(seen).toEqual(["queued", "clear"]);
});

test("an approval other than Permit2 for exactly the payment is refused before any wallet sees it", async () => {
  const approve = (args: readonly [`0x${string}`, bigint]) => encodeFunctionData({ abi: erc20Abi, functionName: "approve", args });
  const wrong = [
    { data: approve([PERMIT2, maxUint256]) },
    { data: approve(["0x000000000000000000000000000000000000dead", 25_000_000n]) },
    { to: "0x00000000000000000000000000000000000000ff" },
    { data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [PERMIT2, 25_000_000n] }) },
    { value: "1" },
  ];
  for (const approval of wrong) {
    const { api, client } = elysium({ approval }, { lane: "elysium" });
    const w = counting(signer);
    for (const allowed of [false, true]) {
      const err = await client.scan({ contract: VAULT, signer: w.signer, approve: allowed }).catch((e) => e);
      expect(err).toMatchObject({ code: "payment_refused" });
      expect(err.message).toContain("so nothing was sent");
      expect(err.approve).toBeUndefined();
    }
    expect(w.calls.sent).toEqual([]);
    expect(api.orders.size).toBe(0);
  }
});

test("signerFromAccount sends the approval only through an RPC that serves the lane's chain", async () => {
  const methods: string[] = [];
  const rpc = Bun.serve({ port: 0, fetch: async (req) => {
    const call = (await req.json()) as { id: number; method: string };
    methods.push(call.method);
    return Response.json({ jsonrpc: "2.0", id: call.id, result: call.method === "eth_chainId" ? "0x1" : null });
  } });
  try {
    const wallet = signerFromAccount(owner, { rpcUrls: { 99901: `http://127.0.0.1:${rpc.port}` } });
    const tx = { chainId: 99901, to: getAddress(ASSET), data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [PERMIT2, 25_000_000n] }) };
    await expect(wallet.sendTransaction!(tx)).rejects.toThrow("serves chain 1, so the Permit2 approval was not sent");
    expect(methods).toEqual(["eth_chainId"]);
  } finally {
    rpc.stop(true);
  }
});

test("the control proof is signed only over the one-off scan challenge, never the disclosure message", async () => {
  for (const challengeMessage of [DISCLOSURE_MESSAGE, "Sapper one-off scan\nTarget: 0x0000000000000000000000000000000000000001\nChain: 4663\nChallenge: 0x01"]) {
    const { api, client } = setup({ challengeMessage });
    const w = counting(signer);
    const err = await client.scan({ contract: VAULT, signer: w.signer }).catch((e) => e);
    expect(err).toMatchObject({ code: "request_failed" });
    expect(err.message).toContain("so nothing was signed");
    // Two signatures derive the disclosure key; none goes to the control proof.
    expect(w.calls).toMatchObject({ message: 2, typed: 0 });
    expect(posts(api)).toHaveLength(0);
  }
});

test("$SAPR pays only when chosen, for the amount its quote names, and every lane's window is at most 15 minutes", async () => {
  const saprFirst = (lanes: Record<string, unknown>[]) => [lanes[2]!, ...lanes.slice(0, 2)];
  const first = elysium({ lanes: saprFirst });
  expect(await first.client.scan({ contract: VAULT, signer })).toMatchObject({ paid: "25 USDC on Base" });
  expect((await first.client.quote()).priceLabel).toBe("25 USDC on Base");

  const only = elysium({ lanes: (l) => [l[2]!] });
  const err = await only.client.scan({ contract: VAULT, signer }).catch((e) => e);
  expect(err).toMatchObject({ code: "no_lane" });
  expect(err.message).toContain("which pays only when you choose the sapr lane");

  const misquoted = elysium({ approved: [owner.address], lanes: (l) => [{ ...l[2]!, amount: "6000000000000000000000000" }] }, { lane: "sapr" });
  await expect(misquoted.client.scan({ contract: VAULT, signer })).rejects.toMatchObject({ code: "quote_mismatch" });
  expect(posts(misquoted.api)).toHaveLength(0);

  const long = (lanes: Record<string, unknown>[]) => lanes.map((l) => ({ ...l, maxTimeoutSeconds: 86_400 }));
  for (const lane of ["base", "elysium"] as const) {
    const { api, client } = elysium({ approved: [owner.address], lanes: long }, { lane });
    await client.scan({ contract: VAULT, signer });
    const p = decode(posts(api).at(-1)!.headers["payment-signature"]!).payload;
    const until = Number(p.authorization?.validBefore ?? p.permit2Authorization.deadline);
    expect(until - Math.floor(Date.now() / 1000)).toBeLessThanOrEqual(900);
  }
});

test("a $SAPR amount shows six decimals at most, without trailing zeros", async () => {
  const { client } = elysium({ lanes: (l) => [{ ...l[2]!, amount: "1100000100000000000" }] });
  expect((await client.quote()).lanes[0]!.label).toBe("1.1 $SAPR on Elysium (20 USDC of value)");
});

test("a paid scan returns its order even when the lookup after it fails", async () => {
  const { client } = setup({ lookupFails: true });
  expect(await client.scan({ contract: VAULT, signer })).toMatchObject({ status: "queued", paymentTx: null, paid: "25 USDG on Robinhood Chain" });
});

test("a dropped connection keeps its cause, and openReport checks the order id first", async () => {
  const cause = new TypeError("fetch failed");
  const down = new SapperClient({ apiUrl: "https://api.test", fetch: (async () => { throw cause; }) as unknown as typeof fetch });
  const err = await down.status(VAULT, { chainId: 4663 }).catch((e) => e);
  expect(err).toMatchObject({ code: "unavailable", cause });
  const { api, client } = setup();
  await expect(client.openReport("../chains", signer)).rejects.toMatchObject({ code: "not_found" });
  expect(api.calls).toHaveLength(0);
});

test("an advisory whose report is still sealing is pending, not missing", async () => {
  const { api, client } = setup();
  const { order } = await client.scan({ contract: VAULT, signer });
  api.setStatus(order, "advisory");
  await expect(client.openReport(order, signer)).rejects.toThrow("The report is still being sealed");
});

test("a route the API does not offer is unavailable and names only its origin", async () => {
  const plain = () => new Response("404 Not Found", { status: 404, headers: { "content-type": "text/plain" } });
  for (const answer of [plain, () => new Response(null, { status: 404 })]) {
    const { client } = setup({ answers: { "/chains": answer, "/contracts/.*": answer } });
    for (const call of [() => client.status(VAULT), () => client.status(VAULT, { chainId: 4663 }), () => client.home()]) {
      const err = await call().catch((e) => e);
      expect(err).toMatchObject({ code: "unavailable", status: 404 });
      expect(err.message).toBe("The API at https://api.test does not offer this route.");
    }
  }
  const { client } = setup({ answers: { "/contracts/.*": () => Response.json({ error: "Unknown chain." }, { status: 404 }) } });
  await expect(client.status(VAULT, { chainId: 1 })).rejects.toMatchObject({ code: "not_found", message: "Unknown chain." });
});

test("the quote works while the chain list is not open, on the lane of the chain the client pays on", async () => {
  const closed = { "/chains": () => new Response("404 Not Found", { status: 404 }) };
  const production = (o: FakeOptions = {}, c: Partial<ConstructorParameters<typeof SapperClient>[0]> = {}) => {
    const api = fakeApi({ ...o, answers: { ...closed, ...o.answers } });
    return { api, client: new SapperClient({ fetch: api.fetch, ...c }) };
  };
  const pinned = production({}, { chainId: 4663 });
  expect(await pinned.client.quote()).toMatchObject({ chainId: 4663, chain: "Robinhood Chain", price: 25_000_000n, priceLabel: "25 USDG on Robinhood Chain" });
  expect(pinned.client.apiUrl).toBe(DEFAULT_API_URL);
  expect(pinned.api.calls.map((c) => c.path)).toEqual(["/scan/quote", "/chains"]);

  // Sapper's own API settles on Elysium, and without a chainId the client pays it there.
  const ey = await production({ chainId: 99901 }).client.quote();
  expect(ey).toMatchObject({ chainId: 99901, chain: "Elysium", price: 25_000_000n, priceLabel: "25 USDC on Base" });
  expect(ey.lanes.map((l) => [l.kind, l.chainId, l.label])).toEqual([
    ["base", 8453, "25 USDC on Base"],
    ["elysium", 99901, "25 USDC on Elysium"],
    ["sapr", 99901, "5,000,000 $SAPR on Elysium (20 USDC of value)"],
  ]);
  await expect(production().client.quote()).rejects.toMatchObject({ code: "no_lane", message: "The offer asks for a payment on Robinhood Chain, and this client pays Sapper on Elysium. Nothing was signed." });
  const elsewhere = production({ answers: { "/scan/quote": () => Response.json({ x402Version: 1, accepts: [{ scheme: "exact", network: "eip155:1", maxAmountRequired: "25000000", payTo: TREASURY, asset: ASSET, extra: { name: "Global Dollar", version: "1" } }] }) } });
  await expect(elsewhere.client.quote()).rejects.toMatchObject({ code: "no_lane", message: "The offer asks for a payment on chain 1, and this client pays Sapper on Elysium. Nothing was signed." });

  const other = fakeApi({ answers: closed });
  const err = await new SapperClient({ apiUrl: "https://api.test", fetch: other.fetch }).quote().catch((e) => e);
  expect(err).toMatchObject({ code: "unavailable" });
  expect(err.message).toContain("new SapperClient({ chainId: 99901 }) for Elysium");
  expect(err.message).toEndWith("Nothing was signed.");

  // When the chain list answers, it names the chain the offer's own lane pays on.
  const listed = setup({}, { chainId: 99901 });
  expect((await listed.client.quote()).lanes.map((l) => l.kind)).toEqual(["home"]);
});

test("waitForResult times out with the order and how to keep waiting", async () => {
  const { client } = setup();
  const { order } = await client.scan({ contract: VAULT, signer });
  const err = await client.waitForResult(order, { timeoutMs: 50, intervalMs: 10 }).catch((e) => e);
  expect(err).toMatchObject({ code: "timed_out" });
  expect(err.message).toBe(`Scan ${order} is not done after 0.05 seconds: waiting for a scanner. It keeps running. Call waitForResult("${order}") to keep waiting, or scanResult("${order}") to check it once.`);
});

test("a second 412 after the approval was sent names its transaction", async () => {
  const { api, client } = elysium({}, { lane: "elysium" });
  const w = counting(signer);
  const err = await client.scan({ contract: VAULT, signer: w.signer, approve: true }).catch((e) => e);
  expect(err).toMatchObject({ code: "approval_needed", approve: { chainId: 99901, to: getAddress(ASSET) } });
  expect(err.message).toBe(`The Permit2 approval was sent in 0x${"ef".repeat(32)} and Sapper does not see it yet. Nothing was charged. Scan again once it confirms.`);
  expect(w.calls.sent).toHaveLength(1);
  expect(api.orders.size).toBe(0);
});
