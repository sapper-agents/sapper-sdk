import { describe, expect, it } from '@jest/globals';
import { concat, encodeAbiParameters, encodeFunctionData, parseAbi, parseAbiParameters, toFunctionSelector, toHex, type Hex } from 'viem';

import { decodeCoreWriter, decodeTokenInfo, SEND_RAW_ACTION } from '../src/corewriter';
import { renderCore } from '../src/hyperliquid-ui';
import { lines } from './rpc';

// CoreWriter.sol and the action table as Hyperliquid's docs publish them
// (for-developers/hyperevm/interacting-with-hypercore, read 2026-11-30).
const CORE_WRITER = parseAbi(['function sendRawAction(bytes data)']);
const raw = (version: number, id: number, payload: Hex) => concat([toHex(version, { size: 1 }), toHex(id, { size: 3 }), payload]);
const call = (bytes: Hex) => encodeFunctionData({ abi: CORE_WRITER, functionName: 'sendRawAction', args: [bytes] });
const action = (id: number, types: string, values: readonly unknown[]) => call(raw(1, id, encodeAbiParameters(parseAbiParameters(types), values as never)));

const TO = '0x70997970c51812dc3a010c7d01b50e0d17dc79c8';
const SUB = '0x15d34aaf54267db7d7c367839aaf71a00a2c6a65';
const SPOT = 2 ** 32 - 1;
const FROM = '0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266';

// One row per documented action: id, the docs' Solidity types, values, and the decoded action.
const DOCUMENTED: [string, number, string, readonly unknown[], object][] = [
  [
    'limit order',
    1,
    'uint32, bool, uint64, uint64, bool, uint8, uint128',
    [3, true, 180_050_000_000n, 20_000_000n, false, 2, 0n],
    { type: 'limitOrder', asset: 3, isBuy: true, limitPx: 180_050_000_000n, sz: 20_000_000n, reduceOnly: false, tif: 'Gtc', cloid: 0n },
  ],
  ['vault transfer', 2, 'address, bool, uint64', [TO, true, 5_000_000n], { type: 'vaultTransfer', vault: TO, isDeposit: true, usd: 5_000_000n }],
  ['token delegate', 3, 'address, uint64, bool', [TO, 250_000_000n, false], { type: 'tokenDelegate', validator: TO, wei: 250_000_000n, undelegate: false }],
  ['staking deposit', 4, 'uint64', [100_000_000n], { type: 'stakingDeposit', wei: 100_000_000n }],
  ['staking withdraw', 5, 'uint64', [50_000_000n], { type: 'stakingWithdraw', wei: 50_000_000n }],
  ['spot send', 6, 'address, uint64, uint64', [TO, 0n, 50_000_000n], { type: 'spotSend', destination: TO, token: 0n, wei: 50_000_000n }],
  ['USD class transfer', 7, 'uint64, bool', [1_000_000n, true], { type: 'usdClassTransfer', ntl: 1_000_000n, toPerp: true }],
  ['finalize EVM contract', 8, 'uint64, uint8, uint64', [200n, 1, 7n], { type: 'finalizeEvmContract', token: 200n, variant: 'Create', createNonce: 7n }],
  ['add API wallet', 9, 'address, string', [TO, 'vault keeper'], { type: 'addApiWallet', wallet: TO, name: 'vault keeper' }],
  ['cancel order by oid', 10, 'uint32, uint64', [3, 912_345n], { type: 'cancelByOid', asset: 3, oid: 912_345n }],
  ['cancel order by cloid', 11, 'uint32, uint128', [3, 0xabcn], { type: 'cancelByCloid', asset: 3, cloid: 0xabcn }],
  ['approve builder fee', 12, 'uint64, address', [10n, TO], { type: 'approveBuilderFee', maxFeeRate: 10n, builder: TO }],
  [
    'send asset',
    13,
    'address, address, uint32, uint32, uint64, uint64',
    [TO, SUB, 0, SPOT, 0n, 12_500_000n],
    { type: 'sendAsset', destination: TO, subAccount: SUB, sourceDex: 0, destinationDex: 'spot', token: 0n, wei: 12_500_000n },
  ],
  ['borrow lend operation', 15, 'uint8, uint64, uint64', [1, 0n, 0n], { type: 'borrowLend', operation: 'Withdraw', token: 0n, wei: 0n }],
  ['set abstraction', 16, 'address, uint8', [FROM, 2], { type: 'setAbstraction', user: FROM, mode: 'unifiedAccount' }],
  ['outcome operation', 17, 'uint8, uint32, uint32, uint64', [2, 4, 0, 0n], { type: 'outcome', operation: 'MergeQuestion', question: 4, outcome: 0, wei: 0n }],
];

describe('the CoreWriter interface', () => {
  it('is sendRawAction(bytes) as CoreWriter.sol declares it', () => {
    expect(SEND_RAW_ACTION).toBe(toFunctionSelector('sendRawAction(bytes)'));
  });

  it("decodes the docs' own example: a USD class transfer built byte by byte", () => {
    // data[0] = 0x01; data[1..3] = 0x000007; then abi.encode(ntl, toPerp).
    const bytes = concat(['0x01000007', encodeAbiParameters(parseAbiParameters('uint64, bool'), [2_500_000n, false])]);
    expect(decodeCoreWriter(call(bytes))).toEqual({ kind: 'action', id: 7, action: { type: 'usdClassTransfer', ntl: 2_500_000n, toPerp: false } });
  });
});

describe('decoding a documented action', () => {
  it.each(DOCUMENTED)('%s', (_, id, types, values, expected) => {
    expect(decodeCoreWriter(action(id, types, values))).toEqual({ kind: 'action', id, action: expected });
  });

  it('reads every encoded enum value the docs list', () => {
    const tif = (code: number) => (decodeCoreWriter(action(1, DOCUMENTED[0]![2], [0, false, 1n, 1n, true, code, 0n])) as { action: { tif: string } }).action.tif;
    expect([1, 2, 3].map(tif)).toEqual(['Alo', 'Gtc', 'Ioc']);
    const variant = (code: number) => (decodeCoreWriter(action(8, 'uint64, uint8, uint64', [1n, code, 0n])) as { action: { variant: string } }).action.variant;
    expect([1, 2, 3].map(variant)).toEqual(['Create', 'FirstStorageSlot', 'CustomStorageSlot']);
    const mode = (code: number) => (decodeCoreWriter(action(16, 'address, uint8', [TO, code])) as { action: { mode: string } }).action.mode;
    expect([1, 2, 3].map(mode)).toEqual(['disabled', 'unifiedAccount', 'portfolioMargin']);
    const outcome = (code: number) => (decodeCoreWriter(action(17, 'uint8, uint32, uint32, uint64', [code, 0, 0, 1n])) as { action: { operation: string } }).action.operation;
    expect([0, 1, 2, 3].map(outcome)).toEqual(['SplitOutcome', 'MergeOutcome', 'MergeQuestion', 'NegateOutcome']);
  });

  it('reads an empty API wallet name', () => {
    expect(decodeCoreWriter(action(9, 'address, string', [TO, '']))).toEqual({ kind: 'action', id: 9, action: { type: 'addApiWallet', wallet: TO, name: '' } });
  });

  it('reads a send asset with no sub-account', () => {
    const decoded = decodeCoreWriter(action(13, 'address, address, uint32, uint32, uint64, uint64', [TO, '0x0000000000000000000000000000000000000000', SPOT, 1, 150n, 1n]));
    expect(decoded).toMatchObject({ action: { subAccount: null, sourceDex: 'spot', destinationDex: 1 } });
  });
});

describe('data that is not a documented action', () => {
  it('names an action id the docs do not list', () => {
    for (const id of [0, 14, 18, 0xffffff]) {
      const decoded = decodeCoreWriter(call(raw(1, id, encodeAbiParameters(parseAbiParameters('uint64'), [1n]))));
      expect(decoded).toEqual({ kind: 'unknown', id });
      expect(lines(renderCore(decoded as never, 'HyperEVM', FROM))).toEqual([
        `This transaction sends HyperCore action ${id}, which is not in Hyperliquid's published action list. Sapper shows nothing more.`,
      ]);
    }
  });

  it('names an encoding version other than 1', () => {
    expect(decodeCoreWriter(call(raw(2, 6, encodeAbiParameters(parseAbiParameters('address, uint64, uint64'), [TO, 0n, 1n]))))).toEqual({ kind: 'version', version: 2 });
  });

  it('says so for another CoreWriter function', () => {
    const decoded = decodeCoreWriter(`${toFunctionSelector('sendRawActions(bytes[])')}${'00'.repeat(64)}`);
    expect(decoded).toEqual({ kind: 'call' });
    expect(decodeCoreWriter('0x')).toEqual({ kind: 'call' });
  });

  const spotSend = action(6, 'address, uint64, uint64', [TO, 0n, 1n]);
  const malformed: [string, unknown][] = [
    ['an action one byte short', call(raw(1, 6, `0x${encodeAbiParameters(parseAbiParameters('address, uint64, uint64'), [TO, 0n, 1n]).slice(2, -2)}`))],
    ['an action one word short', call(raw(1, 6, encodeAbiParameters(parseAbiParameters('address, uint64'), [TO, 0n])))],
    ['an action with a trailing word', call(raw(1, 4, encodeAbiParameters(parseAbiParameters('uint64, uint64'), [1n, 2n])))],
    ['only the version and id', call('0x01000006')],
    ['fewer than four bytes', call('0x0100')],
    ['calldata cut short', spotSend.slice(0, -64)],
    ['calldata with bytes after the argument', `${spotSend}${'00'.repeat(32)}`],
    ['an argument offset other than 0x20', `${SEND_RAW_ACTION}${'00'.repeat(31)}40${spotSend.slice(74)}`],
    ['a length past the end of the calldata', `${SEND_RAW_ACTION}${'00'.repeat(31)}20${'ff'.repeat(32)}`],
    ['a bool that is 2', action(7, 'uint64, uint8', [1n, 2])],
    ['an address with high bits set', call(raw(1, 6, concat([`0x${'01'.repeat(12)}${TO.slice(2)}`, encodeAbiParameters(parseAbiParameters('uint64, uint64'), [0n, 1n])])))],
    ['an asset index above uint32', action(10, 'uint64, uint64', [2n ** 32n, 1n])],
    ['an unlisted time in force', action(1, 'uint32, bool, uint64, uint64, bool, uint8, uint128', [0, true, 1n, 1n, false, 4, 0n])],
    ['an unlisted abstraction', action(16, 'address, uint8', [TO, 0])],
    ['an unlisted borrow lend operation', action(15, 'uint8, uint64, uint64', [2, 0n, 1n])],
    ['an API wallet name of invalid UTF-8', call(raw(1, 9, concat([encodeAbiParameters(parseAbiParameters('address, uint256, uint256'), [TO, 0x40n, 2n]), `0xc328${'00'.repeat(30)}`])))],
    ['an API wallet name longer than 200 bytes', action(9, 'address, string', [TO, 'n'.repeat(201)])],
    ['an API wallet name at another offset', call(raw(1, 9, concat([encodeAbiParameters(parseAbiParameters('address, uint256, uint256'), [TO, 0x60n, 0n]), `0x${'00'.repeat(32)}`])))],
    ['data that is not hex', '0xzz'],
    ['an odd number of hex digits', `${spotSend}0`],
    ['no data', undefined],
  ];

  it.each(malformed)('treats %s as malformed and shows one line', (_, data) => {
    const decoded = decodeCoreWriter(data);
    expect(decoded).toEqual({ kind: 'malformed' });
    expect(lines(renderCore(decoded as never, 'HyperEVM', FROM))).toEqual([
      "This transaction calls Hyperliquid's CoreWriter contract, but its data does not match the published action encoding, so Sapper shows nothing more.",
    ]);
  });
});

// L1Read.sol's TokenInfo, as the token info precompile returns it: abi.encode of one dynamic tuple.
const TOKEN_INFO = parseAbiParameters(
  '(string name, uint64[] spots, uint64 deployerTradingFeeShare, address deployer, address evmContract, uint8 szDecimals, uint8 weiDecimals, int8 evmExtraWeiDecimals)',
);
export const tokenInfo = (name: string, weiDecimals: number) =>
  encodeAbiParameters(TOKEN_INFO, [
    { name, spots: [0n, 107n], deployerTradingFeeShare: 0n, deployer: '0x0000000000000000000000000000000000000000', evmContract: TO, szDecimals: 2, weiDecimals, evmExtraWeiDecimals: 10 },
  ]);

describe('the token info precompile result', () => {
  it('gives the token name and its decimals', () => {
    expect(decodeTokenInfo(tokenInfo('USDC', 8))).toEqual({ name: 'USDC', weiDecimals: 8 });
    expect(decodeTokenInfo(tokenInfo('HYPE', 8))).toEqual({ name: 'HYPE', weiDecimals: 8 });
  });

  it('is refused when it does not decode as a TokenInfo', () => {
    expect(decodeTokenInfo('0x')).toBeNull();
    expect(decodeTokenInfo(tokenInfo('USD C', 8))).toBeNull();
    expect(decodeTokenInfo(tokenInfo('', 8))).toBeNull();
    expect(decodeTokenInfo(tokenInfo('A'.repeat(21), 8))).toBeNull();
    expect(decodeTokenInfo(tokenInfo('USDC', 40))).toBeNull();
    expect(decodeTokenInfo(`0x${'00'.repeat(31)}40${tokenInfo('USDC', 8).slice(66)}`)).toBeNull();
  });
});

describe('the CoreWriter panel', () => {
  const panel = (id: number, types: string, values: readonly unknown[], token: { name: string; weiDecimals: number } | null = null) => {
    const decoded = decodeCoreWriter(action(id, types, values));
    if (decoded.kind !== 'action') throw new Error(decoded.kind);
    return lines(renderCore({ ...decoded, token }, 'HyperEVM', FROM));
  };
  const footer = "Decoded on your device from the transaction data. Sapper cannot tell what HyperCore will do with it. Hyperliquid's docs";

  it('shows a spot send to an address, with the token named from HyperCore', () => {
    expect(panel(6, 'address, uint64, uint64', [TO, 0n, 50_000_000n], { name: 'USDC', weiDecimals: 8 })).toEqual([
      'Spot send',
      'This transaction requests a spot token transfer on HyperCore to the address below.',
      `For account: ${FROM}`,
      `To: ${TO}`,
      'Token: USDC, index 0',
      'Amount: 0.5 USDC',
      'Network: HyperEVM',
      footer,
    ]);
  });

  it('shows raw units when the token could not be read', () => {
    expect(panel(6, 'address, uint64, uint64', [TO, 150n, 50_000_000n])).toContain('Amount: 50,000,000 in raw units');
    expect(panel(6, 'address, uint64, uint64', [TO, 150n, 50_000_000n])).toContain('Token: Index 150');
  });

  it("shows an API wallet with what Hyperliquid's docs say it can sign", () => {
    expect(panel(9, 'address, string', [TO, ''])).toEqual([
      'Add an API wallet',
      'This lets the address below sign actions for the sending account on HyperCore.',
      `For account: ${FROM}`,
      `API wallet: ${TO}`,
      'Name: None, so it becomes the main API wallet',
      'Network: HyperEVM',
      "What Hyperliquid's docs say",
      "An API wallet signs on behalf of the account that approves it and any of that account's sub-accounts.",
      'Approving a builder fee needs the main wallet. An API wallet cannot sign it.',
      footer,
    ]);
  });

  it('shows prices, sizes, fee rates and HYPE in whole units', () => {
    const order = panel(1, 'uint32, bool, uint64, uint64, bool, uint8, uint128', [3, false, 180_050_000_000n, 20_000_000n, true, 3, 0xabcn]);
    expect(order).toEqual(
      expect.arrayContaining(['Side: Sell', 'Limit price: 1,800.5', 'Size: 0.2', 'Time in force: Ioc', 'Reduce only: Yes', 'Client order ID: 0x00000000000000000000000000000abc']),
    );
    expect(panel(12, 'uint64, address', [10n, TO])).toContain('Maximum fee: 0.01%');
    expect(panel(3, 'address, uint64, bool', [TO, 250_000_000n, false])).toContain('Amount: 2.5 HYPE');
    expect(panel(15, 'uint8, uint64, uint64', [1, 0n, 0n], { name: 'USDC', weiDecimals: 8 })).toContain('Amount: Maximum');
  });

  it('never claims an outcome', () => {
    const words = DOCUMENTED.flatMap(([, id, types, values]) => panel(id, types, values).filter((line) => line !== footer)).join(' ');
    expect(words).not.toMatch(/\b(will|filled|executed|succeeds?|safe|unsafe|scam|verified|trusted|risk-free)\b/iu);
  });
});
