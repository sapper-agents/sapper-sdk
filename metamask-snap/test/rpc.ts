import { HOME } from '../src/deployment';

type Request = { method: string; params?: unknown };

type LogFilter = { address?: string; fromBlock: string; toBlock: string; topics?: unknown[] };

export type Forwarder = {
  (request: Request): Promise<unknown>;
  // Every request the Snap made, and the methods of those that went to the chain.
  requests: Request[];
  calls: string[];
  logFilters: LogFilter[];
};

// Sends the Snap's provider requests to the local chain, the way MetaMask would send them to the
// user's RPC for the home chain, and applies the eth_getLogs limits of both chains' public RPCs,
// whichever is stricter: at most HOME.logs.maxSpan blocks per query, 100,000 when a topic position
// holds several values (Robinhood Chain), 2,000 without an address or topic filter and an error past
// 10,000 logs (Elysium). The simulator answers eth_chainId and wallet_switchEthereumChain.
export function forwardTo(
  url: string,
  opts: { maxLogSpan?: number; refuseLogs?: boolean; refuseTopics?: string[]; chainId?: string; noContractAt?: string } = {},
): Forwarder {
  const requests: Request[] = [];
  const calls: string[] = [];
  const logFilters: LogFilter[] = [];
  const forward = async ({ method, params }: Request) => {
    requests.push({ method, params });
    if (method === 'eth_chainId') return opts.chainId;
    if (method === 'wallet_switchEthereumChain') return opts.chainId ? null : undefined;
    calls.push(method);
    // A call to an address without code succeeds and returns nothing.
    if (method === 'eth_call' && (params as [{ to: string }])[0].to.toLowerCase() === opts.noContractAt) return '0x';
    if (method === 'eth_getLogs') {
      const [filter] = params as [LogFilter];
      const { fromBlock, toBlock, topics = [] } = filter;
      logFilters.push(filter);
      if (opts.refuseLogs || opts.refuseTopics?.includes(String(topics[0]))) {
        throw new Error('eth_getLogs is disabled on this endpoint');
      }
      const span = Number(toBlock) - Number(fromBlock) + 1;
      const allowed = Math.min(
        opts.maxLogSpan ?? Infinity,
        !filter.address && !topics.some(Boolean) ? 2_000 : topics.some(Array.isArray) ? 100_000 : HOME.logs.maxSpan,
      );
      if (span > allowed) throw new Error(`query spans ${span} blocks, but only ${allowed} are allowed`);
    }
    const result = await call(url, method, params ?? []);
    if (method === 'eth_getLogs' && (result as unknown[]).length > 10_000) {
      throw new Error('logs count limit exceeded (10000)');
    }
    return result;
  };
  return Object.assign(forward, { requests, calls, logFilters });
}

// One JSON-RPC request to the local chain.
export async function call(url: string, method: string, params: unknown) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const body = (await res.json()) as { result?: unknown; error?: { message: string } };
  if (body.error) throw new Error(body.error.message);
  return body.result;
}

// Sends a transaction from one of anvil's unlocked dev accounts and waits until it is mined. Anvil
// answers with the hash before its automine has sealed the block, so the receipt is polled.
export async function transact(url: string, from: string, to: string, data: string) {
  const hash = await call(url, 'eth_sendTransaction', [{ from, to, data }]);
  for (let i = 0; i < 100; i++) {
    const receipt = (await call(url, 'eth_getTransactionReceipt', [hash])) as { status: string } | null;
    if (receipt) {
      if (receipt.status !== '0x1') throw new Error(`transaction ${String(hash)} reverted`);
      return;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`transaction ${String(hash)} was not mined`);
}

type Element = { type: string; props: Record<string, unknown> };

// Flattens a Snap UI tree into lines a test can read: one per Text, Heading or Row.
export function lines(node: unknown): string[] {
  if (node === null || node === undefined || typeof node === 'boolean') return [];
  if (typeof node === 'string') return [node];
  if (Array.isArray(node)) return node.flatMap(lines);
  const { type, props } = node as Element;
  const inline = (n: unknown) => lines(n).join('');
  switch (type) {
    case 'Text':
    case 'Heading':
      return [inline(props.children)];
    case 'Link':
    case 'Bold':
      return [inline(props.children)];
    case 'Address':
      return [String(props.address)];
    case 'Row':
      return [`${String(props.label)}: ${inline(props.children)}${props.variant === 'warning' ? ' [warning]' : ''}`];
    case 'Banner':
      return [`[${String(props.severity)}] ${String(props.title)}`, ...lines(props.children)];
    default:
      return lines(props.children);
  }
}

// Where the links in a Snap UI tree point, in order.
export function links(node: unknown): string[] {
  if (node === null || typeof node !== 'object') return [];
  if (Array.isArray(node)) return node.flatMap(links);
  const { type, props } = node as Element;
  return type === 'Link' ? [String(props.href)] : links(props.children);
}
