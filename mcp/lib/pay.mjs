import { encodeFunctionData, erc20Abi, getAddress, toHex } from "viem";

export const PERMIT2 = "0x000000000022D473030F116dDEE9F6B43aC78BA3";
export const X402_PERMIT2_PROXY = "0x402085c248EeA27D92E8b30b2C58ed07f9E20001";
const BASE = "eip155:8453";
// The longest a signed payment stays valid, whatever the lane asks for.
const MAX_WINDOW_SECONDS = 900;

const eip3009Types = {
  TransferWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
};

const permit2Types = {
  PermitWitnessTransferFrom: [
    { name: "permitted", type: "TokenPermissions" },
    { name: "spender", type: "address" },
    { name: "nonce", type: "uint256" },
    { name: "deadline", type: "uint256" },
    { name: "witness", type: "Witness" },
  ],
  TokenPermissions: [
    { name: "token", type: "address" },
    { name: "amount", type: "uint256" },
  ],
  Witness: [
    { name: "to", type: "address" },
    { name: "validAfter", type: "uint256" },
  ],
};

// The lanes this helper can pay with a local EVM key, named for --lane. Solana lanes need a Solana wallet.
export function kindOf(lane) {
  if (lane.scheme !== "exact" || !lane.network.startsWith("eip155:")) return null;
  if (lane.extra?.assetTransferMethod === "permit2") return lane.extra.quote ? "sapr" : "elysium";
  return lane.network === BASE ? "base" : "home";
}

export const chainIdOf = (lane) => Number(lane.network.split(":")[1]);

// An x402 v1 lane names its price maxAmountRequired; v2 calls it amount.
export const readOffer = (offer) => ({ ...offer, accepts: (offer.accepts ?? []).map(({ maxAmountRequired, resource: _resource, ...l }) => (l.amount === undefined && maxAmountRequired !== undefined ? { ...l, amount: maxAmountRequired } : l)) });

// The lane --lane names, or else the first lane of the offer this helper can sign, in the offer's order. $SAPR is
// priced by Sapper's own quote, so it pays only when named, and only for the amount that quote names.
export function pickLane(offer, wanted) {
  const signable = offer.accepts.filter((l) => kindOf(l));
  const lane = wanted ? signable.find((l) => kindOf(l) === wanted) : signable.find((l) => kindOf(l) !== "sapr");
  if (lane && kindOf(lane) === "sapr" && lane.extra.quote.amount !== lane.amount) throw new Error("Sapper's $SAPR quote names a different amount than its lane asks for. Nothing was signed.");
  if (lane) return lane;
  const have = signable.map(kindOf).join(", ") || "none";
  if (!wanted && have === "sapr") throw new Error("Sapper offers only $SAPR right now, which pays only with --lane sapr.");
  throw new Error(wanted ? `Sapper does not offer the ${wanted} lane right now. Lanes this helper can pay: ${have}.` : "Sapper offered no lane this helper can pay with an EVM key.");
}

// The run's price in micro-dollars: the lane's amount for USDC and USDG (six decimals), the quote's value for $SAPR.
export const costOf = (lane) => BigInt(lane.extra?.quote?.charged ?? lane.amount);

const KNOWN = { 8453: "Base", 99901: "Elysium", 4663: "Robinhood Chain" };
export const chainName = (id) => KNOWN[id] ?? `chain ${id}`;

const SYMBOLS = { "Global Dollar": "USDG", "USD Coin": "USDC", USDC: "USDC" };
const units = (amount, decimals) => {
  const whole = amount / 10n ** BigInt(decimals);
  const frac = (amount % 10n ** BigInt(decimals)).toString().padStart(decimals, "0").slice(0, 6).replace(/0+$/, "");
  return `${whole.toLocaleString("en-US")}${frac ? `.${frac}` : ""}`;
};

// What a lane's signature pays, in the token's own units: "25 USDC on Elysium", or "5,000,000 $SAPR on Elysium
// (20 USDC of value)", as @sapper-agents/client words it.
export function laneText(lane) {
  const where = chainName(chainIdOf(lane));
  const quote = lane.extra?.quote;
  if (quote) return `${units(BigInt(lane.amount), quote.decimals ?? 18)} $SAPR on ${where} (${units(BigInt(quote.charged), 6)} USDC of value)`;
  const symbol = SYMBOLS[String(lane.extra?.name ?? "")] ?? (lane.extra?.assetTransferMethod === "permit2" ? "USDC" : String(lane.extra?.name ?? "USDC"));
  return `${units(BigInt(lane.amount), 6)} ${symbol} on ${where}`;
}

// The one transaction a Permit2 lane may ask a payer to send first: approving Permit2 for exactly the lane's amount of
// its token, on its chain, with no value. Anything else Sapper asks for is refused before it reaches the wallet.
export function checkApproval(lane, tx) {
  const exact = encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [PERMIT2, BigInt(lane.amount)] });
  const ok = tx.chainId === chainIdOf(lane) && String(tx.to).toLowerCase() === lane.asset.toLowerCase() && String(tx.data).toLowerCase() === exact && tx.value === undefined;
  if (!ok) throw new Error("Sapper asked this wallet to send a transaction other than the Permit2 approval of exactly this payment, so nothing was sent.");
}

// A v2 PaymentPayload for one lane: an EIP-3009 authorization, or a Permit2 witness transfer to the x402 proxy.
export async function signPayment(account, lane, now = Math.floor(Date.now() / 1000)) {
  const chainId = chainIdOf(lane);
  const accepted = { ...lane };
  const window = (fallback) => Math.min(lane.maxTimeoutSeconds ?? fallback, MAX_WINDOW_SECONDS);
  if (kindOf(lane) === "base" || kindOf(lane) === "home") {
    const authorization = { from: account.address, to: getAddress(lane.payTo), value: lane.amount, validAfter: String(now - 60), validBefore: String(now + window(600)), nonce: toHex(crypto.getRandomValues(new Uint8Array(32))) };
    const signature = await account.signTypedData({
      domain: { name: lane.extra?.name, version: lane.extra?.version, chainId, verifyingContract: getAddress(lane.asset) },
      types: eip3009Types,
      primaryType: "TransferWithAuthorization",
      message: { ...authorization, value: BigInt(authorization.value), validAfter: BigInt(authorization.validAfter), validBefore: BigInt(authorization.validBefore) },
    });
    return { payment: { x402Version: 2, resource: { url: "mcp://tool/sapper_scan" }, accepted, payload: { signature, authorization } }, nonce: authorization.nonce };
  }
  const nonce = BigInt(toHex(crypto.getRandomValues(new Uint8Array(32)))).toString();
  const permit2Authorization = {
    from: account.address,
    permitted: { token: getAddress(lane.asset), amount: lane.amount },
    spender: X402_PERMIT2_PROXY,
    nonce,
    deadline: String(now + window(300)),
    witness: { to: getAddress(lane.payTo), validAfter: String(now - 600) },
  };
  const signature = await account.signTypedData({
    domain: { name: "Permit2", chainId, verifyingContract: PERMIT2 },
    types: permit2Types,
    primaryType: "PermitWitnessTransferFrom",
    message: {
      permitted: { token: permit2Authorization.permitted.token, amount: BigInt(lane.amount) },
      spender: X402_PERMIT2_PROXY,
      nonce: BigInt(nonce),
      deadline: BigInt(permit2Authorization.deadline),
      witness: { to: permit2Authorization.witness.to, validAfter: BigInt(permit2Authorization.witness.validAfter) },
    },
  });
  return { payment: { x402Version: 2, resource: { url: "mcp://tool/sapper_scan" }, accepted, payload: { signature, permit2Authorization } }, nonce: toHex(BigInt(nonce), { size: 32 }) };
}

export { eip3009Types, permit2Types };
