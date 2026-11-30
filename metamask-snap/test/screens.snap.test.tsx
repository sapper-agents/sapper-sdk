// Saves the UI trees the Snap returns, and their text, for scripts/screenshots.mjs. Runs only when
// SNAP_UI_DIR is set: watch panels go to <dir>/watch, Hyperliquid panels to <dir>/hyperliquid.
import { describe, it } from '@jest/globals';
import { installSnap } from '@metamask/snaps-jest';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { concat, encodeAbiParameters, encodeFunctionData, parseAbi, parseAbiParameters, toHex, type Hex } from 'viem';

import { CORE_WRITER, TOKEN_INFO } from '../src/corewriter';
import { chainId, home } from './home';
import { forwardTo, lines } from './rpc';
import { readStack } from './stack';

const dir = process.env.SNAP_UI_DIR;
const stack = readStack();
const HOME_CHAIN = `eip155:${chainId}`;

function save(group: string, name: string, screen: Record<string, unknown> & { content: unknown }) {
  const out = join(dir!, group);
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, `${name}.json`), JSON.stringify(screen, null, 2));
  writeFileSync(join(out, `${name}.txt`), `${lines(screen.content).join('\n')}\n`);
}

const cases: [string, `0x${string}`, string][] = [
  ['watched', stack.watched, HOME_CHAIN],
  ['empty-pot', stack.emptyPot, HOME_CHAIN],
  ['not-watched', stack.unwatched, HOME_CHAIN],
  ['opted-out', stack.optedOut, HOME_CHAIN],
  ['other-network', stack.watched, 'eip155:1'],
];

type Fixture = { name: string; signer: Hex; typedData: { domain: { chainId: number } } };
const { fixtures } = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'hyperliquid.json'), 'utf8')) as { fixtures: Fixture[] };
const signatures: [string, string][] = [
  ['approve-agent', 'approveAgent as app.hyperliquid.xyz builds it'],
  ['approve-agent-named', 'approveAgent named with expiry'],
  ['builder-fee', 'approveBuilderFee'],
  ['spot-send', 'spotSend'],
  ['staking-link', 'linkStakingUser request'],
  ['multi-sig', 'sendAsset signed for a multi-sig account'],
  ['exchange-action', 'order'],
];

const coreCall = (id: number, types: string, values: readonly unknown[]) =>
  encodeFunctionData({
    abi: parseAbi(['function sendRawAction(bytes data)']),
    functionName: 'sendRawAction',
    args: [concat([toHex(1, { size: 1 }), toHex(id, { size: 3 }), encodeAbiParameters(parseAbiParameters(types), values as never)])],
  });
const RECIPIENT = '0x70997970c51812dc3a010c7d01b50e0d17dc79c8';
const usdc = encodeAbiParameters(
  parseAbiParameters('(string name, uint64[] spots, uint64 deployerTradingFeeShare, address deployer, address evmContract, uint8 szDecimals, uint8 weiDecimals, int8 evmExtraWeiDecimals)'),
  [{ name: 'USDC', spots: [0n], deployerTradingFeeShare: 0n, deployer: '0x0000000000000000000000000000000000000000', evmContract: RECIPIENT, szDecimals: 8, weiDecimals: 8, evmExtraWeiDecimals: 0 }],
);
const transactions: [string, Hex][] = [
  ['corewriter-spot-send', coreCall(6, 'address, uint64, uint64', [RECIPIENT, 0n, 250_000_000n])],
  ['corewriter-api-wallet', coreCall(9, 'address, string', [RECIPIENT, 'vault keeper'])],
];

(dir ? describe : describe.skip)('insight screens', () => {
  it.each(cases)('%s', async (name, to, on) => {
    const snap = await installSnap();
    snap.mockJsonRpc(forwardTo(stack.url) as Parameters<typeof snap.mockJsonRpc>[0]);
    const response = await snap.onTransaction({ chainId: on, to, from: stack.client, data: '0x', value: '0x0' });
    save('watch', name, { kind: 'transaction', to, network: on === HOME_CHAIN ? home.network : 'Ethereum', home, content: response.getInterface().content });
  });

  it.each(signatures)('%s', async (name, fixture) => {
    const { signer, typedData } = fixtures.find((f) => f.name === fixture)!;
    const snap = await installSnap();
    const response = await snap.onSignature({ origin: 'https://app.hyperliquid.xyz', from: signer, data: typedData, signatureMethod: 'eth_signTypedData_v4' });
    const network = typedData.domain.chainId === 42161 ? 'Arbitrum One' : typedData.domain.chainId === 1337 ? 'Chain 1337' : 'Arbitrum Sepolia';
    save('hyperliquid', name, { kind: 'signature', from: signer, network, origin: 'app.hyperliquid.xyz', content: response.getInterface().content });
  });

  it.each(transactions)('%s', async (name, data) => {
    const snap = await installSnap();
    snap.mockJsonRpc(({ method, params }: { method: string; params?: unknown }) => {
      if (method !== 'eth_call') return undefined;
      return (params as [{ to: string }])[0].to.toLowerCase() === TOKEN_INFO ? usdc : undefined;
    });
    const response = await snap.onTransaction({ chainId: 'eip155:999', to: CORE_WRITER, from: stack.client, data, value: '0x0' });
    save('hyperliquid', name, { kind: 'transaction', to: CORE_WRITER, network: 'HyperEVM', content: response.getInterface().content });
  });
});
