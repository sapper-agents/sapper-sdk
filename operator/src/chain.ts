import { BaseError, ContractFunctionExecutionError, ContractFunctionRevertedError, createPublicClient, createWalletClient, erc20Abi, formatUnits, http, zeroAddress, type Abi, type Address, type Hex, type PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { checkerNetAbi, gateAbi, potAbi } from "./abi";
import { fork, SEVERITIES, SEVERITY, type Bundle, type Severity } from "./replay";
import { isRevert } from "./replay/rules";

export type Session = Awaited<ReturnType<typeof connect>>;

// Sapper's settlement gate on each chain, as contracts/deployments in sapper-contracts records it. Every other
// address the kit sends to, and every bond, is read from the gate, so Sapper's API can list work but cannot point a
// key at other contracts.
export const GATES: Record<number, Address> = { 4663: "0xa370f7ef57772ca1371c7646501028baedc5e519", 99901: "0xa370f7ef57772ca1371c7646501028baedc5e519" };

const NAMES: Record<number, string> = { 99901: "Elysium", 4663: "Robinhood Chain", 8453: "Base", 42161: "Arbitrum One", 1: "Ethereum", 999: "HyperEVM" };
export const chainName = (id: number) => NAMES[id] ?? `chain ${id}`;
// What gas is paid in, for the amounts viem words in its errors. Chains not named here pay in ether.
const NATIVE: Record<number, string> = { 99901: "HYPE", 999: "HYPE", 998: "HYPE" };
export const nativeSymbol = (id: number) => NATIVE[id] ?? "ETH";

/** A token amount in whole tokens with the token's symbol, for example "1,000 $SAPR" or "2.5 USDC". */
export function tokens(amount: bigint, token: { symbol: string; decimals: number }) {
  const [whole, frac] = formatUnits(amount, token.decimals).split(".");
  return `${BigInt(whole!).toLocaleString("en-US")}${frac ? `.${frac}` : ""} ${token.symbol === "SAPR" ? "$SAPR" : token.symbol}`;
}

/** A minimum or a bond in whole tokens, rounded up to two decimals, so holding the amount shown is always enough. */
export function tokensUp(amount: bigint, token: { symbol: string; decimals: number }) {
  if (token.decimals <= 2) return tokens(amount, token);
  const cent = 10n ** BigInt(token.decimals - 2);
  return tokens(((amount + cent - 1n) / cent) * cent, token);
}

// secp256k1's group order: a private key is a number from 1 to this, exclusive.
const CURVE_ORDER = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

/** A private key as viem takes it, from 64 hex characters with or without 0x. No message repeats the key, in hex or as a number. */
export function operatorKey(raw: string, name = "OPERATOR_KEY"): Hex {
  const hex = /^(?:0x)?([0-9a-f]{64})$/i.exec(raw.trim())?.[1];
  if (!hex) throw new Error(`${name} is not a private key: it needs 64 hex characters, with or without 0x.`);
  const n = BigInt(`0x${hex}`);
  if (n === 0n || n >= CURVE_ORDER) throw new Error(`${name} is not a private key an Ethereum account can have.`);
  return `0x${hex.toLowerCase()}`;
}

/** Scheme and host only: an RPC URL often carries a provider key in its path or query. */
export function origin(url: string) {
  const u = URL.canParse(url) ? new URL(url) : null;
  return u?.host ? `${u.protocol}//${u.host}` : "an endpoint that is not a URL";
}

// Every URL in a line reduced to its origin, keeping the punctuation after it.
const scrub = (text: string) =>
  (text.split("\n")[0] ?? "")
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>()]+/gi, (url) => {
      const tail = /[.,;:!?]+$/.exec(url)?.[0] ?? "";
      return `${origin(url.slice(0, url.length - tail.length))}${tail}`;
    })
    .trim();

/** One line for a failure: a revert by its custom error, anything else by its short message, URLs reduced to their origin. */
export function explain(err: unknown): string {
  if (!(err instanceof BaseError)) return scrub(err instanceof Error ? err.message : String(err));
  const call = err.walk((e) => e instanceof ContractFunctionExecutionError) as ContractFunctionExecutionError | null;
  const reverted = err.walk((e) => e instanceof ContractFunctionRevertedError) as ContractFunctionRevertedError | null;
  const fn = call?.functionName ?? "the call";
  if (reverted?.data?.errorName) {
    const args = reverted.data.args?.length ? `(${reverted.data.args.map(String).join(", ")})` : "";
    return `${fn} reverted: ${reverted.data.errorName}${args}`;
  }
  if (reverted) return `${fn} reverted${reverted.reason ? `: ${reverted.reason}` : ""}`;
  return scrub(err.shortMessage);
}

/** The custom error a contract call reverted with, if any. */
export function revertName(err: unknown) {
  if (!(err instanceof BaseError)) return undefined;
  return (err.walk((e) => e instanceof ContractFunctionRevertedError) as ContractFunctionRevertedError | null)?.data?.errorName;
}

/** True when an endpoint did not answer, as opposed to answering with an error or a revert. */
export function unanswered(err: unknown) {
  for (let e = err as { name?: string; cause?: unknown } | undefined; e; e = e.cause as typeof e) if (e.name === "HttpRequestError" || e.name === "TimeoutError") return true;
  return false;
}

// A failure to reach an endpoint, named by the setting that holds it and the endpoint's scheme and host.
const unreachable = (setting: string, url: string, err: unknown) => new Error(`${setting} (${origin(url)}) failed: ${explain(err)}`);

export type ArchiveOptions = { rpc?: string; archiveRpc?: string; archiveRpcs?: Record<number, string> };

// The endpoint a bundle's fork reads from, and the setting that names it.
export function archiveFor(o: ArchiveOptions, chainId: number) {
  if (o.archiveRpcs?.[chainId]) return { url: o.archiveRpcs[chainId]!, setting: `ARCHIVE_RPC_URL_${chainId}` };
  if (o.archiveRpc) return { url: o.archiveRpc, setting: "ARCHIVE_RPC_URL" };
  if (o.rpc) return { url: o.rpc, setting: "RPC_URL" };
  throw new Error(`No endpoint is set for ${chainName(chainId)}. Set ARCHIVE_RPC_URL_${chainId} to an endpoint with past state on chain ${chainId}.`);
}

// A fork at the bundle's pinned block, after checking that its endpoint serves the bundle's chain and still has the
// block's state, so a missing archive endpoint is named instead of failing inside anvil.
export async function forkFor(o: ArchiveOptions, b: Pick<Bundle, "chainId" | "forkBlock" | "attacker">) {
  const { url, setting } = archiveFor(o, b.chainId);
  const pub = createPublicClient({ transport: http(url, { timeout: 30_000, retryCount: 1 }) });
  const served = await pub.getChainId().catch((err) => Promise.reject(unreachable(setting, url, err)));
  if (served !== b.chainId) {
    const own = `ARCHIVE_RPC_URL_${b.chainId}`;
    if (setting === own) throw new Error(`${own} (${origin(url)}) serves ${chainName(served)}, and the bundle is on ${chainName(b.chainId)}.`);
    throw new Error(`No archive endpoint is set for ${chainName(b.chainId)}: ${setting} (${origin(url)}) serves ${chainName(served)}. Set ${own} to an endpoint with past state on chain ${b.chainId}.`);
  }
  const block = BigInt(b.forkBlock);
  const held = await pub.getBalance({ address: b.attacker as Address, blockNumber: block }).then(() => true, () => false);
  if (!held) throw new Error(`${setting} (${origin(url)}) lacks block ${b.forkBlock} on ${chainName(b.chainId)}. Set it to an archive endpoint that serves that block's state.`);
  return fork({ upstream: url, block: b.forkBlock, chainId: b.chainId });
}

export type Contracts = {
  gate: Address;
  checkerNet: Address;
  // Zero until the operator registry opens.
  operators: Address | null;
  pot: Address;
  stakeToken: { address: Address; symbol: string; decimals: number };
  bonds: Record<Severity, bigint>;
};

export const rpcChainId = (rpc: string) => createPublicClient({ transport: http(rpc, { timeout: 30_000 }) }).getChainId().catch((err) => Promise.reject(unreachable("RPC_URL", rpc, err)));

// The settlement gate on a chain: `gate` overrides the recorded one, and a chain without a record needs it.
export function gateOn(chainId: number, gate?: Address) {
  const at = (gate ?? GATES[chainId])?.toLowerCase() as Address | undefined;
  if (!at) throw new Error(`This kit has no record of Sapper's contracts on chain ${chainId}. Pass the settlement gate's address there (SAPPER_GATE or --gate) to use them.`);
  return at;
}

// The chain RPC_URL serves and Sapper's contracts on it.
export async function sapperOn(rpc: string, gate?: Address) {
  const failed = (err: unknown) => (isRevert(err) ? err : unreachable("RPC_URL", rpc, err));
  const chainId = await rpcChainId(rpc);
  const at = gateOn(chainId, gate);
  const where = chainName(chainId);
  const named = gate ? `SAPPER_GATE (${at})` : `The settlement gate this kit records, ${at},`;
  const chain = { id: chainId, name: where, nativeCurrency: { name: nativeSymbol(chainId), symbol: nativeSymbol(chainId), decimals: 18 }, rpcUrls: { default: { http: [rpc] } } } as const;
  const pub = createPublicClient({ chain, transport: http(rpc, { timeout: 30_000 }), pollingInterval: 500 }) as PublicClient;
  const read = <T>(p: Promise<T>) => p.catch((err) => Promise.reject(failed(err)));

  const code = await read(pub.getCode({ address: at }));
  if (!code || code === "0x") throw new Error(`${named} has no contract on ${where}.`);
  const fromGate = (functionName: "checkerNet" | "operators" | "pot") => read(pub.readContract({ address: at, abi: gateAbi, functionName }));
  const [checkerNet, pot] = await Promise.all([fromGate("checkerNet"), fromGate("pot")]).catch((err) => {
    throw isRevert(err) ? new Error(`${named} is not a Sapper settlement gate on ${where}.`) : err;
  });
  // Robinhood Chain's gate is the v1.0.0 release, from before the operator network.
  const [operators, ...bonds] = await Promise.all([fromGate("operators"), ...SEVERITIES.map((s) => read(pub.readContract({ address: at, abi: gateAbi, functionName: "bondFor", args: [SEVERITY[s]] })))]).catch((err) => {
    throw isRevert(err) ? new Error(`The operator network is not on ${where}: its settlement gate has no operator-network functions.`) : err;
  });
  const token = await read(pub.readContract({ address: checkerNet, abi: checkerNetAbi, functionName: "stakeToken" }));
  const [symbol, decimals] = await Promise.all([
    read(pub.readContract({ address: token, abi: erc20Abi, functionName: "symbol" })),
    read(pub.readContract({ address: token, abi: erc20Abi, functionName: "decimals" })),
  ]);
  const lower = (a: Address) => a.toLowerCase() as Address;
  const contracts: Contracts = {
    gate: at,
    checkerNet: lower(checkerNet),
    operators: operators === zeroAddress ? null : lower(operators),
    pot: lower(pot),
    stakeToken: { address: lower(token), symbol, decimals },
    bonds: Object.fromEntries(SEVERITIES.map((s, i) => [s, bonds[i] as bigint])) as Record<Severity, bigint>,
  };
  return { chainId, chain, pub, contracts };
}

// One operator key on Sapper's home chain. `send` waits for the receipt and fails on a revert.
export async function connect(rpc: string, key: Hex, gate?: Address) {
  const account = privateKeyToAccount(operatorKey(key, "The operator key"));
  const { chainId, chain, pub, contracts } = await sapperOn(rpc, gate);
  const wallet = createWalletClient({ account, chain, transport: http(rpc, { timeout: 30_000 }) });

  async function send(address: Address, abi: Abi | readonly unknown[], functionName: string, args: readonly unknown[] = []) {
    const hash = await wallet.writeContract({ address, abi: abi as Abi, functionName, args } as never);
    const receipt = await pub.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") throw new Error(`${functionName} reverted in ${hash}`);
    return receipt;
  }

  // Approves exactly `amount` when the allowance falls short of it, never more.
  async function approve(token: Address, spender: Address, amount: bigint) {
    if (amount === 0n) return;
    const allowance = await pub.readContract({ address: token, abi: erc20Abi, functionName: "allowance", args: [account.address, spender] });
    if (allowance < amount) await send(token, erc20Abi, "approve", [spender, amount]);
  }

  const balance = (token: Address) => pub.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [account.address] });
  // The token bounties are paid in, as the bounty pot names it.
  let bounty: Promise<{ address: Address; symbol: string; decimals: number }> | undefined;
  const bountyToken = () =>
    (bounty ??= (async () => {
      const address = await pub.readContract({ address: contracts.pot, abi: potAbi, functionName: "token" });
      const [symbol, decimals] = await Promise.all([pub.readContract({ address, abi: erc20Abi, functionName: "symbol" }), pub.readContract({ address, abi: erc20Abi, functionName: "decimals" })]);
      return { address: address.toLowerCase() as Address, symbol, decimals };
    })());
  const now = async () => Number((await pub.getBlock()).timestamp);

  return { account, address: account.address.toLowerCase() as Address, chainId, pub, wallet, send, approve, balance, bountyToken, now, contracts };
}
