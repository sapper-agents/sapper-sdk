import { createPublicClient, createWalletClient, erc20Abi, http, type Abi, type Address, type Hex, type PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { Network } from "./api";

export type Session = Awaited<ReturnType<typeof connect>>;

// The endpoint a bundle's fork reads from. A fork checks that it serves the bundle's chain.
export const archiveFor = (o: { rpc: string; archiveRpc?: string; archiveRpcs?: Record<number, string> }, chainId: number) => o.archiveRpcs?.[chainId] ?? o.archiveRpc ?? o.rpc;

// One operator key on Sapper's home chain. `send` waits for the receipt and fails on a revert.
export function connect(rpc: string, key: Hex, net: Network) {
  const account = privateKeyToAccount(key);
  const chain = { id: net.chainId, name: `chain ${net.chainId}`, nativeCurrency: { name: "Gas", symbol: "GAS", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } } as const;
  const pub = createPublicClient({ chain, transport: http(rpc), pollingInterval: 500 }) as PublicClient;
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

  return { account, address: account.address.toLowerCase() as Address, pub, wallet, send, approve, now, net };
}
