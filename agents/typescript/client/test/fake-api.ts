// A stand-in for Sapper's public API that checks payments and signatures the way the real API does, so the
// packages can be tested without a chain. Sapper's own API tests run the client against the real one.
import sodium from "libsodium-wrappers";
import { encodeFunctionData, erc20Abi, getAddress, verifyMessage, verifyTypedData, type Address, type Hex } from "viem";
import { eip3009Types, permit2Types, PERMIT2, X402_PERMIT2_PROXY } from "../src/pay.js";

export const PRICE = 25_000_000n;
export const TREASURY = "0x000000000000000000000000000000000000beef" as Address;
export const BASE_PAYEE = "0x000000000000000000000000000000000000ba5e" as Address;
export const ASSET = "0x00000000000000000000000000000000000ca5a0" as Address;
export const USDC_BASE = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913" as Address;
export const SAPR = "0x00000000000000000000000000000000000005a9" as Address;
// The chains Sapper's API lists, as it lists them.
export const CHAINS = [[99901, "Elysium"], [4663, "Robinhood Chain"], [8453, "Base"], [42161, "Arbitrum One"], [1, "Ethereum"]] as const;

type Order = { id: string; target: string; status: string; severity: string | null; sealedTo: string; disclosure: string | null; paymentTx: Hex | null };

export type FakeOptions = {
  /** 4663: Robinhood Chain, with the USDG EIP-3009 lane only. 99901: Elysium, with Base USDC, Elysium USDC and $SAPR. */
  chainId?: number;
  price?: bigint;
  controllers?: Record<string, string>;
  watched?: string[];
  /** Wallets that have approved Permit2 for the Elysium lanes. */
  approved?: string[];
  /** Scans of scan time each wallet holds. */
  scanTime?: Record<string, number>;
  /** The first $SAPR payment is refused with a fresh offer, as when its quote expired. */
  expireFirstQuote?: boolean;
  /** Fields that replace the Permit2 approval the API asks for, as a faulty API would. */
  approval?: { to?: string; data?: Hex; value?: string };
  /** The message the challenge asks the controller to sign, in place of the real one. */
  challengeMessage?: string;
  /** Lanes in place of the Elysium offer's, and the $SAPR lane's amount and quote. */
  lanes?: (lanes: Record<string, unknown>[]) => Record<string, unknown>[];
  /** Order lookups fail, as when the API drops a request just after a payment. */
  lookupFails?: boolean;
  /** Answers in place of the usual ones, by path pattern, for example a router's plain 404 for a route the API does not offer. */
  answers?: Record<string, () => Response>;
};

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const encode = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64");
const decode = (h: string) => JSON.parse(Buffer.from(h, "base64").toString("utf8"));
const message = (target: string, chainId: number, challenge: string) => `Sapper one-off scan\nTarget: ${target.toLowerCase()}\nChain: ${chainId}\nChallenge: ${challenge}`;

export function fakeApi(options: FakeOptions = {}) {
  const chainId = options.chainId ?? 4663;
  const elysium = chainId === 99901;
  const price = options.price ?? PRICE;
  const orders = new Map<string, Order>();
  const challenges = new Map<string, { target: string; used: boolean }>();
  const approved = new Set((options.approved ?? []).map((a) => a.toLowerCase()));
  const scanTime = Object.fromEntries(Object.entries(options.scanTime ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
  const calls: { method: string; path: string; headers: Record<string, string>; body: any }[] = [];
  let quoteSerial = 0;
  let expire = Boolean(options.expireFirstQuote);

  const homeLane = { scheme: "exact", network: "eip155:4663", maxAmountRequired: price.toString(), resource: "/scan", description: "One-off Sapper scan", mimeType: "application/json", payTo: TREASURY.toLowerCase(), maxTimeoutSeconds: 600, asset: ASSET.toLowerCase(), extra: { name: "Global Dollar", version: "1" } };
  const v2 = () => {
    const quote = { id: `q-${++quoteSerial}`, charged: "20000000", amount: "5000000000000000000000000", decimals: 18, discountBps: 2000 };
    const lanes = [
        { scheme: "exact", network: "eip155:8453", amount: price.toString(), asset: getAddress(USDC_BASE), payTo: getAddress(BASE_PAYEE), maxTimeoutSeconds: 600, extra: { name: "USD Coin", version: "2" } },
        { scheme: "exact", network: "eip155:99901", amount: price.toString(), asset: getAddress(ASSET), payTo: getAddress(TREASURY), maxTimeoutSeconds: 300, extra: { assetTransferMethod: "permit2", name: "USDC", version: "1" } },
        { scheme: "exact", network: "eip155:99901", amount: "5000000000000000000000000", asset: getAddress(SAPR), payTo: getAddress(TREASURY), maxTimeoutSeconds: 300, extra: { assetTransferMethod: "permit2", quote } },
        { scheme: "exact", network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", amount: price.toString(), asset: "EPjFWdd5AufqSSqeM2qJxwqv9ZTLVpbjq9uNnTXu9WBQ", payTo: "F9s4v4sCurY7QbMNkqC26TmSQ1D6cCVbwsmkJoB68kgM", maxTimeoutSeconds: 600, extra: { feePayer: "F9s4v4sCurY7QbMNkqC26TmSQ1D6cCVbwsmkJoB68kgM" } },
    ];
    return { x402Version: 2, resource: { url: "https://api.test/scan", description: "One-off Sapper scan", mimeType: "application/json" }, accepts: options.lanes ? options.lanes(lanes) : lanes };
  };
  const unpaid = () => ({ x402Version: 1, error: "Payment required for a one-off scan.", accepts: elysium ? [] : [homeLane] });
  const refuse = (error?: string) => (elysium ? json({ ...unpaid(), ...(error ? { error } : {}) }, 402, { "PAYMENT-REQUIRED": encode({ ...v2(), ...(error ? { error } : {}) }) }) : json({ ...unpaid(), ...(error ? { error } : {}) }, 402));

  async function paid(headers: Record<string, string>): Promise<{ from: string; tx: Hex } | Response> {
    const v1 = headers["x-payment"];
    const signed = headers["payment-signature"];
    if (!v1 && !signed) return refuse();
    if (v1) {
      if (elysium) return refuse("The X-PAYMENT header is not a valid x402 exact payment.");
      const p = decode(v1);
      const a = p.payload.authorization;
      if (a.to.toLowerCase() !== TREASURY.toLowerCase() || BigInt(a.value) < price) return refuse("The payment is addressed to the wrong account.");
      const ok = await verifyTypedData({ address: a.from, signature: p.payload.signature, domain: { name: "Global Dollar", version: "1", chainId, verifyingContract: ASSET }, types: eip3009Types, primaryType: "TransferWithAuthorization", message: { from: a.from, to: a.to, value: BigInt(a.value), validAfter: BigInt(a.validAfter), validBefore: BigInt(a.validBefore), nonce: a.nonce } });
      return ok ? { from: a.from, tx: `0x${"ab".repeat(32)}` } : refuse("The payment signature does not match the payer.");
    }
    const p = decode(signed!);
    const lane = p.accepted;
    if (lane.network === "eip155:8453") {
      const a = p.payload.authorization;
      const ok = await verifyTypedData({ address: a.from, signature: p.payload.signature, domain: { name: "USD Coin", version: "2", chainId: 8453, verifyingContract: getAddress(USDC_BASE) }, types: eip3009Types, primaryType: "TransferWithAuthorization", message: { from: a.from, to: a.to, value: BigInt(a.value), validAfter: BigInt(a.validAfter), validBefore: BigInt(a.validBefore), nonce: a.nonce } });
      return ok && a.to.toLowerCase() === BASE_PAYEE.toLowerCase() ? { from: a.from, tx: `0x${"ba".repeat(32)}` } : refuse("The payment signature does not match the payer.");
    }
    const a = p.payload.permit2Authorization;
    const ok = await verifyTypedData({
      address: a.from,
      signature: p.payload.signature,
      domain: { name: "Permit2", chainId: 99901, verifyingContract: PERMIT2 },
      types: permit2Types,
      primaryType: "PermitWitnessTransferFrom",
      message: { permitted: { token: a.permitted.token, amount: BigInt(a.permitted.amount) }, spender: X402_PERMIT2_PROXY, nonce: BigInt(a.nonce), deadline: BigInt(a.deadline), witness: { to: a.witness.to, validAfter: BigInt(a.witness.validAfter) } },
    });
    if (!ok || a.spender !== X402_PERMIT2_PROXY || a.witness.to.toLowerCase() !== TREASURY.toLowerCase()) return refuse("The Permit2 signature does not match the payer.");
    if (lane.extra?.quote && expire) {
      expire = false;
      return refuse("This $SAPR quote has expired. Nothing was charged. Pay again from this offer.");
    }
    if (!approved.has(a.from.toLowerCase())) {
      const approve = { to: getAddress(a.permitted.token), data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [PERMIT2, BigInt(a.permitted.amount)] }), spender: PERMIT2, ...options.approval };
      return json({ error: "Approve Permit2 to move your USDC, then pay again.", code: "permit2_allowance_required", approve }, 412);
    }
    return { from: a.from, tx: `0x${"cd".repeat(32)}` };
  }

  async function handle(method: string, path: string, query: URLSearchParams, headers: Record<string, string>, body: any): Promise<Response> {
    const answer = Object.entries(options.answers ?? {}).find(([pattern]) => new RegExp(`^${pattern}$`).test(path));
    if (answer) return answer[1]();
    if (method === "GET" && path === "/chains") return json({ settlement: chainId, chains: CHAINS.map(([id, name]) => ({ id, name, settlement: id === chainId })) });
    let m = path.match(/^\/contracts\/(\d+)\/(0x[0-9a-fA-F]{40})$/);
    if (method === "GET" && m) {
      const address = m[2]!.toLowerCase();
      const asset = elysium ? "USDC" : "USDG";
      const base = { address, chainId: Number(m[1]), chain: Number(m[1]) === 99901 ? "Elysium" : "Robinhood Chain" };
      if (!options.watched?.includes(address)) return json({ ...base, state: "not-watched", watched: false, watchedSince: null, pot: null, findings: { confirmed: 0, settled: 0 }, lastScanAt: null, scanning: false });
      return json({ ...base, state: "watched", watched: true, watchedSince: 117_900_000, pot: { available: `15,000 ${asset}`, locked: `10,000 ${asset}`, paid: `0 ${asset}`, table: { Critical: `10,000 ${asset}`, High: `2,500 ${asset}`, Medium: `500 ${asset}`, Low: `0 ${asset}` } }, findings: { confirmed: 1, settled: 0 }, lastScanAt: "2026-11-27T10:00:00.000Z", scanning: false });
    }
    if (method === "GET" && path === "/scan/quote") return json({ ...unpaid(), chainId, ...(elysium ? { paymentRequired: v2() } : {}) });
    if (method === "GET" && path === "/scan/challenge") {
      const target = (query.get("target") ?? "").toLowerCase();
      if (Number(query.get("chain")) !== chainId) return json({ error: `One-off scans cover contracts on chain ${chainId}.` }, 400);
      const challenge = `0x${crypto.getRandomValues(new Uint8Array(32)).reduce((s, b) => s + b.toString(16).padStart(2, "0"), "")}`;
      challenges.set(challenge, { target, used: false });
      return json({ challenge, target, chainId, expiresAt: new Date(Date.now() + 600_000).toISOString(), message: options.challengeMessage ?? message(target, chainId, challenge) });
    }
    if (method === "POST" && path === "/scan") {
      const issued = challenges.get(body.challenge);
      if (!issued || issued.target !== body.target) return json({ error: "This challenge was not issued for this contract. Get one from /scan/challenge." }, 400);
      if (issued.used) return json({ error: "This challenge was already used. Get a new one from /scan/challenge." }, 409);
      if (!(await verifyMessage({ address: body.controller, message: message(body.target, chainId, body.challenge), signature: body.controlSignature }))) return json({ error: "The control signature does not match the controller." }, 400);
      if (options.controllers?.[body.target.toLowerCase()]?.toLowerCase() !== body.controller.toLowerCase()) return json({ error: "The controller is not the owner, admin or default admin of the target." }, 403);
      let tx: Hex | null = null;
      if (headers["sapper-payment"] === "scan-time") {
        const left = scanTime[body.controller.toLowerCase()] ?? 0;
        if (left < 1) return json({ error: `${getAddress(body.controller)} has ${left} scans of scan time; a one-off scan takes 1.`, scans: left }, 402);
        scanTime[body.controller.toLowerCase()] = left - 1;
      } else {
        const payment = await paid(headers);
        if (payment instanceof Response) return payment;
        tx = payment.tx;
      }
      issued.used = true;
      const id = crypto.randomUUID();
      orders.set(id, { id, target: body.target, status: "queued", severity: null, sealedTo: body.disclosureKey, disclosure: null, paymentTx: tx });
      return json({ order: id, status: "queued", forkBlock: 120, poll: `/scan/${id}` }, 202);
    }
    m = path.match(/^\/scan\/([0-9a-f-]{36})$/);
    if (method === "GET" && m && options.lookupFails) return new Response("upstream timed out", { status: 503 });
    if (method === "GET" && m) {
      const o = orders.get(m[1]!);
      if (!o) return json({ error: "Scan order not found." }, 404);
      return json({
        order: o.id, status: o.status, target: o.target, paymentTx: o.paymentTx, scan: { status: o.status === "queued" ? "queued" : "finding", forkBlock: 120, finishedAt: null },
        finding: o.severity ? { id: "0xf1", severity: o.severity, status: "confirmed" } : null,
        sealedTo: o.sealedTo, disclosure: o.disclosure,
      });
    }
    return json({ error: "Not found" }, 404);
  }

  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    calls.push({ method: init?.method ?? "GET", path: url.pathname, headers, body });
    return handle(init?.method ?? "GET", url.pathname, url.searchParams, headers, body);
  }) as typeof globalThis.fetch;

  /** Moves an order to a confirmed finding (or an advisory) and seals a report to the buyer's key, as the Payer does. */
  async function confirm(id: string, severity = "Critical", status = "finding") {
    const o = orders.get(id)!;
    await sodium.ready;
    const report = { order: id, findingId: "0xf1", title: "Withdraw lost its owner check", summary: "Any account can drain the vault.", severity, target: o.target, chainId, reproduction: "forge test", patch: null, measurement: {}, bundle: {}, resultHash: "0x01" };
    Object.assign(o, { status, severity, disclosure: sodium.to_base64(sodium.crypto_box_seal(sodium.from_string(JSON.stringify(report)), sodium.from_base64(o.sealedTo))) });
  }

  return { fetch, calls, orders, approved, scanTime, confirm, setStatus: (id: string, status: string) => void (orders.get(id)!.status = status) };
}
