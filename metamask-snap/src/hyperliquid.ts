import type { Hex } from './chain';

// Hyperliquid's two EIP-712 signing schemes, as its Python SDK builds them (hyperliquid/utils/signing.py
// at 4e43627): user-signed actions under HyperliquidSignTransaction, and exchange actions folded into
// a hash and signed as an Agent under Exchange. The domain's chainId is whatever chain the wallet signs
// on, so the network comes from the signed hyperliquidChain field (or the Agent's source), never the
// domain. Types the SDK does not define are taken from Hyperliquid's own web app and docs; the sources
// are listed in SOURCES in scripts/hyperliquid-fixtures.py.

export type Network = 'Mainnet' | 'Testnet';

export type Token = { name: string; id: Hex | null };

// A balance named the way sendAsset names it: "" is the default perp DEX, "spot" is spot.
export type Dex = { kind: 'perps' } | { kind: 'spot' } | { kind: 'named'; name: string };

export type Mode = 'unifiedAccount' | 'portfolioMargin' | 'disabled';

export type Action =
  | { type: 'approveAgent'; agent: Hex; name: string | null; expires: number | null }
  | { type: 'approveBuilderFee'; builder: Hex; maxFeeRate: string }
  | { type: 'usdSend'; destination: Hex; amount: string }
  | { type: 'spotSend'; destination: Hex; token: Token; amount: string }
  | { type: 'withdraw'; destination: Hex; amount: string }
  | { type: 'usdClassTransfer'; amount: string; toPerp: boolean; subAccount: Hex | null }
  | { type: 'sendAsset'; destination: Hex; from: Dex; to: Dex; token: Token; amount: string; subAccount: Hex | null }
  | { type: 'userDexAbstraction'; user: Hex; enabled: boolean }
  | { type: 'userSetAbstraction'; user: Hex; mode: Mode }
  | { type: 'tokenDelegate'; validator: Hex; wei: bigint; undelegate: boolean }
  | { type: 'cDeposit'; wei: bigint }
  | { type: 'cWithdraw'; wei: bigint }
  | { type: 'convertToMultiSigUser'; signers: { users: Hex[]; threshold: number } | null }
  | { type: 'sendMultiSig'; hash: Hex }
  | {
      type: 'sendToEvmWithData';
      token: Token;
      amount: string;
      from: Dex;
      recipient: string;
      encoding: 'hex' | 'base58';
      chainId: number;
      gasLimit: bigint;
      dataBytes: number;
    }
  | { type: 'linkStakingUser'; user: Hex; finalize: boolean }
  | { type: 'stakingLinkDisableTradingUser'; tradingUser: Hex };

export type Reading =
  | { kind: 'other' }
  | { kind: 'unreadable' }
  | { kind: 'unknown'; primaryType: string }
  | { kind: 'exchange'; network: Network }
  | { kind: 'action'; network: Network; multiSig: { account: Hex; sender: Hex } | null; action: Action };

type Field = { name: string; type: string };
type Message = Record<string, unknown>;

const ZERO = '0x0000000000000000000000000000000000000000';
const PREFIX = 'HyperliquidTransaction:';
// Field values longer than this are not Hyperliquid's: names, tokens and amounts are short.
const MAX_STRING = 200;
// The docs cap a multi-sig account at 10 authorized users.
const MAX_SIGNERS = 10;

const f = (name: string, type: string): Field => ({ name, type });
const DOMAIN = [f('name', 'string'), f('version', 'string'), f('chainId', 'uint256'), f('verifyingContract', 'address')];
const CHAIN = f('hyperliquidChain', 'string');
// What sign_multi_sig_user_signed_action_payload inserts after hyperliquidChain when an authorized user
// signs for a multi-sig account.
const MULTI_SIG = [f('payloadMultiSigUser', 'address'), f('outerSigner', 'address')];
const AGENT = [f('source', 'string'), f('connectionId', 'bytes32')];

// Every field after hyperliquidChain, per primary type, in signing order.
const FIELDS: Record<string, Field[][]> = {
  ApproveAgent: [[f('agentAddress', 'address'), f('agentName', 'string'), f('nonce', 'uint64')]],
  ApproveBuilderFee: [[f('maxFeeRate', 'string'), f('builder', 'address'), f('nonce', 'uint64')]],
  UsdSend: [[f('destination', 'string'), f('amount', 'string'), f('time', 'uint64')]],
  SpotSend: [[f('destination', 'string'), f('token', 'string'), f('amount', 'string'), f('time', 'uint64')]],
  Withdraw: [[f('destination', 'string'), f('amount', 'string'), f('time', 'uint64')]],
  UsdClassTransfer: [[f('amount', 'string'), f('toPerp', 'bool'), f('nonce', 'uint64')]],
  SendAsset: [
    [
      f('destination', 'string'),
      f('sourceDex', 'string'),
      f('destinationDex', 'string'),
      f('token', 'string'),
      f('amount', 'string'),
      f('fromSubAccount', 'string'),
      f('nonce', 'uint64'),
    ],
  ],
  UserDexAbstraction: [[f('user', 'address'), f('enabled', 'bool'), f('nonce', 'uint64')]],
  UserSetAbstraction: [[f('user', 'address'), f('abstraction', 'string'), f('nonce', 'uint64')]],
  TokenDelegate: [[f('validator', 'address'), f('wei', 'uint64'), f('isUndelegate', 'bool'), f('nonce', 'uint64')]],
  CDeposit: [[f('wei', 'uint64'), f('nonce', 'uint64')]],
  CWithdraw: [[f('wei', 'uint64'), f('nonce', 'uint64')]],
  ConvertToMultiSigUser: [[f('signers', 'string'), f('nonce', 'uint64')]],
  SendMultiSig: [[f('multiSigActionHash', 'bytes32'), f('nonce', 'uint64')]],
  SendToEvmWithData: [
    [
      f('token', 'string'),
      f('amount', 'string'),
      f('sourceDex', 'string'),
      f('destinationRecipient', 'string'),
      f('addressEncoding', 'string'),
      f('destinationChainId', 'uint32'),
      f('gasLimit', 'uint64'),
      f('data', 'bytes'),
      f('nonce', 'uint64'),
    ],
  ],
  LinkStakingUser: [[f('user', 'address'), f('isFinalize', 'bool'), f('nonce', 'uint64')]],
  // The docs give this payload as {tradingUser: String, nonce: Number} and name no EIP-712 types.
  StakingLinkDisableTradingUser: [
    [f('tradingUser', 'string'), f('nonce', 'uint64')],
    [f('tradingUser', 'address'), f('nonce', 'uint64')],
  ],
};

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function sameFields(declared: unknown, expected: Field[]) {
  if (!Array.isArray(declared) || declared.length !== expected.length) return false;
  return expected.every((field, i) => {
    const d = declared[i] as unknown;
    return isObject(d) && Object.keys(d).length === 2 && d.name === field.name && d.type === field.type;
  });
}

function uint(v: unknown, bits: number): bigint | null {
  let n: bigint;
  if (typeof v === 'number') {
    if (!Number.isSafeInteger(v) || v < 0) return null;
    n = BigInt(v);
  } else if (typeof v === 'string' && /^(?:0x[0-9a-fA-F]{1,64}|\d{1,78})$/u.test(v)) {
    n = BigInt(v);
  } else {
    return null;
  }
  return n < 2n ** BigInt(bits) ? n : null;
}

const address = (v: unknown) => (typeof v === 'string' && /^0x[0-9a-fA-F]{40}$/u.test(v) ? (v.toLowerCase() as Hex) : null);

const text = (v: unknown, max = MAX_STRING) => (typeof v === 'string' && v.length <= max ? v : null);

// Control and formatting characters (bidi overrides, zero-width marks) could make a name read as
// something else, so they show as the replacement character.
const visible = (s: string) => s.replace(/[\p{Cc}\p{Cf}]/gu, '�');

// A decimal amount as the SDK writes it, e.g. "0.1", "1250.5", "100.0".
const amount = (v: unknown) => (typeof v === 'string' && /^\d{1,24}(?:\.\d{1,24})?$/u.test(v) ? v : null);

// tokenName:tokenId, e.g. "PURR:0xc1fb593aeffbeb02f85e0308e9956a90", or a bare name such as "USDC".
function token(v: unknown): Token | null {
  const m = typeof v === 'string' ? /^([A-Za-z0-9]{1,20})(?::(0x[0-9a-fA-F]{32}))?$/u.exec(v) : null;
  if (!m) return null;
  return { name: m[1]!, id: m[2] ? (m[2].toLowerCase() as Hex) : null };
}

function dex(v: unknown): Dex | null {
  if (v === '') return { kind: 'perps' };
  if (v === 'spot') return { kind: 'spot' };
  return typeof v === 'string' && /^[A-Za-z0-9]{1,16}$/u.test(v) ? { kind: 'named', name: v } : null;
}

// "" means no sub-account.
const optionalAddress = (v: unknown): Hex | null | undefined => (v === '' ? null : (address(v) ?? undefined));

function network(v: unknown): Network | null {
  return v === 'Mainnet' || v === 'Testnet' ? v : null;
}

// A custom expiry is "valid_until <timestamp>" appended to the name. Hyperliquid's app writes the
// timestamp in milliseconds (server time plus days times 86,400,000), as every timestamp in its API.
function agentName(v: unknown): { name: string | null; expires: number | null } | null {
  const raw = text(v);
  if (raw === null) return null;
  const m = /^(.*?)\s*valid_until (\d{1,16})$/su.exec(raw);
  const name = visible((m ? m[1]! : raw).trim());
  const expires = m ? Number(m[2]) : null;
  if (expires !== null && !Number.isSafeInteger(expires)) return null;
  return { name: name || null, expires };
}

// The signers field is JSON, {"authorizedUsers": [...], "threshold": n}, or "null" to convert back.
function signers(v: unknown): { users: Hex[]; threshold: number } | null | undefined {
  const raw = text(v, 1_000);
  if (raw === null) return undefined;
  if (raw === 'null') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isObject(parsed) || !Array.isArray(parsed.authorizedUsers)) return undefined;
  const users = parsed.authorizedUsers.map(address);
  const { threshold } = parsed;
  if (users.length > MAX_SIGNERS || users.some((u) => u === null)) return undefined;
  if (!Number.isSafeInteger(threshold) || (threshold as number) < 1 || (threshold as number) > users.length) return undefined;
  return { users: users as Hex[], threshold: threshold as number };
}

const bytesLength = (v: unknown) =>
  typeof v === 'string' && /^0x(?:[0-9a-fA-F]{2}){0,4096}$/u.test(v) ? (v.length - 2) / 2 : null;

function recipient(v: unknown, encoding: unknown): { recipient: string; encoding: 'hex' | 'base58' } | null {
  if (encoding === 'hex') {
    const a = address(v);
    return a ? { recipient: a, encoding } : null;
  }
  if (encoding === 'base58' && typeof v === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,64}$/u.test(v)) {
    return { recipient: v, encoding };
  }
  return null;
}

// Each decoder returns null when a field is missing or malformed: the panel then shows less.
const DECODE: Record<string, (m: Message) => Action | null> = {
  ApproveAgent(m) {
    const agent = address(m.agentAddress);
    const named = agentName(m.agentName);
    return agent && named ? { type: 'approveAgent', agent, ...named } : null;
  },
  ApproveBuilderFee(m) {
    const builder = address(m.builder);
    const rate = typeof m.maxFeeRate === 'string' && /^\d{1,3}(?:\.\d{1,8})?%$/u.test(m.maxFeeRate) ? m.maxFeeRate : null;
    return builder && rate ? { type: 'approveBuilderFee', builder, maxFeeRate: rate } : null;
  },
  UsdSend(m) {
    const destination = address(m.destination);
    const value = amount(m.amount);
    return destination && value ? { type: 'usdSend', destination, amount: value } : null;
  },
  SpotSend(m) {
    const destination = address(m.destination);
    const t = token(m.token);
    const value = amount(m.amount);
    return destination && t && value ? { type: 'spotSend', destination, token: t, amount: value } : null;
  },
  Withdraw(m) {
    const destination = address(m.destination);
    const value = amount(m.amount);
    return destination && value ? { type: 'withdraw', destination, amount: value } : null;
  },
  UsdClassTransfer(m) {
    // A sub-account's transfer appends " subaccount:<address>" to the amount.
    const parts = typeof m.amount === 'string' ? /^(\S+)(?: subaccount:(\S+))?$/u.exec(m.amount) : null;
    if (!parts || typeof m.toPerp !== 'boolean') return null;
    const value = amount(parts[1]);
    const subAccount = parts[2] === undefined ? null : address(parts[2]);
    if (!value || (parts[2] !== undefined && !subAccount)) return null;
    return { type: 'usdClassTransfer', amount: value, toPerp: m.toPerp, subAccount };
  },
  SendAsset(m) {
    const destination = address(m.destination);
    const from = dex(m.sourceDex);
    const to = dex(m.destinationDex);
    const t = token(m.token);
    const value = amount(m.amount);
    const subAccount = optionalAddress(m.fromSubAccount);
    if (!destination || !from || !to || !t || !value || subAccount === undefined) return null;
    return { type: 'sendAsset', destination, from, to, token: t, amount: value, subAccount };
  },
  UserDexAbstraction(m) {
    const user = address(m.user);
    return user && typeof m.enabled === 'boolean' ? { type: 'userDexAbstraction', user, enabled: m.enabled } : null;
  },
  UserSetAbstraction(m) {
    const user = address(m.user);
    const mode = m.abstraction === 'unifiedAccount' || m.abstraction === 'portfolioMargin' || m.abstraction === 'disabled' ? m.abstraction : null;
    return user && mode ? { type: 'userSetAbstraction', user, mode } : null;
  },
  TokenDelegate(m) {
    const validator = address(m.validator);
    const wei = uint(m.wei, 64);
    if (!validator || wei === null || typeof m.isUndelegate !== 'boolean') return null;
    return { type: 'tokenDelegate', validator, wei, undelegate: m.isUndelegate };
  },
  CDeposit(m) {
    const wei = uint(m.wei, 64);
    return wei === null ? null : { type: 'cDeposit', wei };
  },
  CWithdraw(m) {
    const wei = uint(m.wei, 64);
    return wei === null ? null : { type: 'cWithdraw', wei };
  },
  ConvertToMultiSigUser(m) {
    const s = signers(m.signers);
    return s === undefined ? null : { type: 'convertToMultiSigUser', signers: s };
  },
  SendMultiSig(m) {
    const hash = typeof m.multiSigActionHash === 'string' && /^0x[0-9a-fA-F]{64}$/u.test(m.multiSigActionHash) ? m.multiSigActionHash : null;
    return hash ? { type: 'sendMultiSig', hash: hash.toLowerCase() as Hex } : null;
  },
  SendToEvmWithData(m) {
    const t = token(m.token);
    const value = amount(m.amount);
    const from = dex(m.sourceDex);
    const to = recipient(m.destinationRecipient, m.addressEncoding);
    const chainId = uint(m.destinationChainId, 32);
    const gasLimit = uint(m.gasLimit, 64);
    const dataBytes = bytesLength(m.data);
    if (!t || !value || !from || !to || chainId === null || gasLimit === null || dataBytes === null) return null;
    return { type: 'sendToEvmWithData', token: t, amount: value, from, ...to, chainId: Number(chainId), gasLimit, dataBytes };
  },
  LinkStakingUser(m) {
    const user = address(m.user);
    return user && typeof m.isFinalize === 'boolean' ? { type: 'linkStakingUser', user, finalize: m.isFinalize } : null;
  },
  StakingLinkDisableTradingUser(m) {
    const tradingUser = address(m.tradingUser);
    return tradingUser ? { type: 'stakingLinkDisableTradingUser', tradingUser } : null;
  },
};

type Scheme = 'user' | 'exchange';

// Exactly Hyperliquid's domain, declared exactly as the SDK declares it. Anything else, a different
// name, version or verifying contract, an extra field or another field order, hashes to another domain.
function schemeOf(data: Record<string, unknown>): Scheme | null {
  const { domain, types } = data;
  if (!isObject(domain) || !isObject(types) || !sameFields(types.EIP712Domain, DOMAIN)) return null;
  if (Object.keys(domain).length !== 4 || domain.version !== '1' || uint(domain.chainId, 256) === null) return null;
  if (typeof domain.verifyingContract !== 'string' || domain.verifyingContract.toLowerCase() !== ZERO) return null;
  if (domain.name === 'HyperliquidSignTransaction') return 'user';
  if (domain.name === 'Exchange') return 'exchange';
  return null;
}

// Primary types come from the request and are shown back to the user: keep them short and printable.
const printable = (s: string) => s.length <= 64 && /^[\x20-\x7e]+$/u.test(s);

/**
 * What a typed-data signature request asks for, if it is one of Hyperliquid's. `data` is the request's
 * typed data, as MetaMask passes it to onSignature (parsed for eth_signTypedData_v3 and v4).
 */
export function readTypedData(data: unknown): Reading {
  if (typeof data === 'string') {
    if (data.length > 65_536) return { kind: 'other' };
    try {
      return readTypedData(JSON.parse(data));
    } catch {
      return { kind: 'other' };
    }
  }
  if (!isObject(data)) return { kind: 'other' };
  const scheme = schemeOf(data);
  if (!scheme) return { kind: 'other' };
  const { primaryType, message } = data;
  const types = data.types as Record<string, unknown>;
  if (typeof primaryType !== 'string' || !printable(primaryType)) return { kind: 'unreadable' };
  if (!isObject(message)) return { kind: 'unreadable' };

  if (scheme === 'exchange') {
    if (primaryType !== 'Agent') return { kind: 'unknown', primaryType };
    if (!sameFields(types.Agent, AGENT)) return { kind: 'unreadable' };
    const net = message.source === 'a' ? 'Mainnet' : message.source === 'b' ? 'Testnet' : null;
    const hash = typeof message.connectionId === 'string' && /^0x[0-9a-fA-F]{64}$/u.test(message.connectionId);
    return net && hash ? { kind: 'exchange', network: net } : { kind: 'unreadable' };
  }

  const name = primaryType.startsWith(PREFIX) ? primaryType.slice(PREFIX.length) : null;
  const variants = name ? FIELDS[name] : undefined;
  if (!name || !variants) return { kind: 'unknown', primaryType };
  const declared = types[primaryType];
  const plain = variants.some((fields) => sameFields(declared, [CHAIN, ...fields]));
  const multi = !plain && variants.some((fields) => sameFields(declared, [CHAIN, ...MULTI_SIG, ...fields]));
  if (!plain && !multi) return { kind: 'unreadable' };

  const net = network(message.hyperliquidChain);
  const action = DECODE[name]!(message);
  if (!net || !action) return { kind: 'unreadable' };
  if (!multi) return { kind: 'action', network: net, multiSig: null, action };
  const account = address(message.payloadMultiSigUser);
  const sender = address(message.outerSigner);
  if (!account || !sender) return { kind: 'unreadable' };
  return { kind: 'action', network: net, multiSig: { account, sender }, action };
}
