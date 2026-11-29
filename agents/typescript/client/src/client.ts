import sodium from "libsodium-wrappers";
import { createPublicClient, createWalletClient, defineChain, getAddress, http, keccak256, recoverTypedDataAddress, toBytes, type Address, type Hex, type LocalAccount, type TypedDataDefinition } from "viem";
import { origin, quiet, SapperError, type Approval } from "./errors.js";
import { chainIdOf, checkApproval, costOf, kindOf, LANE_KINDS, laneText, paymentHeaders, readOffer, signPayment, type Lane, type LaneKind, type Offer, type Payment, type TypedDataSigner } from "./pay.js";
import { cleanRules, type Rule, type Severity } from "./rules.js";

export { LANE_KINDS, type Lane, type LaneKind, type Offer } from "./pay.js";
export { quiet, SapperError, type Approval, type SapperErrorCode } from "./errors.js";
export type { Rule, Severity } from "./rules.js";

export const DEFAULT_API_URL = "https://api.sapperagents.com";
/** $25 in micro-dollars, the one-off scan price. A lane that costs more is refused before anything is signed. */
export const DEFAULT_MAX_PRICE = 25_000_000n;
/** The highest spending cap `dollarUnits` takes, in US dollars, as in the GitHub Action. */
export const MAX_PRICE_DOLLARS = 1_000;
// Must match the message the Sapper console and @sapper-agents/mcp sign: a different message derives a different key.
export const DISCLOSURE_MESSAGE = "Sapper disclosure key\n\nSigning this message creates the key that opens your private Sapper findings. It does not authorize any transaction.";
// Public endpoints for the one approval a Permit2 lane may need first. Other chains need `rpcUrls`.
const PUBLIC_RPC: Record<number, string> = { 99901: "https://rpc.elysium.kinetiq.xyz" };
const KNOWN: Record<number, string> = { 8453: "Base", 99901: "Elysium", 4663: "Robinhood Chain" };
// The chain each lane pays on. The home lane pays on the chain Sapper settles on.
const LANE_CHAINS: Record<Exclude<LaneKind, "home">, number> = { base: 8453, elysium: 99901, sapr: 99901 };
// The chain Sapper's own API settles on, for a quote while its chain list does not answer.
const SETTLES_ON: Record<string, number> = { [DEFAULT_API_URL]: 99901 };
// secp256k1's group order: a private key is a number from 1 to this, exclusive.
const CURVE_ORDER = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const ONE_CENT = 10_000n;

const chainName = (id: number) => KNOWN[id] ?? `chain ${id}`;
const shown = (v: unknown) => (typeof v === "string" ? `"${v}"` : typeof v === "bigint" ? `${v}n` : String(v));
const and = (items: string[]) => (items.length > 1 ? `${items.slice(0, -1).join(", ")} and ${items.at(-1)}` : (items[0] ?? ""));

/**
 * A private key as viem takes it: 64 hex characters, with or without 0x, spaces around it ignored. `name` says where
 * it came from in the error, which never quotes the key, in hex or as a number.
 */
export function privateKey(raw: unknown, name = "The key"): Hex {
  const m = /^(?:0x)?([0-9a-f]{64})$/i.exec(typeof raw === "string" ? raw.trim() : "");
  if (!m) throw new SapperError("invalid_key", `${name} is not a private key: it needs 64 hex characters, with or without 0x.`);
  const n = BigInt(`0x${m[1]}`);
  if (n === 0n || n >= CURVE_ORDER) throw new SapperError("invalid_key", `${name} is not a private key an Ethereum account can have.`);
  return `0x${m[1]!.toLowerCase()}`;
}

// A failed RPC call on the approval path. The endpoint's URL often carries a provider key, so the message names the
// chain and never the endpoint, and the error keeps no cause.
function rpcFailed(err: unknown, what: string, after = "") {
  let reached = true;
  for (let e = err as { name?: string; cause?: unknown } | undefined; e; e = e.cause as typeof e) if (e.name === "HttpRequestError" || e.name === "TimeoutError") reached = false;
  return new SapperError(reached ? "request_failed" : "unavailable", `${what}: ${quiet(err).replace(/\.$/, "")}. Nothing was charged.${after}`);
}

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
 * public one is built in) it can also send the Permit2 approval a payment on Elysium needs.
 */
export function signerFromAccount(account: LocalAccount | Pick<LocalAccount, "address" | "signMessage" | "signTypedData">, options: { rpcUrls?: Record<number, string> } = {}): SapperSigner {
  const rpcs = { ...PUBLIC_RPC, ...options.rpcUrls };
  return {
    address: getAddress(account.address),
    signMessage: (message) => account.signMessage({ message }),
    signTypedData: (typedData) => account.signTypedData(typedData),
    async sendTransaction(tx) {
      const rpc = rpcs[tx.chainId];
      const where = chainName(tx.chainId);
      if (!rpc) throw new SapperError("approval_needed", `Give signerFromAccount an RPC endpoint for ${where} (rpcUrls[${tx.chainId}]) to send the Permit2 approval. Nothing was charged.`);
      if (!("signTransaction" in account)) throw new SapperError("unsupported_wallet", "This account cannot send transactions. Send the Permit2 approval from the wallet itself.");
      const chain = defineChain({ id: tx.chainId, name: where, nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } });
      const transport = http(rpc, { timeout: 30_000 });
      const pub = createPublicClient({ chain, transport });
      const served = await pub.getChainId().catch((err) => Promise.reject(rpcFailed(err, `The RPC endpoint for ${where} did not answer, so the Permit2 approval was not sent`)));
      if (served !== tx.chainId) throw new SapperError("approval_needed", `The RPC endpoint for ${where} serves ${chainName(served)}, so the Permit2 approval was not sent. Nothing was charged.`);
      // Gas estimation, the nonce and fees are read inside sendTransaction.
      const hash = await createWalletClient({ account, chain, transport })
        .sendTransaction({ to: tx.to, data: tx.data })
        .catch((err) => Promise.reject(rpcFailed(err, `The Permit2 approval was not sent on ${where}`)));
      const receipt = await pub
        .waitForTransactionReceipt({ hash, timeout: 120_000 })
        .catch((err) => Promise.reject(rpcFailed(err, `The Permit2 approval ${hash} was sent on ${where}, and its receipt could not be read`, " Scan again once it confirms.")));
      if (receipt.status !== "success") throw new SapperError("payment_refused", `The Permit2 approval ${hash} reverted on ${where}. Nothing was charged.`);
      return hash;
    },
  };
}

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
  /** True once a staked Checker's replay confirms a finding or Sapper reports an advisory, false when the scan ended without one, null while it runs. */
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

const STAGES: Record<ScanStatus, string> = {
  paid: "Payment settled, waiting for a scanner",
  queued: "Waiting for a scanner",
  running: "Scanning on a private fork",
  replaying: "A staked Checker is replaying a candidate finding",
  finding: "Finding confirmed by a staked Checker's replay. Report sealed to the buyer's key",
  advisory: "Advisory finding: it runs through HyperCore, which a fork cannot reproduce, so no replay confirmed it. Report sealed to the buyer's key",
  clear: "No finding in this scan",
  ended: "Scan ended without a finding",
};

/** Micro-dollars as "$25" or "$24.999999". */
export const dollars = (micro: bigint) => `$${(Number(micro) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 6 })}`;

/** "25" or "$2.5" in US dollars to micro-dollars, for a spending cap: from one cent to MAX_PRICE_DOLLARS. */
export function dollarUnits(amount: string) {
  const m = /^\$?(\d+)(?:\.(\d{1,6}))?$/.exec(String(amount).trim());
  const micro = m ? BigInt(m[1]!) * 1_000_000n + BigInt((m[2] ?? "").padEnd(6, "0")) : 0n;
  if (micro < ONE_CENT || micro > BigInt(MAX_PRICE_DOLLARS) * 1_000_000n) {
    throw new SapperError("invalid_max_price", `A price cap is an amount in US dollars from 0.01 to ${MAX_PRICE_DOLLARS.toLocaleString("en-US")}, such as 25, not ${shown(amount)}.`);
  }
  return micro;
}

const span = (ms: number) => (ms >= 60_000 && ms % 60_000 === 0 ? `${ms / 60_000} minute${ms === 60_000 ? "" : "s"}` : `${ms / 1000} second${ms === 1000 ? "" : "s"}`);

// The control proof the API words for a one-off scan. Anything else a server asks the controller to sign, the disclosure
// message among them, is refused.
const challengeMessage = (target: Address, chainId: number, challenge: string) => `Sapper one-off scan\nTarget: ${target}\nChain: ${chainId}\nChallenge: ${challenge}`;

function orderId(order: string) {
  if (!/^[0-9a-f-]{36}$/i.test(order)) throw new SapperError("not_found", `"${order}" is not a scan order id.`);
  return order.toLowerCase();
}

// Checksummed. All-lowercase and all-uppercase are taken as written; mixed case must pass EIP-55.
function address(value: unknown): Address {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(value)) throw new SapperError("invalid_address", `${shown(value)} is not a contract address.`);
  const checksummed = getAddress(value.toLowerCase());
  const digits = value.slice(2);
  if (digits !== digits.toLowerCase() && digits !== digits.toUpperCase() && value !== checksummed) {
    throw new SapperError("invalid_address", `${value} fails its EIP-55 checksum: the case of its letters does not match, so a character may be mistyped. Check it, or write it in lowercase.`);
  }
  return checksummed;
}

const checksummed = (v: unknown) => (typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v) ? getAddress(v.toLowerCase()) : (v as Address));

function laneOption(value: unknown): LaneKind | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "string" && (LANE_KINDS as string[]).includes(value)) return value as LaneKind;
  throw new SapperError("no_lane", `Unknown lane ${shown(value)}. Use one of ${LANE_KINDS.join(", ")}, or leave it out for the first lane Sapper offers.`);
}

function chainIdOption(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return value;
  throw new SapperError("invalid_option", `chainId is a whole number above 0, such as 99901 for Elysium, not ${shown(value)}.`);
}

function apiUrlOption(value: unknown): string {
  const url = typeof value === "string" && URL.canParse(value) ? new URL(value) : null;
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) throw new SapperError("invalid_option", "apiUrl is an http or https URL, such as https://api.sapperagents.com.");
  return (value as string).replace(/\/+$/, "");
}

function maxPriceOption(value: unknown): bigint {
  if (typeof value !== "bigint") throw new SapperError("invalid_max_price", `maxPrice is a bigint of millionths of a dollar, for example 25_000_000n for $25, not ${shown(value)}.`);
  if (value <= 0n) throw new SapperError("invalid_max_price", "maxPrice is above 0, in millionths of a dollar: 25_000_000n is $25.");
  if (value < ONE_CENT) throw new SapperError("invalid_max_price", `maxPrice is ${value}n, which is ${dollars(value)}: it counts millionths of a dollar, so $25 is 25_000_000n.`);
  return value;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

const CLIENT_OPTIONS = ["apiUrl", "chainId", "maxPrice", "lane", "fetch"];

function clientOptions(options: unknown): SapperClientOptions {
  if (!isObject(options)) throw new SapperError("invalid_option", `SapperClient takes an object of options, such as { maxPrice: 25_000_000n }, not ${shown(options)}.`);
  const unknown = Object.keys(options).filter((k) => !CLIENT_OPTIONS.includes(k));
  if (unknown.length) throw new SapperError("invalid_option", `SapperClient does not take ${and(unknown)}. Its options are ${and(CLIENT_OPTIONS)}.`);
  if (options.fetch !== undefined && typeof options.fetch !== "function") throw new SapperError("invalid_option", `fetch is a function that works like globalThis.fetch, not ${shown(options.fetch)}.`);
  return options as SapperClientOptions;
}

// Checked before any request: without these the first signature would fail halfway through a scan.
function signerOption(value: unknown, what: string): SapperSigner {
  const s = value as Partial<SapperSigner> | undefined;
  if (!isObject(s) || typeof s.address !== "string" || typeof s.signMessage !== "function" || typeof s.signTypedData !== "function") {
    throw new SapperError("no_signer", `${what} needs a signer: the wallet that controls the contract, for example signerFromAccount(privateKeyToAccount(key)). Nothing was sent.`);
  }
  return s as SapperSigner;
}

export type SapperClientOptions = {
  /** Default https://api.sapperagents.com */
  apiUrl?: string;
  /** Chain checked by `status` when none is given. Default: the chain Sapper settles on, read from the API. */
  chainId?: number;
  /** Highest price this client pays for one scan, in millionths of a dollar (25_000_000n is $25), whatever the lane. Default $25; at least one cent. */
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
  /** The contract's chain. One-off scans cover the chain Sapper settles on, and any other is refused. */
  chainId?: number;
  /** Overrides the client's lane for this scan. */
  lane?: LaneKind;
  /** "scan-time" pays with the scan time the wallet's $SAPR has built up, instead of a transfer. */
  pay?: "x402" | "scan-time";
  /** Send the Permit2 approval a lane asks for, for the payment's exact amount, through the signer, then pay. Default off. */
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

  /** Throws SapperError for an option it does not take, before any request. */
  constructor(given: SapperClientOptions = {}) {
    const options = clientOptions(given);
    this.apiUrl = apiUrlOption(options.apiUrl ?? DEFAULT_API_URL);
    this.#chainId = chainIdOption(options.chainId);
    this.maxPrice = maxPriceOption(options.maxPrice ?? DEFAULT_MAX_PRICE);
    this.lane = laneOption(options.lane);
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
  }

  async #request(path: string, init?: RequestInit): Promise<Answer> {
    let res: Response;
    let text: string;
    try {
      res = await this.#fetch(`${this.apiUrl}${path}`, { ...init, signal: AbortSignal.timeout(30_000) });
      text = await res.text();
    } catch (err) {
      const why = err instanceof Error && err.name === "TimeoutError" ? "it did not answer within 30 seconds" : quiet(err);
      throw new SapperError("unavailable", `Could not reach Sapper at ${origin(this.apiUrl)}: ${why}`, undefined, undefined, { cause: err });
    }
    let body: unknown = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      if (res.status === 404) throw this.#notOpen();
      throw new SapperError("request_failed", `The answer from Sapper (HTTP ${res.status}) is not JSON.`, res.status);
    }
    // A route the API does not have answers with its router's plain 404, not with a JSON error.
    if (res.status === 404 && !isObject(body)) throw this.#notOpen();
    if (body !== null && !isObject(body)) throw new SapperError("request_failed", `The answer from Sapper (HTTP ${res.status}) is JSON but not an object.`, res.status);
    return { status: res.status, body, headers: res.headers };
  }

  #notOpen() {
    return new SapperError("unavailable", `The API at ${origin(this.apiUrl)} does not offer this route.`, 404);
  }

  /** The chain Sapper settles on and the chains it watches, read once from the API. */
  home(): Promise<Home> {
    this.#home ??= (async () => {
      const { status, body } = await this.#request("/chains");
      if (status !== 200) throw new SapperError("unavailable", body?.error ?? `The chain list failed with HTTP ${status}.`, status);
      if (typeof body?.settlement !== "number") throw new SapperError("request_failed", "The chain list from Sapper does not name the chain it settles on.", status);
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

  // A chain Sapper's chain list leaves out is refused, naming the chains it has. While the list does not answer, the
  // API itself is left to say.
  async #covered(chainId: number) {
    const home = await this.home().catch(() => null);
    if (!home?.chains.length || home.chains.some((c) => c.id === chainId)) return chainId;
    const named = chainName(chainId);
    throw new SapperError("unsupported_chain", `${named[0]!.toUpperCase()}${named.slice(1)}${KNOWN[chainId] ? ` (${chainId})` : ""} is not a chain Sapper covers. It covers ${and(home.chains.map((c) => `${c.name} (${c.id})`))}.`);
  }

  /** Public watch status of any contract on a chain Sapper covers. Free, and needs no wallet. */
  async status(contract: string, options: { chainId?: number } = {}): Promise<ContractStatus> {
    const target = address(contract);
    const asked = chainIdOption(options.chainId) ?? this.#chainId;
    const chainId = asked === undefined ? (await this.home()).chainId : await this.#covered(asked);
    const { status, body } = await this.#request(`/contracts/${chainId}/${target.toLowerCase()}`);
    if (status !== 200) throw new SapperError(status === 404 ? "not_found" : "request_failed", body?.error ?? `Status lookup failed with HTTP ${status}.`, status);
    return { ...body, address: checksummed(body.address) } as ContractStatus;
  }

  /** What a one-off scan costs now, on each lane a local EVM wallet can pay, in Sapper's order. */
  async quote(): Promise<ScanQuote> {
    const { status, body } = await this.#request("/scan/quote");
    if (status === 503) throw new SapperError("unavailable", body?.error ?? "One-off scans are not available right now.", status);
    if (status !== 200) throw new SapperError("request_failed", body?.error ?? `Quote failed with HTTP ${status}.`, status);
    const offer: Offer = body.paymentRequired ?? readOffer(null, body);
    return this.#priced(offer);
  }

  // The chain the offer's own lane must pay on: the one Sapper's chain list names, or, while the API lists none, the
  // chain this client was given, or the one its API is known to settle on.
  async #settlement(): Promise<{ chainId: number; chain: string; name: (id: number) => string }> {
    try {
      const home = await this.home();
      return { chainId: home.chainId, chain: home.chain, name: await this.#chainName() };
    } catch (err) {
      if (!(err instanceof SapperError) || err.code !== "unavailable") throw err;
    }
    const pinned = this.#chainId ?? SETTLES_ON[this.apiUrl];
    if (pinned === undefined) {
      throw new SapperError("unavailable", `${origin(this.apiUrl)} does not list the chain Sapper settles on, so this client cannot tell which chain the offer's own lane pays on. Pass it as chainId, for example new SapperClient({ chainId: 99901 }) for Elysium. Nothing was signed.`);
    }
    return { chainId: pinned, chain: KNOWN[pinned] ?? `Chain ${pinned}`, name: chainName };
  }

  async #priced(offer: Offer): Promise<ScanQuote> {
    const { chainId, chain, name } = await this.#settlement();
    // A lane on any chain but its own is not one this client signs for.
    const own = (kind: LaneKind) => (kind === "home" ? chainId : LANE_CHAINS[kind]);
    const offered = offer.accepts.flatMap((lane) => {
      const kind = kindOf(lane);
      return kind ? [{ kind, lane }] : [];
    });
    const lanes = offered.filter(({ kind, lane }) => chainIdOf(lane) === own(kind)).map(({ kind, lane }) => ({ kind, network: lane.network, chainId: chainIdOf(lane), label: laneText(lane, name), cost: costOf(lane), lane }));
    if (!lanes.length) {
      const elsewhere = offered.find(({ kind, lane }) => kind === "home" && chainIdOf(lane) !== chainId);
      if (elsewhere) throw new SapperError("no_lane", `The offer asks for a payment on ${name(chainIdOf(elsewhere.lane))}, and this client pays Sapper on ${chain}. Nothing was signed.`);
      throw new SapperError("no_lane", `No lane in Sapper's offer is one a local EVM wallet can pay right now${offer.accepts.length ? " (a Solana wallet pays with a stock x402 client)" : ""}. Nothing was signed.`);
    }
    const usual = lanes.find((l) => l.kind !== "sapr") ?? lanes[0]!;
    return { chainId, chain, price: usual.cost, priceLabel: usual.label, lanes, offer };
  }

  /**
   * The X25519 key reports are sealed to, derived from the wallet's signature over DISCLOSURE_MESSAGE, as in the
   * Sapper console. The wallet signs twice: a wallet whose signatures change could never open its report again.
   */
  disclosureKey(wallet: SapperSigner): Promise<DisclosureKey> {
    let signer: SapperSigner;
    try {
      signer = signerOption(wallet, "A report key");
    } catch (err) {
      return Promise.reject(err);
    }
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
   * Sapper's x402 offer, or with the wallet's scan time. Refuses before any request if an argument is not one it
   * takes, and before signing anything if Sapper already watches the contract or the lane costs more than `maxPrice`.
   */
  async scan(options: ScanOptions): Promise<ScanOrder> {
    if (!isObject(options)) throw new SapperError("invalid_option", "scan takes an object, such as { contract, signer }.");
    const target = address(options.contract);
    const signer = signerOption(options.signer, "A scan");
    const chain = chainIdOption(options.chainId);
    const wanted = laneOption(options.lane) ?? this.lane;
    if (options.pay !== undefined && options.pay !== "x402" && options.pay !== "scan-time") {
      throw new SapperError("invalid_pay", `Unknown pay ${shown(options.pay)}. Use pay: "x402" to pay on Sapper's offer, or pay: "scan-time" to pay with the wallet's scan time. Nothing was signed.`);
    }
    const rules = cleanRules(options.rules) ?? [];
    const home = await this.home();
    const name = await this.#chainName();
    if (chain !== undefined && chain !== home.chainId) {
      throw new SapperError("unsupported_chain", `One-off scans cover contracts on ${home.chain} (${home.chainId}), and this one is on ${home.chains.some((c) => c.id === chain) ? `${name(chain)} (${chain})` : `chain ${chain}`}. Nothing was signed.`);
    }
    const inScans = options.pay === "scan-time";
    const quote = inScans ? null : await this.quote();
    let lane = quote ? this.#pick(quote, wanted) : null;
    const current = await this.status(target, { chainId: home.chainId });
    if (current.watched) throw new SapperError("already_watched", `${target} is already watched by Sapper, which scans every change to it, so a one-off scan is not needed. Nothing was charged.`);

    const lower = target.toLowerCase() as Address;
    const disclosureKey = options.disclosureKey ?? (await this.disclosureKey(signer)).publicKey;
    const issued = await this.#request(`/scan/challenge?target=${lower}&chain=${home.chainId}`);
    if (issued.status !== 200) throw new SapperError(issued.status === 503 ? "unavailable" : "request_failed", issued.body?.error ?? `No scan challenge was issued (HTTP ${issued.status}).`, issued.status);
    const challenge = String(issued.body.challenge);
    if (!/^0x[0-9a-f]{64}$/.test(challenge) || issued.body.message !== challengeMessage(lower, home.chainId, challenge)) {
      throw new SapperError("request_failed", "The challenge asks for a control signature over something other than a one-off scan challenge for this contract, so nothing was signed.");
    }
    const controlSignature = await signer.signMessage(challengeMessage(lower, home.chainId, challenge));
    const body = JSON.stringify({ target: lower, rules, watchTokens: options.watchTokens ?? [], disclosureKey, controller: signer.address, controlSignature, challenge });
    const post = (headers: Record<string, string>) => this.#request("/scan", { method: "POST", headers: { "content-type": "application/json", ...headers }, body });

    if (!lane) {
      const res = await post({ "sapper-payment": "scan-time" });
      if (res.status === 402) throw new SapperError("no_scan_time", res.body?.error ?? "Not enough scan time for a one-off scan.", 402);
      return this.#started(res, target, home.chainId, "one scan of scan time");
    }

    let offer = quote!.offer;
    let payment = await this.#pay(signer, lane.lane, offer.resource, lane.label);
    let approvedIn: Hex | undefined;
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
        if (approvedIn) throw new SapperError("approval_needed", `The Permit2 approval was sent in ${approvedIn} and Sapper does not see it yet. Nothing was charged. Scan again once it confirms.`, 412, approve);
        if (!options.approve || !signer.sendTransaction) {
          const how = signer.sendTransaction ? " Or scan again with approve: true to send it from this wallet." : "";
          const said = String(res.body.error ?? "This lane needs a Permit2 approval first.");
          throw new SapperError("approval_needed", `${said}${said.includes("Nothing was charged") ? "" : " Nothing was charged."} Send one transaction on ${name(approve.chainId)} from ${signer.address} to ${approve.to} with data ${approve.data}, which lets Permit2 move the exact payment, then scan again.${how}`, 412, approve);
        }
        approvedIn = await signer.sendTransaction(approve);
        continue;
      }
      // A $SAPR quote can expire between the offer and the payment: Sapper then answers with a fresh offer.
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

  // The lane named, or else the first of the quote's lanes in Sapper's order. $SAPR is priced by Sapper's own quote, so
  // it pays only when named, and only for the amount that quote names: the cap is checked against the quote.
  #pick(quote: ScanQuote, wanted?: LaneKind): PaymentLane {
    const picked = wanted ? quote.lanes.find((l) => l.kind === wanted) : quote.lanes.find((l) => l.kind !== "sapr");
    if (!picked) {
      if (!wanted) throw new SapperError("no_lane", "Only $SAPR is on offer right now, which pays only when you choose the sapr lane. Nothing was signed.");
      throw new SapperError("no_lane", `The ${wanted} lane is not in Sapper's offer right now. Lanes this wallet can pay: ${quote.lanes.map((l) => l.kind).join(", ")}. Nothing was signed.`);
    }
    if (picked.kind === "sapr" && String((picked.lane.extra?.quote as { amount?: unknown } | undefined)?.amount) !== picked.lane.amount) {
      throw new SapperError("quote_mismatch", "The $SAPR quote is for a different amount from the one the offer asks this wallet to sign, so its price cannot be held to this client's limit. Nothing was signed.");
    }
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
    if (res.status === 402) throw new SapperError("payment_refused", `The payment was refused: ${reason}`, res.status);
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
      target: checksummed(body.target),
      paymentTx: body.paymentTx ?? null,
      forkBlock: body.scan?.forkBlock ?? null,
      finishedAt: body.scan?.finishedAt ?? null,
      sealedTo: body.sealedTo ?? null,
    };
  }

  /**
   * Polls until the scan is done and any report is sealed. Scans usually finish within minutes. After `timeoutMs` (20
   * minutes unless set) it throws SapperError("timed_out"); the scan keeps running, and calling this again keeps waiting.
   */
  async waitForResult(order: string, options: { timeoutMs?: number; intervalMs?: number; onUpdate?: (r: ScanResult) => void } = {}): Promise<ScanResult> {
    const timeoutMs = options.timeoutMs ?? 20 * 60_000;
    const deadline = Date.now() + timeoutMs;
    let last = "";
    for (;;) {
      const r = await this.scanResult(order);
      if (r.status !== last) options.onUpdate?.(r);
      last = r.status;
      if (r.done && (r.reportReady || !r.found)) return r;
      if (Date.now() > deadline) {
        const now = r.done ? "its report is still being sealed" : `${r.stage[0]!.toLowerCase()}${r.stage.slice(1)}`;
        throw new SapperError("timed_out", `Scan ${r.order} is not done after ${span(timeoutMs)}: ${now}. It keeps running. Call waitForResult("${r.order}") to keep waiting, or scanResult("${r.order}") to check it once.`);
      }
      await new Promise((resolve) => setTimeout(resolve, options.intervalMs ?? 5000));
    }
  }

  /** Opens the sealed report on this machine. Only the wallet (or key) the scan was bought with can open it. */
  async openReport(order: string, key: SapperSigner | DisclosureKey): Promise<ScanReport> {
    const id = orderId(order);
    if (!isObject(key) || !("secretKey" in key)) signerOption(key, "Opening a report");
    const { status, body } = await this.#request(`/scan/${id}`);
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
