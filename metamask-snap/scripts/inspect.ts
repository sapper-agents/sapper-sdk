// Prints what this build of the Snap would show for a contract on its home chain, read live through
// that chain's public RPC.
// bun scripts/inspect.ts <address> [rpc-url]
import { HOME } from '../src/deployment';
import { HOME_CHAIN, inspect } from '../src/insight';
import { render } from '../src/ui';
import { lines } from '../test/rpc';

const [address, url = HOME.rpc] = process.argv.slice(2);
if (!address || !/^0x[0-9a-fA-F]{40}$/u.test(address)) {
  console.error('usage: bun scripts/inspect.ts <address> [rpc-url]');
  process.exit(1);
}

const provider = {
  async request({ method, params = [] }: { method: string; params?: unknown[] }) {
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

const insight = await inspect(provider, HOME_CHAIN, address);
console.log(lines(render(insight)).join('\n'));
