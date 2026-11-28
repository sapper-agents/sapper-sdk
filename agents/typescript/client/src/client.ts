import sodium from "libsodium-wrappers";
import { createPublicClient, createWalletClient, defineChain, getAddress, http, isAddress, keccak256, recoverTypedDataAddress, toBytes, type Address, type Hex, type LocalAccount, type TypedDataDefinition } from "viem";
import { chainIdOf, checkApproval, costOf, kindOf, laneText, paymentHeaders, pickLane, readOffer, signPayment, type Lane, type LaneKind, type Offer, type Payment, type TypedDataSigner } from "./pay.js";

export { LANE_KINDS, type Lane, type LaneKind, type Offer } from "./pay.js";

export const DEFAULT_API_URL = "https://api.sapperagents.com";
/** $25 in micro-dollars, the one-off scan price. A lane that costs more is refused before anything is signed. */
export const DEFAULT_MAX_PRICE = 25_000_000n;
// Must match the message the Sapper console and @sapper-agents/mcp sign: a different message derives a different key.
export const DISCLOSURE_MESSAGE = "Sapper disclosure key\n\nSigning this message creates the key that opens your private Sapper findings. It does not authorize any transaction.";
// Public endpoints for the one approval a Permit2 lane may need first. Other chains need `rpcUrls`.
const PUBLIC_RPC: Record<number, string> = { 99901: "https://rpc.elysium.kinetiq.xyz" };
const KNOWN: Record<number, string> = { 8453: "Base", 99901: "Elysium", 4663: "Robinhood Chain" };

/** One transaction a payment needs first: the Permit2 approval of a lane's token. */
export type Approval = { chainId: number; to: Address; data: Hex };

/** The wallet that pays for a scan, proves control of the target and opens the report. */
export type SapperSigner = {
  address: Address;
  signMessage(message: string): Promise<Hex>;
  signTypedData: LocalAccount["signTypedData"];
  /** Sends one transaction and resolves once it is mined. Only used for a Permit2 approval, and only with `approve: true`. */
  sendTransaction?(tx: Approval): Promise<Hex>;
};

/**
 * Wraps a viem account, for example `privateKeyToAccount(key)`. With an RPC endpoint for the payment's chain (Elysium's
 * public one is built in) it can also send the Permit2 approval a payment on Elysium needs once.
 */
export function signerFromAccount(account: LocalAccount | Pick<LocalAccount, "address" | "signMessage" | "signTypedData">, options: { rpcUrls?: Record<number, string> } = {}): SapperSigner {
  const rpcs = { ...PUBLIC_RPC, ...options.rpcUrls };
  return {
    address: getAddress(account.address),
    signMessage: (message) => account.signMessage({ message }),
    signTypedData: (typedData) => account.signTypedData(typedData),
    async sendTransaction(tx) {
      const rpc = rpcs[tx.chainId];
      if (!rpc) throw new SapperError("approval_needed", `Give signerFromAccount an RPC endpoint for chain ${tx.chainId} (rpcUrls) to send the Permit2 approval. Nothing was charged.`);
      if (!("signTransaction" in account)) throw new SapperError("unsupported_wallet", "This account cannot send transactions. Send the Permit2 approval from the wallet itself.");
      const chain = defineChain({ id: tx.chainId, name: KNOWN[tx.chainId] ?? `Chain ${tx.chainId}`, nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } });
      const pub = createPublicClient({ chain, transport: http(rpc) });
      const served = await pub.getChainId();
      if (served !== tx.chainId) throw new SapperError("approval_needed", `The RPC endpoint for chain ${tx.chainId} serves chain ${served}, so the Permit2 approval was not sent. Nothing was charged.`);
      const hash = await createWalletClient({ account, chain, transport: http(rpc) }).sendTransaction({ to: tx.to, data: tx.data });
      const receipt = await pub.waitForTransactionReceipt({ hash });
      if (receipt.status !== "success") throw new SapperError("payment_refused", `The Permit2 approval ${hash} reverted. Nothing was charged.`);
      return hash;
    },
  };
}

export type Severity = "Critical" | "High" | "Medium" | "Low";

type Operand = { call: { target: string; fn: string; args?: string[] } } | { const: string };
/** A property that must hold, checked on the fork before and after every attempt. */
export type Rule = { id: string; description: string; lhs: Operand; op: "==" | "!=" | ">=" | "<=" | ">" | "<"; rhs: Operand; severity?: Severity };

export type ContractStatus = {
  address: Address;
  chainId: number;
  chain: string;
  state: "watched" | "paused" | "not-watched";
  watched: boolean;
  watchedSince: number | null;
  pot: { available: string; locked: string; paid: string; table: Record<Severity, string> } | null;
  findings: { confirmed: number; settled: number };
  lastScanAt: string | null;
  scanning: boolean;
};

/** The chain Sapper settles on, where one-off scans run, and the chains it watches. */
export type Home = { chainId: number; chain: string; chains: { id: number; name: string }[] };

/** One way to pay that a local EVM wallet can sign, as Sapper offers it now. */
export type PaymentLane = { kind: LaneKind; network: string; chainId: number; label: string; /** In micro-dollars. */ cost: bigint; lane: Lane };

export type ScanQuote = {
  /** One-off scans cover contracts on this chain. */
  chainId: number;
  chain: string;
  /** The first lane's price in micro-dollars, and its label, for example "25 USDC on Elysium". */
  price: bigint;
  priceLabel: string;
  lanes: PaymentLane[];
  offer: Offer;
};

export type ScanOrder = { order: string; status: string; target: Address; chainId: number; paid: string; paymentTx: Hex | null; forkBlock: number | null };

export type ScanStatus = "paid" | "queued" | "running" | "replaying" | "finding" | "advisory" | "clear" | "ended";

export type ScanResult = {
  order: string;
  status: ScanStatus;
  stage: string;
  done: boolean;
  /** True once a finding is confirmed by an independent replay or reported as an advisory, false when the scan ended without one, null while it runs. */
  found: boolean | null;
  /** The finding depends on HyperCore, which a fork cannot reproduce, so no replay confirmed it. */
  advisory: boolean;
  severity: Severity | null;
  reportReady: boolean;
  target: Address;
  paymentTx: Hex | null;
  forkBlock: number | null;
  finishedAt: string | null;
  sealedTo: string | null;
};

/** The opened report. Only the wallet that bought the scan can produce this. */
export type ScanReport = {
  order: string;
  findingId: Hex;
  title: string;
  summary: string;
  severity: Severity;
  target: Address;
  chainId: number;
  measurement: unknown;
  bundle: unknown;
  reproduction: string;
  patch: unknown;
  resultHash: Hex;
};

export type DisclosureKey = { publicKey: string; secretKey: Uint8Array };

export type SapperErrorCode =
  | "invalid_address"
  | "invalid_rules"
  | "already_watched"
  | "price_too_high"
  | "no_lane"
  | "approval_needed"
  | "no_scan_time"
  | "unsupported_wallet"
  | "unstable_signature"
  | "not_controller"
  | "payment_refused"
  | "already_used"
  | "not_found"
  | "not_ready"
  | "wrong_key"
  | "unavailable"
  | "request_failed";

export class SapperError extends Error {
  constructor(
    readonly code: SapperErrorCode,
    message: string,
    readonly status?: number,
    /** With `approval_needed`: the transaction to send before paying again. */
    readonly approve?: Approval,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "SapperError";
  }
}

const STAGES: Record<ScanStatus, string> = {
  paid: "Payment settled, waiting for a scanner",
  queued: "Waiting for a scanner",
  running: "Scanning on a private fork",
  replaying: "Replaying a candidate finding independently",
  finding: "Finding confirmed by an independent replay. Report sealed to the buyer's key",
  advisory: "Advisory finding: it runs through HyperCore, which a fork cannot reproduce, so no replay confirmed it. Report sealed to the buyer's key",
  clear: "No finding in this scan",
  ended: "Scan ended without a finding",
};

/** Micro-dollars as "$25" or "$24.999999". */
export const dollars = (micro: bigint) => `$${(Number(micro) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 6 })}`;

/** "25" or "$2.5" in US dollars to micro-dollars, for a spending cap. */
export function dollarUnits(amount: string) {
  const m = /^\$?(\d+)(?:\.(\d{1,6}))?$/.exec(amount.trim());
  if (!m) throw new SapperError("price_too_high", `A price cap must be an amount in US dollars such as 25, got "${amount}".`);
  return BigInt(m[1]!) * 1_000_000n + BigInt((m[2] ?? "").padEnd(6, "0"));
}

// The control proof the API words for a one-off scan. Anything else a server asks the controller to sign, the disclosure
// message among them, is refused.
const challengeMessage = (target: Address, chainId: number, challenge: string) => `Sapper one-off scan\nTarget: ${target}\nChain: ${chainId}\nChallenge: ${challenge}`;

function orderId(order: string) {
  if (!/^[0-9a-f-]{36}$/i.test(order)) throw new SapperError("not_found", `"${order}" is not a scan order id.`);
  return order.toLowerCase();
}

function address(value: string): Address {
  if (!isAddress(value, { strict: false })) throw new SapperError("invalid_address", `"${value}" is not a contract address.`);
  return value.toLowerCase() as Address;
}

export type SapperClientOptions = {
  /** Default https://api.sapperagents.com */
  apiUrl?: string;
  /** Chain checked by `status` when none is given. Default: the chain Sapper settles on, read from the API. */
  chainId?: number;
  /** Highest price this client pays for one scan, in micro-dollars, whatever the lane. Default $25. */
  maxPrice?: bigint;
  /** The lane to pay on: base, elysium, sapr or home. Default: the first one in Sapper's offer the wallet can sign. */
  lane?: LaneKind;
  fetch?: typeof fetch;
};

export type ScanOptions = {
  contract: string;
  signer: SapperSigner;
  rules?: Rule[];
  watchTokens?: string[];
  disclosureKey?: string;
  /** Overrides the client's lane for this scan. */
  lane?: LaneKind;
  /** "scan-time" pays with the scan time the wallet's $SAPR has built up, instead of a transfer. */
  pay?: "x402" | "scan-time";
  /** Send the Permit2 approval a lane asks for (once, for the exact amount) through the signer, then pay. Default off. */
  approve?: boolean;
};

type Answer = { status: number; body: any; headers: Headers };

export class SapperClient {
  readonly apiUrl: string;
  readonly maxPrice: bigint;
  readonly lane?: LaneKind;
  #chainId?: number;
  #fetch: typeof fetch;
  #home?: Promise<Home>;
  #keys = new Map<string, Promise<DisclosureKey>>();

  constructor(options: SapperClientOptions = {}) {
    this.apiUrl = (options.apiUrl ?? DEFAULT_API_URL).replace(/\/+$/, "");
    this.#chainId = options.chainId;
    this.maxPrice = options.maxPrice ?? DEFAULT_MAX_PRICE;
    this.lane = options.lane;
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
  }

  async #request(path: string, init?: RequestInit): Promise<Answer> {
    let res: Response;
    let text: string;
    try {
      res = await this.#fetch(`${this.apiUrl}${path}`, { ...init, signal: AbortSignal.timeout(30_000) });
      text = await res.text();
    } catch (err) {
      const why = err instanceof Error && err.name === "TimeoutError" ? "it did not answer within 30 seconds" : err instanceof Error ? err.message : String(err);
      throw new SapperError("unavailable", `Sapper could not be reached at ${this.apiUrl}: ${why}`, undefined, undefined, { cause: err });
    }
    let body: unknown = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      throw new SapperError("request_failed", `Sapper answered ${res.status} with a body that is not JSON.`, res.status);
    }
    return { status: res.status, body, headers: res.headers };
  }

  /** The chain Sapper settles on and the chains it watches, read once from the API. */
  home(): Promise<Home> {
    this.#home ??= (async () => {
      const { status, body } = await this.#request("/chains");
      if (status !== 200 || typeof body?.settlement !== "number") throw new SapperError("unavailable", body?.error ?? `Sapper's chain list failed with HTTP ${status}.`, status);
      const chains = (body.chains ?? []) as { id: number; name: string }[];
      return { chainId: body.settlement, chain: chains.find((c) => c.id === body.settlement)?.name ?? KNOWN[body.settlement] ?? `Chain ${body.settlement}`, chains: chains.map(({ id, name }) => ({ id, name })) };
    })();
    this.#home.catch(() => (this.#home = undefined));
    return this.#home;
  }

  async #chainName() {
    const { chains } = await this.home();
    const names: Record<number, string> = { ...KNOWN, ...Object.fromEntries(chains.map((c) => [c.id, c.name])) };
    return (id: number) => names[id] ?? `chain ${id}`;
  }

  /** Public watch status of any contract. Free, and needs no wallet. */
  async status(contract: string, options: { chainId?: number } = {}): Promise<ContractStatus> {
    const target = address(contract);
    const chainId = options.chainId ?? this.#chainId ?? (await this.home()).chainId;
    const { status, body } = await this.#request(`/contracts/${chainId}/${target}`);
    if (status !== 200) throw new SapperError(status === 404 ? "not_found" : "request_failed", body?.error ?? `Status lookup failed with HTTP ${status}.`, status);
    return body as ContractStatus;
  }

  /** What a one-off scan costs now, on each lane a local EVM wallet can pay, in Sapper's order. */
  async quote(): Promise<ScanQuote> {
    const { status, body } = await this.#request("/scan/quote");
    if (status === 503) throw new SapperError("unavailable", body?.error ?? "One-off scans are not available right now.", status);
    if (status !== 200) throw new SapperError("request_failed", body?.error ?? `Quote failed with HTTP ${status}.`, status);
    const offer: Offer = body.paymentRequired ?? readOffer(null, body);
    return this.#priced(offer);
  }

  async #priced(offer: Offer): Promise<ScanQuote> {
    const [home, name] = [await this.home(), await this.#chainName()];
    const lanes = offer.accepts.filter((l) => kindOf(l)).map((lane) => ({ kind: kindOf(lane)!, network: lane.network, chainId: chainIdOf(lane), label: laneText(lane, name), cost: costOf(lane), lane }));
    if (!lanes.length) throw new SapperError("no_lane", `Sapper offers no lane a local EVM wallet can pay right now${offer.accepts.length ? " (a Solana wallet pays with a stock x402 client)" : ""}. Nothing was signed.`);
    const usual = lanes.find((l) => l.kind !== "sapr") ?? lanes[0]!;
    return { chainId: home.chainId, chain: home.chain, price: usual.cost, priceLabel: usual.label, lanes, offer };
  }

  /**
   * The X25519 key reports are sealed to, derived from the wallet's signature over DISCLOSURE_MESSAGE, as in the
   * Sapper console. The wallet signs twice: a wallet whose signatures change could never open its report again.
   */
  disclosureKey(signer: SapperSigner): Promise<DisclosureKey> {
    const id = signer.address.toLowerCase();
    let key = this.#keys.get(id);
    if (!key) {
      key = (async () => {
        const [a, b] = [await signer.signMessage(DISCLOSURE_MESSAGE), await signer.signMessage(DISCLOSURE_MESSAGE)];
        if (a.toLowerCase() !== b.toLowerCase()) throw new SapperError("unstable_signature", "This wallet signs the same message differently each time, so it cannot hold a report key. Pass disclosureKey to scan() and keep the matching secret key yourself.");
        return keypairFromSignature(a);
      })();
      key.catch(() => this.#keys.delete(id));
      this.#keys.set(id, key);
    }
    return key;
  }

  // Signs a lane's payment and checks the signature recovers to the signer: the EIP-3009 lanes take v, r, s and
  // the Permit2 lanes have only been run with key-held accounts, so a smart account is caught here, not on chain.
  async #pay(signer: SapperSigner, lane: Lane, resource: Offer["resource"], label: string): Promise<Payment> {
    let signed: { typedData: TypedDataDefinition; signature: Hex } | undefined;
    const capture = {
      address: signer.address,
      signTypedData: (async (typedData: TypedDataDefinition) => {
        const signature = await signer.signTypedData(typedData);
        signed = { typedData, signature };
        return signature;
      }) as TypedDataSigner["signTypedData"],
    };
    const payment = await signPayment(capture, lane, resource);
    const recovered = signed ? await recoverTypedDataAddress({ ...signed.typedData, signature: signed.signature } as Parameters<typeof recoverTypedDataAddress>[0]).catch(() => null) : null;
    if (recovered?.toLowerCase() !== signer.address.toLowerCase()) throw new SapperError("unsupported_wallet", `This wallet signs as a smart account. Paying ${label} needs a key-held account (EOA). Nothing was sent.`);
    return payment;
  }

  /**
   * Buys a one-off scan of a contract the signer controls (its owner, admin or default admin): paid on a lane of
   * Sapper's x402 offer, or with the wallet's scan time. Refuses before signing anything if Sapper already watches
   * the contract or the lane costs more than `maxPrice`.
   */
  async scan(options: ScanOptions): Promise<ScanOrder> {
    const target = address(options.contract);
    const { signer } = options;
    const home = await this.home();
    const name = await this.#chainName();
    const inScans = options.pay === "scan-time";
    const quote = inScans ? null : await this.quote();
    let lane = quote ? this.#pick(quote, options.lane ?? this.lane) : null;
    const current = await this.status(target, { chainId: home.chainId });
    if (current.watched) throw new SapperError("already_watched", `Sapper already watches ${target} and scans every change, so a one-off scan is not needed. Nothing was charged.`);

    const disclosureKey = options.disclosureKey ?? (await this.disclosureKey(signer)).publicKey;
    const issued = await this.#request(`/scan/challenge?target=${target}&chain=${home.chainId}`);
    if (issued.status !== 200) throw new SapperError(issued.status === 503 ? "unavailable" : "request_failed", issued.body?.error ?? `Sapper did not issue a challenge (HTTP ${issued.status}).`, issued.status);
    const challenge = String(issued.body.challenge);
    if (!/^0x[0-9a-f]{64}$/.test(challenge) || issued.body.message !== challengeMessage(target, home.chainId, challenge)) {
      throw new SapperError("request_failed", "Sapper asked for a control signature over something other than a one-off scan challenge for this contract, so nothing was signed.");
    }
    const controlSignature = await signer.signMessage(challengeMessage(target, home.chainId, challenge));
    const body = JSON.stringify({ target, rules: options.rules ?? [], watchTokens: options.watchTokens ?? [], disclosureKey, controller: signer.address, controlSignature, challenge });
    const post = (headers: Record<string, string>) => this.#request("/scan", { method: "POST", headers: { "content-type": "application/json", ...headers }, body });

    if (!lane) {
      const res = await post({ "sapper-payment": "scan-time" });
      if (res.status === 402) throw new SapperError("no_scan_time", res.body?.error ?? "Not enough scan time for a one-off scan.", 402);
      return this.#started(res, target, home.chainId, "one scan of scan time");
    }

    let offer = quote!.offer;
    let payment = await this.#pay(signer, lane.lane, offer.resource, lane.label);
    let approved = false;
    let refreshed = false;
    for (;;) {
      const res = await post(paymentHeaders(payment));
      if (res.status === 412 && res.body?.approve) {
        try {
          checkApproval(lane.lane, { ...res.body.approve, chainId: lane.chainId });
        } catch (err) {
          throw new SapperError("payment_refused", (err as Error).message, 412);
        }
        const approve: Approval = { chainId: lane.chainId, to: getAddress(res.body.approve.to), data: res.body.approve.data };
        if (!options.approve || !signer.sendTransaction || approved) {
          const how = signer.sendTransaction && !approved ? " Or scan again with approve: true to send it from this wallet." : "";
          const said = String(res.body.error ?? "This lane needs a Permit2 approval first.");
          throw new SapperError("approval_needed", `${said}${said.includes("Nothing was charged") ? "" : " Nothing was charged."} Send one transaction on ${name(approve.chainId)} from ${signer.address} to ${approve.to} with data ${approve.data}, which lets Permit2 move the exact payment, then scan again.${how}`, 412, approve);
        }
        await signer.sendTransaction(approve);
        approved = true;
        continue;
      }
      // A $SAPR quote can expire between the offer and the payment: the door answers with a fresh offer.
      const fresh = res.headers.get("payment-required");
      if (res.status === 402 && fresh && !refreshed) {
        refreshed = true;
        const repriced = await this.#priced(readOffer(fresh, res.body));
        offer = repriced.offer;
        lane = this.#pick(repriced, lane.kind);
        payment = await this.#pay(signer, lane.lane, offer.resource, lane.label);
        continue;
      }
      return this.#started(res, target, home.chainId, lane.label);
    }
  }

  #pick(quote: ScanQuote, wanted?: LaneKind): PaymentLane {
    let lane: Lane;
    try {
      lane = pickLane(quote.offer, wanted);
    } catch (err) {
      throw new SapperError("no_lane", `${(err as Error).message} Nothing was signed.`);
    }
    const picked = quote.lanes.find((l) => l.lane === lane)!;
    if (picked.cost > this.maxPrice) throw new SapperError("price_too_high", `A scan costs ${dollars(picked.cost)} (${picked.label}), above this client's limit of ${dollars(this.maxPrice)}. Nothing was signed.`);
    return picked;
  }

  async #started(res: Answer, target: Address, chainId: number, paid: string): Promise<ScanOrder> {
    if (res.status === 202) {
      // The payment is in: a failed lookup of its transaction only leaves it out.
      const paymentTx = await this.scanResult(res.body.order).then((r) => r.paymentTx, () => null);
      return { order: res.body.order, status: res.body.status, target, chainId, paid, paymentTx, forkBlock: res.body.forkBlock ?? null };
    }
    const reason = res.body?.error ?? `HTTP ${res.status}`;
    if (res.status === 403 || (res.status === 400 && /control|controller/i.test(reason))) throw new SapperError("not_controller", `${reason} Only the contract's owner, admin or default admin can buy a scan of it. Nothing was charged.`, res.status);
    if (res.status === 402) throw new SapperError("payment_refused", `Sapper refused the payment: ${reason}`, res.status);
    if (res.status === 409) throw new SapperError(reason.includes("registered") ? "already_watched" : "already_used", reason, res.status);
    if (res.status === 502 || res.status === 503) throw new SapperError("unavailable", reason, res.status);
    throw new SapperError("request_failed", `The scan could not start: ${reason}`, res.status);
  }

  /** Progress of a one-off scan; once done, whether a finding was confirmed and its severity. No finding detail. */
  async scanResult(order: string): Promise<ScanResult> {
    const { status, body } = await this.#request(`/scan/${orderId(order)}`);
    if (status === 404) throw new SapperError("not_found", `No scan order ${order}.`, status);
    if (status !== 200) throw new SapperError("request_failed", body?.error ?? `Scan lookup failed with HTTP ${status}.`, status);
    const raw = (body.status === "queued" && body.scan?.status === "running" ? "running" : body.status) as ScanStatus;
    const found = raw === "finding" || raw === "advisory";
    const done = found || raw === "clear" || raw === "ended";
    return {
      order: body.order,
      status: raw,
      stage: STAGES[raw] ?? raw,
      done,
      found: found ? true : done ? false : null,
      advisory: raw === "advisory",
      severity: found ? (body.finding?.severity ?? null) : null,
      reportReady: Boolean(body.disclosure),
      target: body.target,
      paymentTx: body.paymentTx ?? null,
      forkBlock: body.scan?.forkBlock ?? null,
      finishedAt: body.scan?.finishedAt ?? null,
      sealedTo: body.sealedTo ?? null,
    };
  }

  /** Polls until the scan is done. Scans usually finish within minutes; the default limit is 20 minutes. */
  async waitForResult(order: string, options: { timeoutMs?: number; intervalMs?: number; onUpdate?: (r: ScanResult) => void } = {}): Promise<ScanResult> {
    const deadline = Date.now() + (options.timeoutMs ?? 20 * 60_000);
    let last = "";
    for (;;) {
      const r = await this.scanResult(order);
      if (r.status !== last) options.onUpdate?.(r);
      last = r.status;
      if (r.done && (r.reportReady || !r.found)) return r;
      if (Date.now() > deadline) return r;
      await new Promise((resolve) => setTimeout(resolve, options.intervalMs ?? 5000));
    }
  }

  /** Opens the sealed report on this machine. Only the wallet (or key) the scan was bought with can open it. */
  async openReport(order: string, key: SapperSigner | DisclosureKey): Promise<ScanReport> {
    const { status, body } = await this.#request(`/scan/${orderId(order)}`);
    if (status === 404) throw new SapperError("not_found", `No scan order ${order}.`, status);
    if (status !== 200) throw new SapperError("request_failed", body?.error ?? `Report lookup failed with HTTP ${status}.`, status);
    if (!body.disclosure) throw new SapperError("not_ready", ["finding", "advisory", "replaying"].includes(body.status) ? "The report is still being sealed. Try again shortly." : `This scan has no report (${STAGES[body.status as ScanStatus] ?? body.status}).`);
    const own = "secretKey" in key ? key : await this.disclosureKey(key);
    if (body.sealedTo && body.sealedTo !== own.publicKey) throw new SapperError("wrong_key", `This report is sealed to ${body.sealedTo}, and this key is ${own.publicKey}. Use the wallet the scan was bought with.`);
    return JSON.parse(await openSealed(body.disclosure, own)) as ScanReport;
  }
}

export async function keypairFromSignature(signature: Hex): Promise<DisclosureKey> {
  await sodium.ready;
  const kp = sodium.crypto_box_seed_keypair(toBytes(keccak256(signature)));
  return { publicKey: sodium.to_base64(kp.publicKey), secretKey: kp.privateKey };
}

export async function openSealed(ciphertext: string, key: DisclosureKey) {
  await sodium.ready;
  try {
    return sodium.to_string(sodium.crypto_box_seal_open(sodium.from_base64(ciphertext), sodium.from_base64(key.publicKey), key.secretKey));
  } catch {
    throw new SapperError("wrong_key", "This key does not open the report.");
  }
}
