import { describe, expect, it } from '@jest/globals';
import { installSnap } from '@metamask/snaps-jest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { concat, encodeAbiParameters, encodeFunctionData, parseAbi, parseAbiParameters, toHex, type Hex } from 'viem';

import { CORE_WRITER, TOKEN_INFO } from '../src/corewriter';
import { readTypedData } from '../src/hyperliquid';
import { renderSignature } from '../src/hyperliquid-ui';
import { home } from './home';
import { lines } from './rpc';

type Fixture = { name: string; signer: Hex; typedData: Record<string, unknown> };
const { fixtures } = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'hyperliquid.json'), 'utf8')) as { fixtures: Fixture[] };
const fixture = (name: string) => fixtures.find((f) => f.name === name)!;

const FROM = '0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266';
const TO = '0x70997970c51812dc3a010c7d01b50e0d17dc79c8';
const NEUTRAL = ['Sapper describes Hyperliquid signature requests. It has nothing to add to this one.'];

async function sign(data: unknown, signatureMethod: 'eth_signTypedData_v4' | 'eth_signTypedData_v3' | 'eth_signTypedData' | 'personal_sign' = 'eth_signTypedData_v4') {
  const snap = await installSnap();
  const requests: { method: string; params?: unknown }[] = [];
  snap.mockJsonRpc(({ method, params }: { method: string; params?: unknown }) => {
    requests.push({ method, params });
    return undefined;
  });
  // The simulator coerces the request in place, so each call gets its own copy.
  const response = await snap.onSignature({ origin: 'https://app.hyperliquid.xyz', from: FROM, data: structuredClone(data) as never, signatureMethod });
  return { response, text: lines(response.getInterface().content), requests };
}

describe('signature insight', () => {
  it.each(fixtures.map((f) => [f.name, f] as const))('%s shows what the decoder reads', async (_, f) => {
    const { text, requests } = await sign(f.typedData);
    expect(text).toEqual(lines(renderSignature(readTypedData(f.typedData))));
    expect(text).not.toEqual(NEUTRAL);
    expect(requests).toEqual([]);
  });

  it('shows the agent approval app.hyperliquid.xyz asks for, with no severity', async () => {
    const { response, text } = await sign(fixture('approveAgent as app.hyperliquid.xyz builds it').typedData);
    expect(text.slice(0, 6)).toEqual([
      'Approve an API wallet',
      'This lets the address below sign actions for your Hyperliquid account.',
      `API wallet: ${TO}`,
      'Name: None',
      'Expires: 29 May 2027, 00:00 UTC',
      'Network: Hyperliquid mainnet',
    ]);
    // MetaMask 13.59 stores a severity but its confirmation screen does not act on it; the Snap sends none.
    expect(Object.keys((response.response as { result: object }).result)).toEqual(['content']);
  });

  it('reads eth_signTypedData_v3 the same way', async () => {
    const data = fixture('usdSend').typedData;
    expect((await sign(data, 'eth_signTypedData_v3')).text).toEqual((await sign(data)).text);
  });

  it('gives one neutral line for anything that is not Hyperliquid typed data', async () => {
    const permit = {
      domain: { name: 'USD Coin', version: '2', chainId: 42161, verifyingContract: '0xaf88d065e77c8cc2239327c5edb3a432268e5831' },
      types: {
        EIP712Domain: [
          { name: 'name', type: 'string' },
          { name: 'version', type: 'string' },
          { name: 'chainId', type: 'uint256' },
          { name: 'verifyingContract', type: 'address' },
        ],
        Permit: [
          { name: 'owner', type: 'address' },
          { name: 'spender', type: 'address' },
          { name: 'value', type: 'uint256' },
          { name: 'nonce', type: 'uint256' },
          { name: 'deadline', type: 'uint256' },
        ],
      },
      primaryType: 'Permit',
      message: { owner: FROM, spender: TO, value: '1', nonce: '0', deadline: '1' },
    };
    expect((await sign(permit)).text).toEqual(NEUTRAL);
    expect((await sign(toHex('Sign in to app.hyperliquid.xyz'), 'personal_sign')).text).toEqual(NEUTRAL);
    expect((await sign([{ type: 'string', name: 'message', value: 'hello' }], 'eth_signTypedData')).text).toEqual(NEUTRAL);
  });

  it('does not read a look-alike domain as Hyperliquid', async () => {
    const data = structuredClone(fixture('approveAgent as app.hyperliquid.xyz builds it').typedData) as { domain: Record<string, unknown> };
    data.domain.verifyingContract = TO;
    expect((await sign(data)).text).toEqual(NEUTRAL);
  });
});

const call = (id: number, types: string, values: readonly unknown[]) =>
  encodeFunctionData({
    abi: parseAbi(['function sendRawAction(bytes data)']),
    functionName: 'sendRawAction',
    args: [concat([toHex(1, { size: 1 }), toHex(id, { size: 3 }), encodeAbiParameters(parseAbiParameters(types), values as never)])],
  });

const usdc = encodeAbiParameters(
  parseAbiParameters('(string name, uint64[] spots, uint64 deployerTradingFeeShare, address deployer, address evmContract, uint8 szDecimals, uint8 weiDecimals, int8 evmExtraWeiDecimals)'),
  [{ name: 'USDC', spots: [0n], deployerTradingFeeShare: 0n, deployer: '0x0000000000000000000000000000000000000000', evmContract: TO, szDecimals: 8, weiDecimals: 8, evmExtraWeiDecimals: 0 }],
);

async function transact(chainId: string, to: string, data: string, tokenInfo: 'answers' | 'fails' = 'answers') {
  const snap = await installSnap();
  const requests: { method: string; params?: unknown }[] = [];
  snap.mockJsonRpc(({ method, params }: { method: string; params?: unknown }) => {
    requests.push({ method, params });
    if (method !== 'eth_call') return undefined;
    const [{ to: target, data: input }] = params as [{ to: string; data: string }];
    if (target.toLowerCase() !== TOKEN_INFO || tokenInfo === 'fails') throw new Error('execution reverted');
    expect(input).toBe(`0x${'0'.repeat(64)}`);
    return usdc;
  });
  const response = await snap.onTransaction({ chainId, from: FROM, to: to as Hex, data: data as Hex, value: '0x0' });
  return { text: lines(response.getInterface().content), requests };
}

describe('CoreWriter transaction insight', () => {
  const spotSend = call(6, 'address, uint64, uint64', [TO, 0n, 50_000_000n]);

  it('decodes a spot send on HyperEVM and names the token from HyperCore', async () => {
    const { text, requests } = await transact('eip155:999', CORE_WRITER, spotSend);
    expect(text).toEqual([
      'Spot send',
      'This transaction requests a spot token transfer on HyperCore to the address below.',
      `For account: ${FROM}`,
      `To: ${TO}`,
      'Token: USDC, index 0',
      'Amount: 0.5 USDC',
      'Network: HyperEVM',
      "Decoded on your device from the transaction data. Sapper cannot tell what HyperCore will do with it. Hyperliquid's docs",
    ]);
    expect(requests.map((r) => r.method)).toEqual(expect.arrayContaining(['eth_chainId', 'wallet_switchEthereumChain', 'eth_call']));
    expect(requests).toContainEqual({ method: 'wallet_switchEthereumChain', params: [{ chainId: '0x3e7' }] });
    expect(requests).toContainEqual({ method: 'eth_call', params: [{ to: TOKEN_INFO, data: `0x${'0'.repeat(64)}` }, 'latest'] });
  });

  it('decodes on the HyperEVM testnet', async () => {
    const { text, requests } = await transact('eip155:998', CORE_WRITER, spotSend);
    expect(text).toContain('Network: HyperEVM testnet');
    expect(requests).toContainEqual({ method: 'wallet_switchEthereumChain', params: [{ chainId: '0x3e6' }] });
  });

  it('shows raw units when the token info read fails', async () => {
    const { text } = await transact('eip155:999', CORE_WRITER, spotSend, 'fails');
    expect(text).toEqual(expect.arrayContaining(['Token: Index 0', 'Amount: 50,000,000 in raw units']));
  });

  it('decodes an API wallet added through CoreWriter without reading anything', async () => {
    const { text, requests } = await transact('eip155:999', CORE_WRITER, call(9, 'address, string', [TO, 'keeper']));
    expect(text.slice(0, 5)).toEqual([
      'Add an API wallet',
      'This lets the address below sign actions for the sending account on HyperCore.',
      `For account: ${FROM}`,
      `API wallet: ${TO}`,
      'Name: keeper',
    ]);
    expect(requests).toEqual([]);
  });

  it('shows one line for an unknown action and for truncated data', async () => {
    expect((await transact('eip155:999', CORE_WRITER, call(14, 'uint64', [1n]))).text).toEqual([
      "This transaction sends HyperCore action 14, which is not in Hyperliquid's published action list. Sapper shows nothing more.",
    ]);
    const { text, requests } = await transact('eip155:999', CORE_WRITER, spotSend.slice(0, -2));
    expect(text).toEqual([
      "This transaction calls Hyperliquid's CoreWriter contract, but its data does not match the published action encoding, so Sapper shows nothing more.",
    ]);
    expect(requests).toEqual([]);
  });

  it('decodes nothing for another contract on HyperEVM, or for the same address on another chain', async () => {
    for (const [chainId, to] of [
      ['eip155:999', TO],
      ['eip155:1', CORE_WRITER],
    ] as const) {
      const { text, requests } = await transact(chainId, to, spotSend);
      expect(text).toEqual([`This Snap reads Sapper's contracts on ${home.network}. This transaction is on another network, so there is nothing to show.`]);
      expect(requests).toEqual([]);
    }
  });
});
