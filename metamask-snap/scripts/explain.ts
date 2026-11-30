// Prints what the Snap shows for a signature request or a CoreWriter transaction, decoded locally.
//   bun scripts/explain.ts sign <typed-data.json | fixture name>
//   bun scripts/explain.ts core <calldata> [from] [rpc-url]
// `core` reads token names from HyperEVM's public RPC (read-only); pass an RPC URL to use another.
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

import { readCore } from '../src/corewriter';
import { readTypedData } from '../src/hyperliquid';
import { renderCore, renderSignature } from '../src/hyperliquid-ui';
import { lines } from '../test/rpc';

const HYPEREVM_RPC = 'https://rpc.hyperliquid.xyz/evm';
const [mode, input, ...rest] = process.argv.slice(2);

function typedData(arg: string) {
  if (existsSync(arg)) return JSON.parse(readFileSync(arg, 'utf8'));
  const { fixtures } = JSON.parse(readFileSync(join(import.meta.dir, '..', 'test', 'fixtures', 'hyperliquid.json'), 'utf8'));
  const found = fixtures.find((f: { name: string }) => f.name === arg);
  if (!found) throw new Error(`no file or fixture named "${arg}"`);
  return found.typedData;
}

function provider(url: string) {
  // Answers the Snap's provider calls the way MetaMask would on HyperEVM.
  let chainId = '0x3e7';
  return {
    async request({ method, params = [] }: { method: string; params?: unknown[] }) {
      if (method === 'eth_chainId') return chainId;
      if (method === 'wallet_switchEthereumChain') {
        chainId = (params[0] as { chainId: string }).chainId;
        return null;
      }
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
      const body = (await res.json()) as { result?: unknown; error?: { message: string } };
      if (body.error) throw new Error(body.error.message);
      return body.result;
    },
  };
}

if (mode === 'sign' && input) {
  console.log(lines(renderSignature(readTypedData(typedData(input)))).join('\n'));
} else if (mode === 'core' && input) {
  const [from, url = HYPEREVM_RPC] = rest;
  console.log(lines(renderCore(await readCore(provider(url), '0x3e7', input), 'HyperEVM', from)).join('\n'));
} else {
  console.error('usage: bun scripts/explain.ts sign <typed-data.json | fixture name>\n       bun scripts/explain.ts core <calldata> [from] [rpc-url]');
  process.exit(1);
}
