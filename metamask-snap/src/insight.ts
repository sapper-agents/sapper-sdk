import {
  asAddress,
  latestLog,
  reader,
  scanLogs,
  SELECTOR,
  SLOT,
  switchTo,
  TOPIC,
  word,
  words,
  type Hex,
  type Provider,
  type Reader,
} from './chain';
import { DEPLOYMENT, HOME } from './deployment';

export const HOME_CHAIN = `eip155:${HOME.chainId}`;
const STATUS_BATCH = 20;
const { SapperScope, SapperBountyPot, SapperSettlementGate } = DEPLOYMENT.contracts;

// SapperSettlementGate.Status.Settled. A claim only counts once it is paid: nothing the panel shows moves
// while a finding is claimed, confirmed, in review, disputed or expiring.
const SETTLED = 5;

// Every contract a deployment record can name. The record decides which of them this build knows.
export const OWN_NAMES: Record<string, string> = {
  SapperScope: 'scope registry',
  SapperBountyPot: 'bounty pot',
  SapperSettlementGate: 'settlement contract',
  SapperCheckerNet: 'Checker network',
  SapperReceiptLog: 'receipt log',
  SapperValidationRegistry: 'validation registry',
  SapperBurnBuffer: 'burn buffer',
  SapperOperators: 'operator registry',
  SapperBoost: 'boost contract',
  SapperFixBond: 'fix bond contract',
  SapperJobs: 'job escrow',
};

const OWN: Record<string, string> = Object.fromEntries(
  Object.entries(DEPLOYMENT.contracts).map(([name, address]) => [address, OWN_NAMES[name] ?? 'contract']),
);

export type Table = { critical: bigint; high: bigint; medium: bigint; low: bigint };

// One figure: unlocked plus locked. A claim moves its price from one to the other before any fix
// exists, so showing the split would tell every wallet user that a finding is open.
export type Pot = { total: bigint; table: Table };

export type Upgrade =
  | { kind: 'changed'; block: number; at: number | null }
  | { kind: 'unchanged'; since: number | null }
  | { kind: 'unknown' };

export type Insight =
  | { kind: 'other-chain' }
  | { kind: 'deploy' }
  | { kind: 'unreachable' }
  | { kind: 'sapper'; name: string; address: Hex }
  | { kind: 'account' }
  | { kind: 'unwatched'; now: number; optedInAt: number | null; upgrade: Upgrade | null }
  | {
      kind: 'watched';
      now: number;
      client: Hex;
      since: number;
      pot: Pot;
      paused: boolean;
      paid: number | null;
      upgrade: Upgrade | null;
    };

export async function inspect(
  provider: Provider,
  chainId: string,
  to: string | null | undefined,
): Promise<Insight> {
  if (chainId !== HOME_CHAIN) return { kind: 'other-chain' };
  if (!to) return { kind: 'deploy' };
  const target = to.toLowerCase() as Hex;
  const own = OWN[target];
  if (own) return { kind: 'sapper', name: own, address: target };

  const r = reader(provider);
  try {
    if (!(await switchTo(r, HOME.chainIdHex))) return { kind: 'unreachable' };
    const [code, entry, head] = await Promise.all([
      r.code(target),
      r.call(SapperScope, SELECTOR.entry + word(target) + word(HOME.chainId)),
      r.block('latest'),
    ]);
    if (!head) return { kind: 'unreachable' };
    if (code === '0x') return { kind: 'account' };

    // Seven words, or the address compiled in is not the scope registry on this network.
    const fields = words(entry);
    if (fields.length < 7) return { kind: 'unreachable' };
    const [, , , , client, active, optedInAt] = fields;
    const now = Number(head.timestamp);
    const latest = Number(head.number);

    if (!client || BigInt(`0x${active}`) === 0n) {
      const since = Number(BigInt(`0x${optedInAt ?? '0'}`));
      return { kind: 'unwatched', now, optedInAt: since || null, upgrade: await upgradeOf(r, target, latest) };
    }

    const owner = asAddress(client);
    const [pot, gates, upgrade] = await Promise.all([
      potOf(r, owner),
      gatesOf(r, latest),
      upgradeOf(r, target, latest),
    ]);
    const [paid, paused] = await Promise.all([
      gates.complete ? paidOf(r, gates.all, target, latest) : null,
      r.call(gates.current, SELECTOR.claimsPaused).then((v) => BigInt(v) !== 0n),
    ]);
    return {
      kind: 'watched',
      now,
      client: owner,
      since: Number(BigInt(`0x${optedInAt}`)),
      pot,
      paused,
      paid,
      upgrade,
    };
  } catch {
    return { kind: 'unreachable' };
  }
}

async function potOf(r: Reader, client: Hex): Promise<Pot> {
  const pot = SapperBountyPot;
  const [unlocked, locked, table] = await Promise.all([
    r.call(pot, SELECTOR.unlockedBalance + word(client)),
    r.call(pot, SELECTOR.lockedBalance + word(client)),
    r.call(pot, SELECTOR.table + word(client)),
  ]);
  const [critical, high, medium, low] = words(table).map((w) => BigInt(`0x${w}`));
  return {
    total: BigInt(unlocked) + BigInt(locked),
    table: { critical: critical ?? 0n, high: high ?? 0n, medium: medium ?? 0n, low: low ?? 0n },
  };
}

// The pot names its settlement contract and logs GateSet each time that changes, so findings recorded
// on a retired gate keep counting. When an RPC refuses those logs, the gate compiled in from the
// deployment record and the current one stand in; that list is only known to be complete if the two
// are the same.
export async function gatesOf(r: Reader, latest: number) {
  const pot = SapperBountyPot;
  const [current, logs] = await Promise.all([
    r.call(pot, SELECTOR.gate).then((v) => asAddress(words(v)[0] ?? word(0))),
    scanLogs(r, { address: pot, topics: [TOPIC.gateSet] }, DEPLOYMENT.startBlock, latest),
  ]);
  const history = (logs ?? []).map((log) => asAddress(words(log.data)[0] ?? word(0)));
  const all = [...new Set([SapperSettlementGate, ...history, current].map((a) => a.toLowerCase() as Hex))];
  const complete = logs !== null || current.toLowerCase() === SapperSettlementGate;
  return { current, all: all.filter((a) => BigInt(a) !== 0n), complete };
}

async function paidOf(r: Reader, gates: Hex[], target: string, latest: number) {
  const claimed: { gate: Hex; id: Hex }[] = [];
  for (const gate of gates) {
    const logs = await scanLogs(
      r,
      { address: gate, topics: [TOPIC.findingClaimed, null, `0x${word(target)}`] },
      DEPLOYMENT.startBlock,
      latest,
    );
    if (!logs) return null;
    // One gate settles findings for contracts on other chains too, and an address can exist on several.
    const ids = logs
      .filter((log) => BigInt(`0x${words(log.data)[0] ?? '0'}`) === BigInt(HOME.chainId))
      .map((log) => log.topics[1])
      .filter((id): id is Hex => Boolean(id));
    for (const id of new Set(ids)) claimed.push({ gate, id });
  }

  const statuses: number[] = [];
  try {
    for (let i = 0; i < claimed.length; i += STATUS_BATCH) {
      const batch = claimed
        .slice(i, i + STATUS_BATCH)
        .map(({ gate, id }) => r.call(gate, SELECTOR.status + word(id)));
      statuses.push(...(await Promise.all(batch)).map((s) => Number(BigInt(s))));
    }
  } catch {
    return null;
  }
  return statuses.filter((s) => s === SETTLED).length;
}

async function upgradeOf(r: Reader, target: string, latest: number): Promise<Upgrade | null> {
  const [impl, beacon] = await Promise.all([
    r.storage(target, SLOT.implementation),
    r.storage(target, SLOT.beacon),
  ]);
  if (BigInt(impl) === 0n && BigInt(beacon) === 0n) return null;
  // One topic per query: the public RPC narrows eth_getLogs to 100,000 blocks for OR-ed topics.
  const topic = BigInt(impl) === 0n ? TOPIC.beaconUpgraded : TOPIC.upgraded;

  try {
    const found = await latestLog(r, { address: target, topics: [topic] }, latest);
    if (!found) return { kind: 'unknown' };
    if (found.log) {
      const block = Number(found.log.blockNumber);
      const header = await r.block(block);
      return { kind: 'changed', block, at: header ? Number(header.timestamp) : null };
    }
    const header = await r.block(found.from);
    return { kind: 'unchanged', since: header ? Number(header.timestamp) : null };
  } catch {
    return { kind: 'unknown' };
  }
}
