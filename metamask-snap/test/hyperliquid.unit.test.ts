import { describe, expect, it } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { recoverTypedDataAddress, type Hex } from 'viem';

import { readTypedData, type Reading } from '../src/hyperliquid';
import { renderSignature } from '../src/hyperliquid-ui';
import { lines, links } from './rpc';

type TypedData = { domain: Record<string, unknown>; types: Record<string, { name: string; type: string }[]>; primaryType: string; message: Record<string, unknown> };
type Fixture = { name: string; source: string; signer: string; typedData: TypedData; signature: Hex };

const FIXTURES = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'hyperliquid.json'), 'utf8')) as { sdk: { commit: string }; fixtures: Fixture[] };
const fixture = (name: string) => structuredClone(FIXTURES.fixtures.find((f) => f.name === name)!.typedData);

const DESTINATION = '0x70997970c51812dc3a010c7d01b50e0d17dc79c8';
const VALIDATOR = '0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc';
const BUILDER = '0x90f79bf6eb2c4f870365e785982e1f101e93b906';
const SUB_ACCOUNT = '0x15d34aaf54267db7d7c367839aaf71a00a2c6a65';
const MULTI_SIG_USER = '0x9965507d1a55bcc2695c58ba16fb37d819b0a4dc';
const SIGNER = '0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266';
const TRADING_USER = '0x23618e81e3f5cdf7f54c3d65f7fbc0abf5b21e8f';
const NOW = 1_795_996_800_000;
const DAY = 86_400_000;

const mainnet = (action: object): Reading => ({ kind: 'action', network: 'Mainnet', multiSig: null, action } as Reading);

// What each payload the SDK produced must read as.
const EXPECTED: Record<string, Reading> = {
  'approveAgent unnamed': mainnet({ type: 'approveAgent', agent: DESTINATION, name: null, expires: null }),
  'approveAgent named': { kind: 'action', network: 'Testnet', multiSig: null, action: { type: 'approveAgent', agent: DESTINATION, name: 'market maker', expires: null } },
  'approveAgent named with expiry': mainnet({ type: 'approveAgent', agent: DESTINATION, name: 'sapper bot', expires: NOW + 90 * DAY }),
  'approveAgent unnamed with expiry': mainnet({ type: 'approveAgent', agent: DESTINATION, name: null, expires: NOW + 30 * DAY }),
  'approveAgent as app.hyperliquid.xyz builds it': mainnet({ type: 'approveAgent', agent: DESTINATION, name: null, expires: NOW + 180 * DAY }),
  approveBuilderFee: mainnet({ type: 'approveBuilderFee', builder: BUILDER, maxFeeRate: '0.1%' }),
  usdSend: mainnet({ type: 'usdSend', destination: DESTINATION, amount: '1250.5' }),
  spotSend: mainnet({ type: 'spotSend', destination: DESTINATION, token: { name: 'PURR', id: '0xc1fb593aeffbeb02f85e0308e9956a90' }, amount: '0.1' }),
  withdraw: mainnet({ type: 'withdraw', destination: DESTINATION, amount: '100.0' }),
  'usdClassTransfer to perps': mainnet({ type: 'usdClassTransfer', amount: '25.0', toPerp: true, subAccount: null }),
  'usdClassTransfer to spot from a sub-account': mainnet({ type: 'usdClassTransfer', amount: '7.25', toPerp: false, subAccount: SUB_ACCOUNT }),
  'sendAsset perps to spot': mainnet({
    type: 'sendAsset', destination: DESTINATION, from: { kind: 'perps' }, to: { kind: 'spot' }, token: { name: 'USDC', id: null }, amount: '10.0', subAccount: null,
  }),
  'sendAsset from a sub-account to a named dex': mainnet({
    type: 'sendAsset', destination: DESTINATION, from: { kind: 'spot' }, to: { kind: 'named', name: 'xyz' }, token: { name: 'USDC', id: null }, amount: '3.0', subAccount: SUB_ACCOUNT,
  }),
  userDexAbstraction: mainnet({ type: 'userDexAbstraction', user: SIGNER, enabled: true }),
  userSetAbstraction: mainnet({ type: 'userSetAbstraction', user: SIGNER, mode: 'portfolioMargin' }),
  tokenDelegate: mainnet({ type: 'tokenDelegate', validator: VALIDATOR, wei: 250_000_000n, undelegate: false }),
  'tokenDelegate undelegate': mainnet({ type: 'tokenDelegate', validator: VALIDATOR, wei: 100_000_000n, undelegate: true }),
  cDeposit: mainnet({ type: 'cDeposit', wei: 1_500_000_000n }),
  cWithdraw: mainnet({ type: 'cWithdraw', wei: 50_000_000n }),
  convertToMultiSigUser: mainnet({
    type: 'convertToMultiSigUser',
    signers: { users: ['0x14dc79964da2c08b23698b3d3cc7ca32193d9955', '0x976ea74026e726554db657fa54763abd0c3a0aa9', SIGNER], threshold: 2 },
  }),
  'convertToMultiSigUser back to a normal account': {
    kind: 'action', network: 'Mainnet', multiSig: { account: MULTI_SIG_USER, sender: SIGNER }, action: { type: 'convertToMultiSigUser', signers: null },
  },
  multiSig: mainnet({ type: 'sendMultiSig', hash: '0x2ce4e3092b9187c11eb7b005d087a1825264ddd4d3e5f61b870cd745b073bb64' }),
  'sendAsset signed for a multi-sig account': {
    kind: 'action',
    network: 'Mainnet',
    multiSig: { account: MULTI_SIG_USER, sender: SIGNER },
    action: { type: 'sendAsset', destination: DESTINATION, from: { kind: 'perps' }, to: { kind: 'perps' }, token: { name: 'USDC', id: null }, amount: '100.0', subAccount: null },
  },
  sendToEvmWithData: mainnet({
    type: 'sendToEvmWithData', token: { name: 'USDC', id: null }, amount: '40', from: { kind: 'spot' }, recipient: DESTINATION, encoding: 'hex', chainId: 3, gasLimit: 200_000n, dataBytes: 0,
  }),
  'linkStakingUser request': mainnet({ type: 'linkStakingUser', user: VALIDATOR, finalize: false }),
  'linkStakingUser finalize': mainnet({ type: 'linkStakingUser', user: TRADING_USER, finalize: true }),
  stakingLinkDisableTradingUser: mainnet({ type: 'stakingLinkDisableTradingUser', tradingUser: TRADING_USER }),
  order: { kind: 'exchange', network: 'Mainnet' },
  'cancel on testnet': { kind: 'exchange', network: 'Testnet' },
};

describe('the Hyperliquid fixtures', () => {
  it('come from the pinned SDK commit, one per case', () => {
    expect(FIXTURES.sdk.commit).toBe('4e436273ab1bec32ca9cd78918f203daaf4fc0a5');
    expect(FIXTURES.fixtures.map((f) => f.name).sort()).toEqual(Object.keys(EXPECTED).sort());
  });

  it.each(FIXTURES.fixtures.map((f) => [f.name, f] as const))('%s hashes to what the SDK signed', async (_, f) => {
    const signer = await recoverTypedDataAddress({ ...f.typedData, signature: f.signature } as Parameters<typeof recoverTypedDataAddress>[0]);
    expect(signer.toLowerCase()).toBe(f.signer);
  });

  it('cover every primary type the Snap describes', () => {
    const covered = new Set(FIXTURES.fixtures.map((f) => f.typedData.primaryType));
    for (const name of [
      'ApproveAgent', 'ApproveBuilderFee', 'UsdSend', 'SpotSend', 'Withdraw', 'UsdClassTransfer', 'SendAsset', 'UserDexAbstraction',
      'UserSetAbstraction', 'TokenDelegate', 'CDeposit', 'CWithdraw', 'ConvertToMultiSigUser', 'SendMultiSig', 'SendToEvmWithData',
      'LinkStakingUser', 'StakingLinkDisableTradingUser',
    ]) {
      expect(covered.has(`HyperliquidTransaction:${name}`)).toBe(true);
    }
    expect(covered.has('Agent')).toBe(true);
  });
});

describe('reading Hyperliquid typed data', () => {
  it.each(Object.entries(EXPECTED))('%s', (name, reading) => {
    expect(readTypedData(fixture(name))).toEqual(reading);
  });

  it('reads the JSON string a v4 request carries', () => {
    expect(readTypedData(JSON.stringify(fixture('approveBuilderFee')))).toEqual(EXPECTED.approveBuilderFee);
  });

  it('takes the network from the signed hyperliquidChain field, whatever chain the wallet signs on', () => {
    const data = fixture('usdSend');
    data.domain.chainId = '0xa4b1';
    expect(readTypedData(data)).toEqual(EXPECTED.usdSend);
    data.message.signatureChainId = '0x1';
    expect(readTypedData(data)).toEqual(EXPECTED.usdSend);
  });
});

describe('a look-alike request', () => {
  const lookAlikes: [string, (d: TypedData) => void][] = [
    ['another domain name', (d) => (d.domain.name = 'HyperliquidSignTransaction2')],
    ['another version', (d) => (d.domain.version = '2')],
    ['a verifying contract', (d) => (d.domain.verifyingContract = SIGNER)],
    ['a salt', (d) => (d.domain.salt = `0x${'11'.repeat(32)}`)],
    ['no declared domain type', (d) => delete (d.types as Record<string, unknown>).EIP712Domain],
    ['domain fields in another order', (d) => d.types.EIP712Domain!.reverse()],
    ['a domain type that drops the verifying contract', (d) => d.types.EIP712Domain!.pop()],
    ['no domain', (d) => delete (d as Partial<TypedData>).domain],
  ];

  it.each(lookAlikes)('with %s is not read as Hyperliquid', (_, change) => {
    for (const name of ['approveAgent unnamed', 'usdSend', 'order', 'stakingLinkDisableTradingUser']) {
      const data = fixture(name);
      change(data);
      expect(readTypedData(data)).toEqual({ kind: 'other' });
    }
  });

  it('under the Exchange name is not read as a user-signed action', () => {
    const data = fixture('approveAgent unnamed');
    data.domain.name = 'Exchange';
    expect(readTypedData(data)).toEqual({ kind: 'unknown', primaryType: 'HyperliquidTransaction:ApproveAgent' });
  });

  it('renders as one neutral line', () => {
    const data = fixture('approveAgent unnamed');
    data.domain.name = 'Hyperliquid';
    expect(lines(renderSignature(readTypedData(data)))).toEqual(['Sapper describes Hyperliquid signature requests. It has nothing to add to this one.']);
  });

  it('with no typed data at all is not Hyperliquid', () => {
    for (const data of [null, 42, 'not json', [], '{"domain":{}}', 'x'.repeat(70_000)]) expect(readTypedData(data)).toEqual({ kind: 'other' });
  });
});

describe('a malformed or partial Hyperliquid request', () => {
  const cases: [string, string, (d: TypedData) => void][] = [
    ['no network', 'usdSend', (d) => delete d.message.hyperliquidChain],
    ['an unknown network', 'usdSend', (d) => (d.message.hyperliquidChain = 'Devnet')],
    ['no agent address', 'approveAgent named', (d) => delete d.message.agentAddress],
    ['an agent address that is not one', 'approveAgent named', (d) => (d.message.agentAddress = '0x1234')],
    ['an extra declared field', 'usdSend', (d) => d.types[d.primaryType]!.push({ name: 'memo', type: 'string' })],
    ['a missing declared field', 'withdraw', (d) => d.types[d.primaryType]!.splice(1, 1)],
    ['a field declared with another type', 'approveAgent named', (d) => (d.types[d.primaryType]![1]!.type = 'string')],
    ['declared fields in another order', 'usdSend', (d) => d.types[d.primaryType]!.reverse()],
    ['no declaration for its primary type', 'usdSend', (d) => delete d.types[d.primaryType]],
    ['a boolean written as text', 'usdClassTransfer to perps', (d) => (d.message.toPerp = 'true')],
    ['an amount in scientific notation', 'usdSend', (d) => (d.message.amount = '1e-05')],
    ['a negative amount', 'withdraw', (d) => (d.message.amount = '-100')],
    ['a token with a short id', 'spotSend', (d) => (d.message.token = 'PURR:0xc1fb')],
    ['a sub-account that is not an address', 'usdClassTransfer to spot from a sub-account', (d) => (d.message.amount = '7.25 subaccount:me')],
    ['signers that are not JSON', 'convertToMultiSigUser', (d) => (d.message.signers = '{authorizedUsers')],
    ['a threshold above the signers', 'convertToMultiSigUser', (d) => (d.message.signers = JSON.stringify({ authorizedUsers: [SIGNER], threshold: 2 }))],
    ['eleven signers', 'convertToMultiSigUser', (d) => (d.message.signers = JSON.stringify({ authorizedUsers: Array(11).fill(SIGNER), threshold: 1 }))],
    ['a fee rate without a percent sign', 'approveBuilderFee', (d) => (d.message.maxFeeRate = '0.1')],
    ['a wei above uint64', 'cDeposit', (d) => (d.message.wei = (2n ** 64n).toString())],
    ['a fractional wei', 'tokenDelegate', (d) => (d.message.wei = 1.5)],
    ['a hex recipient that is not an address', 'sendToEvmWithData', (d) => (d.message.destinationRecipient = 'abc')],
    ['an unknown address encoding', 'sendToEvmWithData', (d) => (d.message.addressEncoding = 'bech32')],
    ['a multi-sig request without its outer signer', 'sendAsset signed for a multi-sig account', (d) => delete d.message.outerSigner],
    ['an unknown abstraction', 'userSetAbstraction', (d) => (d.message.abstraction = 'everything')],
    ['an exchange action with an unknown source', 'order', (d) => (d.message.source = 'c')],
    ['an exchange action with a short hash', 'order', (d) => (d.message.connectionId = '0x1234')],
    ['an exchange action with other declared fields', 'order', (d) => (d.types.Agent![1]!.type = 'bytes')],
    ['a message that is not an object', 'usdSend', (d) => (d.message = 'send' as never)],
  ];

  it.each(cases)('with %s shows one line and nothing more', (_, name, change) => {
    const data = fixture(name);
    change(data);
    const reading = readTypedData(data);
    expect(reading).toEqual({ kind: 'unreadable' });
    expect(lines(renderSignature(reading))).toEqual([
      'This is a Hyperliquid signature request, but a field Sapper needs is missing or malformed, so it shows nothing more.',
    ]);
  });

  it('with oversized strings shows nothing from them', () => {
    const oversized: [string, string, string][] = [
      ['approveAgent named', 'agentName', 'a'.repeat(10_000)],
      ['usdSend', 'amount', '9'.repeat(100)],
      ['spotSend', 'token', `${'P'.repeat(500)}:0xc1fb593aeffbeb02f85e0308e9956a90`],
      ['sendAsset from a sub-account to a named dex', 'destinationDex', 'x'.repeat(5_000)],
      ['convertToMultiSigUser', 'signers', `{"authorizedUsers": [${'"a",'.repeat(2_000)}], "threshold": 1}`],
      ['sendToEvmWithData', 'data', `0x${'ab'.repeat(10_000)}`],
    ];
    for (const [name, field, value] of oversized) {
      const data = fixture(name);
      data.message[field] = value;
      expect([field, readTypedData(data)]).toEqual([field, { kind: 'unreadable' }]);
    }
    const long = fixture('usdSend');
    long.types[`HyperliquidTransaction:${'X'.repeat(1_000)}`] = long.types[long.primaryType]!;
    long.primaryType = `HyperliquidTransaction:${'X'.repeat(1_000)}`;
    expect(readTypedData(long)).toEqual({ kind: 'unreadable' });
  });
});

describe('an unknown Hyperliquid request', () => {
  it('names its primary type in one line', () => {
    for (const primaryType of ['HyperliquidTransaction:FutureAction', 'Hyperliquid:AcceptTerms']) {
      const data = fixture('usdSend');
      data.types[primaryType] = data.types[data.primaryType]!;
      data.primaryType = primaryType;
      const reading = readTypedData(data);
      expect(reading).toEqual({ kind: 'unknown', primaryType });
      expect(lines(renderSignature(reading))).toEqual([
        `This is a Hyperliquid signature request of a kind Sapper has no description for: ${primaryType}.`,
      ]);
    }
  });

  it('under the Exchange domain is any primary type but Agent', () => {
    const data = fixture('order');
    data.types.Order = data.types.Agent!;
    data.primaryType = 'Order';
    expect(readTypedData(data)).toEqual({ kind: 'unknown', primaryType: 'Order' });
  });
});

describe('an agent name', () => {
  const named = (agentName: string) => {
    const data = fixture('approveAgent named');
    data.message.agentName = agentName;
    return readTypedData(data);
  };

  it('keeps a valid_until that is not a number as part of the name', () => {
    expect(named('bot valid_until soon')).toMatchObject({ action: { name: 'bot valid_until soon', expires: null } });
  });

  it('shows control and direction characters as replacement characters', () => {
    expect(named('pay‮root\u0007')).toMatchObject({ action: { name: 'pay�root�' } });
  });
});

describe('the signature panel', () => {
  const panel = (name: string) => lines(renderSignature(readTypedData(fixture(name))));

  it('says what an agent approval from app.hyperliquid.xyz lets the agent do', () => {
    expect(panel('approveAgent as app.hyperliquid.xyz builds it')).toEqual([
      'Approve an API wallet',
      'This lets the address below sign actions for your Hyperliquid account.',
      `API wallet: ${DESTINATION}`,
      'Name: None',
      'Expires: 29 May 2027, 00:00 UTC',
      'Network: Hyperliquid mainnet',
      "What Hyperliquid's docs say",
      "An API wallet signs on behalf of the account that approves it and any of that account's sub-accounts.",
      'Approving a builder fee needs the main wallet. An API wallet cannot sign it.',
      "Approving it removes the account's current unnamed API wallet, if there is one.",
      "Decoded on your device from the request itself. Hyperliquid's docs",
    ]);
  });

  it('names a named agent and the one it replaces', () => {
    const lines_ = panel('approveAgent named with expiry');
    expect(lines_).toContain('Name: sapper bot');
    expect(lines_).toContain('Expires: 28 Feb 2027, 00:00 UTC');
    expect(lines_).toContain('Approving it removes any API wallet already named "sapper bot".');
    expect(panel('approveAgent named')).toContain('Expires: Not set in this request');
    expect(panel('approveAgent named')).toContain('Network: Hyperliquid testnet');
  });

  it('says who signs for a multi-sig account', () => {
    expect(panel('sendAsset signed for a multi-sig account').slice(-4)).toEqual([
      `Multi-sig account: ${MULTI_SIG_USER}`,
      `Sent by: ${SIGNER}`,
      "You are signing as one of this account's authorized users.",
      "Decoded on your device from the request itself. Hyperliquid's docs",
    ]);
  });

  it('carries the docs on staking links', () => {
    expect(panel('linkStakingUser request')).toEqual(
      expect.arrayContaining([
        'Link a staking account',
        `Staking account: ${VALIDATOR}`,
        'A link is permanent.',
        'Once linked, the staking account can move all funds from the trading account to itself in one irreversible transaction.',
      ]),
    );
  });

  it('says an exchange action is a hash it cannot read', () => {
    expect(panel('order').slice(0, 3)).toEqual([
      'Hyperliquid exchange action',
      'This signs an exchange action, such as an order or a cancel. Its contents are a hash, so Sapper cannot read what it does.',
      'Network: Hyperliquid mainnet',
    ]);
  });

  it('links each panel to Hyperliquid and gives no verdict or advice', () => {
    for (const { name } of FIXTURES.fixtures) {
      const node = renderSignature(readTypedData(fixture(name)));
      expect(links(node).every((href) => href.startsWith('https://hyperliquid.gitbook.io/hyperliquid-docs/'))).toBe(true);
      expect(lines(node).join(' ')).not.toMatch(/\b(safe|unsafe|scam|verified|trusted|risk-free|recommend|should|don't sign|do not sign)\b/iu);
    }
  });
});
