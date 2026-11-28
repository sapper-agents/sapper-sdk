import { createPublicClient, createWalletClient, erc20Abi, http, zeroAddress, type Abi, type Address, type Hex, type PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { checkerNetAbi, gateAbi } from "./abi";
import { SEVERITIES, SEVERITY, type Severity } from "./replay";

export type Session = Awaited<ReturnType<typeof connect>>;

// Sapper's settlement gate on each chain, as contracts/deployments in sapper-contracts records it. Every other
// address the kit sends to, and every bond, is read from the gate, so Sapper's API can list work but cannot point a
// key at other contracts.
export const GATES: Record<number, Address> = { 4663: "0xa370f7ef57772ca1371c7646501028baedc5e519" };

export type Contracts = {
  gate: Address;
  checkerNet: Address;
  // Zero until the operator registry opens.
  operators: Address | null;
  pot: Address;
  stakeToken: { address: Address; symbol: string; decimals: number };
  bonds: Record<Severity, bigint>;
};

// The endpoint a bundle's fork reads from. A fork checks that it serves the bundle's chain.
export const archiveFor = (o: { rpc: string; archiveRpc?: string; archiveRpcs?: Record<number, string> }, chainId: number) => o.archiveRpcs?.[chainId] ?? o.archiveRpc ?? o.rpc;

// The chain RPC_URL serves and Sapper's contracts on it. `gate` overrides the recorded one; a chain without a record
// needs it.
export async function sapperOn(rpc: string, gate?: Address) {
  const chainId = await createPublicClient({ transport: http(rpc) }).getChainId();
  const at = (gate ?? GATES[chainId])?.toLowerCase() as Address | undefined;
  if (!at) throw new Error(`This kit has no record of Sapper's contracts on chain ${chainId}. Pass the settlement gate's address there (SAPPER_GATE or --gate) to use them.`);
  const chain = { id: chainId, name: `chain ${chainId}`, nativeCurrency: { name: "Gas", symbol: "GAS", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } } as const;
  const pub = createPublicClient({ chain, transport: http(rpc), pollingInterval: 500 }) as PublicClient;
  const fromGate = (functionName: "checkerNet" | "operators" | "pot") => pub.readContract({ address: at, abi: gateAbi, functionName });
  const [checkerNet, operators, pot, ...bonds] = await Promise.all([
    fromGate("checkerNet"),
    fromGate("operators"),
    fromGate("pot"),
    ...SEVERITIES.map((s) => pub.readContract({ address: at, abi: gateAbi, functionName: "bondFor", args: [SEVERITY[s]] })),
  ]);
  const token = await pub.readContract({ address: checkerNet, abi: checkerNetAbi, functionName: "stakeToken" });
  const [symbol, decimals] = await Promise.all([
    pub.readContract({ address: token, abi: erc20Abi, functionName: "symbol" }),
    pub.readContract({ address: token, abi: erc20Abi, functionName: "decimals" }),
  ]);
  const lower = (a: Address) => a.toLowerCase() as Address;
  const contracts: Contracts = {
    gate: at,
    checkerNet: lower(checkerNet),
    operators: operators === zeroAddress ? null : lower(operators),
    pot: lower(pot),
    stakeToken: { address: lower(token), symbol, decimals },
    bonds: Object.fromEntries(SEVERITIES.map((s, i) => [s, bonds[i]!])) as Record<Severity, bigint>,
  };
  return { chainId, chain, pub, contracts };
}

// One operator key on Sapper's home chain. `send` waits for the receipt and fails on a revert.
export async function connect(rpc: string, key: Hex, gate?: Address) {
  const account = privateKeyToAccount(key);
  const { chainId, chain, pub, contracts } = await sapperOn(rpc, gate);
  const wallet = createWalletClient({ account, chain, transport: http(rpc) });

  async function send(address: Address, abi: Abi | readonly unknown[], functionName: string, args: readonly unknown[] = []) {
    const hash = await wallet.writeContract({ address, abi: abi as Abi, functionName, args } as never);
    const receipt = await pub.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") throw new Error(`${functionName} reverted in ${hash}`);
    return receipt;
  }

  async function approve(token: Address, spender: Address, amount: bigint) {
    if (amount === 0n) return;
    const allowance = await pub.readContract({ address: token, abi: erc20Abi, functionName: "allowance", args: [account.address, spender] });
    if (allowance < amount) await send(token, erc20Abi, "approve", [spender, amount]);
  }

  const now = async () => Number((await pub.getBlock()).timestamp);

  return { account, address: account.address.toLowerCase() as Address, chainId, pub, wallet, send, approve, now, contracts };
}
