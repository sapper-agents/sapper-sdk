import { reader, switchTo, word, words, type Hex, type Provider, type Reader } from './chain';

// Hyperliquid's CoreWriter system contract on HyperEVM and the action encoding its docs publish
// (for-developers/hyperevm/interacting-with-hypercore, CoreWriter.sol). Decode only: nothing here says
// what HyperCore does with an action.
export const CORE_WRITER = '0x3333333333333333333333333333333333333333';
export const SEND_RAW_ACTION = '0x17938e13'; // sendRawAction(bytes)

// The token info read precompile (L1Read.sol): abi.encode(uint32 token) in, abi.encode(TokenInfo) out.
export const TOKEN_INFO = '0x000000000000000000000000000000000000080c';

export const HYPEREVM: Record<string, { name: string; chainIdHex: string }> = {
  'eip155:999': { name: 'HyperEVM', chainIdHex: '0x3e7' },
  'eip155:998': { name: 'HyperEVM testnet', chainIdHex: '0x3e6' },
};

// Staking amounts are in HYPE's smallest HyperCore unit, 0.00000001 HYPE (docs, priority fees).
export const HYPE_DECIMALS = 8;
// limitPx and sz are sent as 10^8 times the human-readable value.
export const ORDER_DECIMALS = 8;
// Builder fee rates are in decibps: 10 is 0.01%.
export const DECIBPS_PER_PERCENT = 3;
// uint32::MAX names spot as the source or destination of a send asset.
const SPOT_DEX = 0xffff_ffff;
const MAX_NAME_BYTES = 200;

type Param = 'address' | 'bool' | 'uint8' | 'uint32' | 'uint64' | 'uint128';

export type Mode = 'disabled' | 'unifiedAccount' | 'portfolioMargin';
export type DexIndex = number | 'spot';

export type CoreAction =
  | { type: 'limitOrder'; asset: number; isBuy: boolean; limitPx: bigint; sz: bigint; reduceOnly: boolean; tif: 'Alo' | 'Gtc' | 'Ioc'; cloid: bigint }
  | { type: 'vaultTransfer'; vault: Hex; isDeposit: boolean; usd: bigint }
  | { type: 'tokenDelegate'; validator: Hex; wei: bigint; undelegate: boolean }
  | { type: 'stakingDeposit'; wei: bigint }
  | { type: 'stakingWithdraw'; wei: bigint }
  | { type: 'spotSend'; destination: Hex; token: bigint; wei: bigint }
  | { type: 'usdClassTransfer'; ntl: bigint; toPerp: boolean }
  | { type: 'finalizeEvmContract'; token: bigint; variant: 'Create' | 'FirstStorageSlot' | 'CustomStorageSlot'; createNonce: bigint }
  | { type: 'addApiWallet'; wallet: Hex; name: string }
  | { type: 'cancelByOid'; asset: number; oid: bigint }
  | { type: 'cancelByCloid'; asset: number; cloid: bigint }
  | { type: 'approveBuilderFee'; maxFeeRate: bigint; builder: Hex }
  | { type: 'sendAsset'; destination: Hex; subAccount: Hex | null; sourceDex: DexIndex; destinationDex: DexIndex; token: bigint; wei: bigint }
  | { type: 'borrowLend'; operation: 'Supply' | 'Withdraw'; token: bigint; wei: bigint }
  | { type: 'setAbstraction'; user: Hex; mode: Mode }
  | { type: 'outcome'; operation: 'SplitOutcome' | 'MergeOutcome' | 'MergeQuestion' | 'NegateOutcome'; question: number; outcome: number; wei: bigint };

export type TokenInfo = { name: string; weiDecimals: number };

export type CoreReading =
  | { kind: 'action'; id: number; action: CoreAction; token: TokenInfo | null }
  | { kind: 'unknown'; id: number }
  | { kind: 'version'; version: number }
  | { kind: 'malformed' }
  | { kind: 'call' };

const WIDTH: Record<Param, number> = { address: 160, bool: 1, uint8: 8, uint32: 32, uint64: 64, uint128: 128 };

type Values = (bigint | Hex | boolean)[];

// Strict ABI words: a value with bits set above its type's width, or a bool that is not 0 or 1, is
// not what Solidity's abi.encode writes, so the action is treated as malformed.
function decodeStatic(payload: string, params: Param[]): Values | null {
  if (payload.length !== params.length * 64) return null;
  const out: Values = [];
  for (const [i, param] of params.entries()) {
    const value = BigInt(`0x${payload.slice(i * 64, (i + 1) * 64)}`);
    if (value >= 2n ** BigInt(WIDTH[param])) return null;
    out.push(param === 'address' ? (`0x${value.toString(16).padStart(40, '0')}` as Hex) : param === 'bool' ? value === 1n : value);
  }
  return out;
}

const bytesOf = (hex: string) => Uint8Array.from(hex.match(/../gu) ?? [], (b) => parseInt(b, 16));

const visible = (s: string) => s.replace(/[\p{Cc}\p{Cf}]/gu, '�');

// (address, string): the address, the string's offset (always 0x40), its length, its bytes padded to a word.
function decodeApiWallet(payload: string): CoreAction | null {
  const head = decodeStatic(payload.slice(0, 128), ['address', 'uint64']);
  if (!head || head[1] !== 0x40n || payload.length < 192) return null;
  const length = BigInt(`0x${payload.slice(128, 192)}`);
  if (length > BigInt(MAX_NAME_BYTES)) return null;
  const size = Number(length);
  if (payload.length !== 192 + Math.ceil(size / 32) * 64) return null;
  try {
    const name = new TextDecoder('utf-8', { fatal: true }).decode(bytesOf(payload.slice(192, 192 + size * 2)));
    return { type: 'addApiWallet', wallet: head[0] as Hex, name: visible(name) };
  } catch {
    return null;
  }
}

const n = (v: bigint | Hex | boolean) => v as bigint;
const flag = (v: bigint | Hex | boolean) => v as boolean;
const addr = (v: bigint | Hex | boolean) => v as Hex;

function pick<T extends string>(code: bigint, names: Record<number, T>) {
  return names[Number(code)] ?? null;
}

const ACTIONS: Record<number, { params: Param[]; build: (v: Values) => CoreAction | null }> = {
  1: {
    params: ['uint32', 'bool', 'uint64', 'uint64', 'bool', 'uint8', 'uint128'],
    build: ([asset, isBuy, limitPx, sz, reduceOnly, tif, cloid]) => {
      const t = pick(n(tif!), { 1: 'Alo', 2: 'Gtc', 3: 'Ioc' } as const);
      return t && { type: 'limitOrder', asset: Number(n(asset!)), isBuy: flag(isBuy!), limitPx: n(limitPx!), sz: n(sz!), reduceOnly: flag(reduceOnly!), tif: t, cloid: n(cloid!) };
    },
  },
  2: {
    params: ['address', 'bool', 'uint64'],
    build: ([vault, isDeposit, usd]) => ({ type: 'vaultTransfer', vault: addr(vault!), isDeposit: flag(isDeposit!), usd: n(usd!) }),
  },
  3: {
    params: ['address', 'uint64', 'bool'],
    build: ([validator, wei, undelegate]) => ({ type: 'tokenDelegate', validator: addr(validator!), wei: n(wei!), undelegate: flag(undelegate!) }),
  },
  4: { params: ['uint64'], build: ([wei]) => ({ type: 'stakingDeposit', wei: n(wei!) }) },
  5: { params: ['uint64'], build: ([wei]) => ({ type: 'stakingWithdraw', wei: n(wei!) }) },
  6: {
    params: ['address', 'uint64', 'uint64'],
    build: ([destination, token, wei]) => ({ type: 'spotSend', destination: addr(destination!), token: n(token!), wei: n(wei!) }),
  },
  7: { params: ['uint64', 'bool'], build: ([ntl, toPerp]) => ({ type: 'usdClassTransfer', ntl: n(ntl!), toPerp: flag(toPerp!) }) },
  8: {
    params: ['uint64', 'uint8', 'uint64'],
    build: ([token, variant, createNonce]) => {
      const v = pick(n(variant!), { 1: 'Create', 2: 'FirstStorageSlot', 3: 'CustomStorageSlot' } as const);
      return v && { type: 'finalizeEvmContract', token: n(token!), variant: v, createNonce: n(createNonce!) };
    },
  },
  10: { params: ['uint32', 'uint64'], build: ([asset, oid]) => ({ type: 'cancelByOid', asset: Number(n(asset!)), oid: n(oid!) }) },
  11: { params: ['uint32', 'uint128'], build: ([asset, cloid]) => ({ type: 'cancelByCloid', asset: Number(n(asset!)), cloid: n(cloid!) }) },
  12: { params: ['uint64', 'address'], build: ([rate, builder]) => ({ type: 'approveBuilderFee', maxFeeRate: n(rate!), builder: addr(builder!) }) },
  13: {
    params: ['address', 'address', 'uint32', 'uint32', 'uint64', 'uint64'],
    build: ([destination, subAccount, source, target, token, wei]) => {
      const dex = (v: bigint): DexIndex => (v === BigInt(SPOT_DEX) ? 'spot' : Number(v));
      const sub = addr(subAccount!);
      return {
        type: 'sendAsset',
        destination: addr(destination!),
        subAccount: BigInt(sub) === 0n ? null : sub,
        sourceDex: dex(n(source!)),
        destinationDex: dex(n(target!)),
        token: n(token!),
        wei: n(wei!),
      };
    },
  },
  15: {
    params: ['uint8', 'uint64', 'uint64'],
    build: ([op, token, wei]) => {
      const operation = pick(n(op!), { 0: 'Supply', 1: 'Withdraw' } as const);
      return operation && { type: 'borrowLend', operation, token: n(token!), wei: n(wei!) };
    },
  },
  16: {
    params: ['address', 'uint8'],
    build: ([user, abstraction]) => {
      const mode = pick(n(abstraction!), { 1: 'disabled', 2: 'unifiedAccount', 3: 'portfolioMargin' } as const);
      return mode && { type: 'setAbstraction', user: addr(user!), mode };
    },
  },
  17: {
    params: ['uint8', 'uint32', 'uint32', 'uint64'],
    build: ([op, question, outcome, wei]) => {
      const operation = pick(n(op!), { 0: 'SplitOutcome', 1: 'MergeOutcome', 2: 'MergeQuestion', 3: 'NegateOutcome' } as const);
      return operation && { type: 'outcome', operation, question: Number(n(question!)), outcome: Number(n(outcome!)), wei: n(wei!) };
    },
  },
};

// The `bytes` argument of sendRawAction: offset 0x20, length, data padded to whole words, nothing after.
function rawAction(calldata: string): string | null {
  const body = calldata.slice(10);
  if (body.length < 128 || BigInt(`0x${body.slice(0, 64)}`) !== 0x20n) return null;
  const length = BigInt(`0x${body.slice(64, 128)}`);
  if (length > BigInt(body.length)) return null;
  const size = Number(length);
  if (body.length !== 128 + Math.ceil(size / 32) * 64) return null;
  return body.slice(128, 128 + size * 2);
}

export type Decoded = Exclude<CoreReading, { kind: 'action' }> | { kind: 'action'; id: number; action: CoreAction };

/** Decodes the data of a transaction sent to CoreWriter. */
export function decodeCoreWriter(data: unknown): Decoded {
  if (typeof data !== 'string' || !/^0x(?:[0-9a-fA-F]{2})*$/u.test(data)) return { kind: 'malformed' };
  const calldata = data.toLowerCase();
  if (!calldata.startsWith(SEND_RAW_ACTION)) return { kind: 'call' };
  const raw = rawAction(calldata);
  if (raw === null || raw.length < 8) return { kind: 'malformed' };

  const version = parseInt(raw.slice(0, 2), 16);
  if (version !== 1) return { kind: 'version', version };
  const id = parseInt(raw.slice(2, 8), 16);
  const payload = raw.slice(8);
  if (id === 9) {
    const action = decodeApiWallet(payload);
    return action ? { kind: 'action', id, action } : { kind: 'malformed' };
  }
  const spec = ACTIONS[id];
  if (!spec) return { kind: 'unknown', id };
  const values = decodeStatic(payload, spec.params);
  const action = values && spec.build(values);
  return action ? { kind: 'action', id, action } : { kind: 'malformed' };
}

// TokenInfo is (string name, uint64[] spots, uint64 deployerTradingFeeShare, address deployer,
// address evmContract, uint8 szDecimals, uint8 weiDecimals, int8 evmExtraWeiDecimals), returned as one
// dynamic tuple. Only the name and weiDecimals are read.
export function decodeTokenInfo(result: string): TokenInfo | null {
  const w = words(result);
  if (w.length < 11) return null;
  const at = (i: number) => BigInt(`0x${w[i] ?? ''}`);
  if (at(0) !== 0x20n) return null;
  const nameOffset = at(1);
  const weiDecimals = at(7);
  if (nameOffset % 32n !== 0n || weiDecimals > 18n) return null;
  const nameWord = 1 + Number(nameOffset / 32n);
  if (nameWord >= w.length) return null;
  const length = Number(at(nameWord));
  if (length < 1 || length > 20) return null;
  const hex = w.slice(nameWord + 1).join('').slice(0, length * 2);
  if (hex.length !== length * 2) return null;
  const name = String.fromCharCode(...bytesOf(hex));
  return /^[A-Za-z0-9]{1,20}$/u.test(name) ? { name, weiDecimals: Number(weiDecimals) } : null;
}

const tokenOf = (action: CoreAction) =>
  action.type === 'spotSend' || action.type === 'sendAsset' || action.type === 'borrowLend' ? action.token : null;

// A token's name and decimals come from HyperCore's own token info precompile, read through the
// wallet's provider on the transaction's chain. Without them the panel shows the index and raw units.
async function tokenInfo(r: Reader, chainIdHex: string, token: bigint): Promise<TokenInfo | null> {
  if (token >= 2n ** 32n) return null;
  try {
    if (!(await switchTo(r, chainIdHex))) return null;
    return decodeTokenInfo(await r.call(TOKEN_INFO, `0x${word(token)}`));
  } catch {
    return null;
  }
}

export async function readCore(provider: Provider, chainIdHex: string, data: unknown): Promise<CoreReading> {
  const decoded = decodeCoreWriter(data);
  if (decoded.kind !== 'action') return decoded;
  const token = tokenOf(decoded.action);
  return { ...decoded, token: token === null ? null : await tokenInfo(reader(provider), chainIdHex, token) };
}

export const isCoreWriter = (to: unknown) => typeof to === 'string' && to.toLowerCase() === CORE_WRITER;
