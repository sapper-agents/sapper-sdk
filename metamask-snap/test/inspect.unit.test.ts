import { describe, expect, it } from '@jest/globals';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { HOME } from '../src/deployment';

const ADDRESS = '0x5fbdb2315678afecb367f032d93f642f64180aa3';

async function run(args: string[]) {
  const child = spawn('bun', ['scripts/inspect.ts', ...args], { cwd: `${__dirname}/..` });
  let stderr = '';
  child.stderr.on('data', (c) => (stderr += c));
  const code = await new Promise<number | null>((ok) => child.on('close', ok));
  return { code, stderr: stderr.trim() };
}

// `npm run inspect` as a clone runs it, with an RPC that serves chain 1 under a URL that carries a key.
async function inspectWith(rpc: (port: number) => string) {
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: JSON.parse(body).id, result: '0x1' })));
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  try {
    return await run([ADDRESS, rpc((server.address() as AddressInfo).port)]);
  } finally {
    server.close();
  }
}

describe('npm run inspect', () => {
  it('prints the usage without an address, and says when the address is not one', async () => {
    expect(await run([])).toEqual({ code: 1, stderr: 'Usage: npm run inspect -- <address> [rpc-url]' });
    expect(await run(['0x123'])).toEqual({ code: 1, stderr: '0x123 is not an address: it needs 0x and 40 hex characters.' });
  }, 30_000);

  it('names a wrong chain or a dead RPC in its own terms, never MetaMask, and never repeats the URL', async () => {
    const wrong = await inspectWith((port) => `http://127.0.0.1:${port}/v2/SECRETRPCKEY444`);
    expect(wrong.code).toBe(1);
    expect(wrong.stderr).toMatch(new RegExp(`^http://127\\.0\\.0\\.1:\\d+ serves chain 1, not ${HOME.network} \\(chain ${HOME.chainId}\\)\\. Give an RPC endpoint for ${HOME.network}, or leave it out to use `));
    const dead = await inspectWith(() => 'http://127.0.0.1:1/v2/SECRETRPCKEY444');
    expect(dead).toEqual({ code: 1, stderr: `Could not read ${HOME.network} through http://127.0.0.1:1, so there is nothing to show.` });
    for (const r of [wrong, dead]) {
      expect(r.stderr).not.toMatch(/MetaMask|SECRETRPCKEY444/u);
    }
  }, 30_000);
});
