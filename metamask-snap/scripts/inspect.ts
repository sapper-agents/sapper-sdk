// Prints what this build of the Snap would show for a contract on its home chain, read live through
// that chain's public RPC, or the one given.
// npm run inspect -- <address> [rpc-url]
import { HOME } from '../src/deployment';
import { HOME_CHAIN, inspect } from '../src/insight';
import { render } from '../src/ui';
import { lines } from '../test/rpc';

const [address, url = HOME.rpc] = process.argv.slice(2);
if (!address) {
  console.error('Usage: npm run inspect -- <address> [rpc-url]');
  process.exit(1);
}
if (!/^0x[0-9a-fA-F]{40}$/u.test(address)) {
  console.error(`${address} is not an address: it needs 0x and 40 hex characters.`);
  process.exit(1);
}
// Scheme, host and port only: an RPC URL often carries a provider key.
const where = URL.canParse(url) ? new URL(url).origin : 'the RPC given';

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

// The Snap reads through MetaMask's connection and switches it to the home chain. Here there is only the RPC, so a
// wrong chain or a failed read is told in its terms.
const served = await provider.request({ method: 'eth_chainId' }).catch(() => null);
if (served === null) {
  console.error(`Could not read ${HOME.network} through ${where}, so there is nothing to show.`);
  process.exit(1);
}
if (served !== HOME.chainIdHex) {
  console.error(`${where} serves chain ${Number(served)}, not ${HOME.network} (chain ${HOME.chainId}). Give an RPC endpoint for ${HOME.network}, or leave it out to use ${HOME.rpc}.`);
  process.exit(1);
}

const insight = await inspect(provider, HOME_CHAIN, address);
if (insight.kind === 'unreachable') {
  console.error(`Could not read Sapper's contracts on ${HOME.network} through ${where}, so there is nothing to show.`);
  process.exit(1);
}
console.log(lines(render(insight)).join('\n'));
