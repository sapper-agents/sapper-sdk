import { HOME } from './deployment';

export type Hex = `0x${string}`;

export type Provider = {
  request(args: { method: string; params?: unknown[] }): Promise<unknown>;
};

export type Log = { topics: Hex[]; data: Hex; blockNumber: Hex };
export type Filter = { address: string; topics: (string | string[] | null)[] };
export type Block = { number: Hex; timestamp: Hex };

export const SELECTOR = {
  entry: '0x91449388', // entry(address,uint64)
  unlockedBalance: '0x5e0fac2e',
  lockedBalance: '0x9ae697bf',
  table: '0x01042a06',
  status: '0x52ad0d5e', // status(bytes32)
  gate: '0x7a0ebc88',
  claimsPaused: '0x4a2ae305',
} as const;

export const TOPIC = {
  findingClaimed: '0x8a202cad424df5cf8af86d185611d2812c63aa50733a0516007d38de229e22c6',
  gateSet: '0xd25b3b630f9840594fc336d885e9c9ced8af3d96555ede358a8736d724efb376', // GateSet(address)
  upgraded: '0xbc7cd75a20ee27fd9adebab32041f755214dbc6bffa90cc0225b39da2e5c2d3b',
  beaconUpgraded: '0x1cf3b03a6cf19fa2baba4df148e9dcabedea7f8a5c07840e207e5c089be95d3e',
} as const;

// EIP-1967 storage slots.
export const SLOT = {
  implementation: '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc',
  beacon: '0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50',
} as const;

export const word = (value: string | bigint | number) =>
  (typeof value === 'string' ? value.replace(/^0x/u, '') : BigInt(value).toString(16))
    .toLowerCase()
    .padStart(64, '0');

export const words = (data: string) => data.replace(/^0x/u, '').match(/.{64}/gu) ?? [];

export const asAddress = (w: string) => `0x${w.slice(24)}` as Hex;

export const quantity = (n: number | bigint) => `0x${n.toString(16)}`;

export function reader(provider: Provider) {
  const rpc = async <T>(method: string, params: unknown[] = []) =>
    (await provider.request({ method, params })) as T;

  return {
    rpc,
    call: (to: string, data: string) => rpc<Hex>('eth_call', [{ to, data }, 'latest']),
    code: (address: string) => rpc<Hex>('eth_getCode', [address, 'latest']),
    storage: (address: string, slot: string) =>
      rpc<Hex>('eth_getStorageAt', [address, slot, 'latest']),
    block: (tag: number | 'latest') =>
      rpc<Block | null>('eth_getBlockByNumber', [
        tag === 'latest' ? tag : quantity(tag),
        false,
      ]),
    logs: (filter: Filter, from: number, to: number) =>
      rpc<Log[]>('eth_getLogs', [{ ...filter, fromBlock: quantity(from), toBlock: quantity(to) }]),
  };
}

export type Reader = ReturnType<typeof reader>;

// A Snap's provider keeps its own network, separate from the dapp's. Switching it needs no prompt.
export async function switchTo(r: Reader, chainIdHex: string) {
  if ((await r.rpc<string>('eth_chainId')) === chainIdHex) return true;
  await r.rpc('wallet_switchEthereumChain', [{ chainId: chainIdHex }]);
  return (await r.rpc<string>('eth_chainId')) === chainIdHex;
}

/**
 * Reads logs from `from` to `to` in windows the RPC accepts, starting at the widest the home chain's
 * public RPC answers. A refused window, too wide or holding more logs than the RPC returns, is split
 * in half and retried; after `budget` requests the scan gives up and returns null, so a count is
 * never partial.
 */
export async function scanLogs(
  r: Reader,
  filter: Filter,
  from: number,
  to: number,
  budget = 24,
  maxSpan: number = HOME.logs.maxSpan,
): Promise<Log[] | null> {
  const found: Log[] = [];
  let span = Math.min(maxSpan, to - from + 1);
  let start = from;
  for (let requests = 0; start <= to; requests++) {
    if (requests >= budget) return null;
    const end = Math.min(to, start + span - 1);
    try {
      found.push(...(await r.logs(filter, start, end)));
      start = end + 1;
    } catch {
      if (span === 1) return null;
      span = Math.ceil(span / 2);
    }
  }
  return found;
}

/**
 * Walks back from `to` in windows until it finds a log or spends its budget. Returns the newest log
 * found, and the first block actually covered so the caller can say how far back it looked.
 */
export async function latestLog(
  r: Reader,
  filter: Filter,
  to: number,
  budget = 6,
  maxSpan: number = HOME.logs.maxSpan,
): Promise<{ log: Log | null; from: number } | null> {
  let span = Math.min(maxSpan, to + 1);
  let end = to;
  let covered: number | null = null;
  for (let requests = 0; requests < budget && end >= 0; requests++) {
    const start = Math.max(0, end - span + 1);
    try {
      const logs = await r.logs(filter, start, end);
      covered = start;
      if (logs.length) return { log: newest(logs), from: start };
      end = start - 1;
    } catch {
      if (span === 1) break;
      span = Math.ceil(span / 2);
    }
  }
  return covered === null ? null : { log: null, from: covered };
}

const newest = (logs: Log[]) =>
  logs.reduce((a, b) => (Number(b.blockNumber) >= Number(a.blockNumber) ? b : a));
