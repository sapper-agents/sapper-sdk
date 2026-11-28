import { describe, expect, it } from '@jest/globals';
import { keccak256, toFunctionSelector, toHex } from 'viem';

import { latestLog, scanLogs, SELECTOR, SLOT, TOPIC, type Filter, type Log, type Reader } from '../src/chain';
import { DEPLOYMENT, HOME } from '../src/deployment';
import { gatesOf } from '../src/insight';
import { ago, day, money } from '../src/format';
import { home } from './home';

const FILTER: Filter = { address: '0x0000000000000000000000000000000000000001', topics: [] };

// A reader whose eth_getLogs holds one log per listed block, refuses windows wider than `limit` and
// refuses to return more than `cap` logs at once.
function fakeLogs(blocks: number[], limit = Infinity, cap = Infinity) {
  const windows: [number, number][] = [];
  const r = {
    logs: async (_: Filter, from: number, to: number): Promise<Log[]> => {
      windows.push([from, to]);
      if (to - from + 1 > limit) throw new Error('range too large');
      const found = blocks.filter((b) => b >= from && b <= to);
      if (found.length > cap) throw new Error('logs count limit exceeded');
      return found.map((b) => ({ topics: [], data: '0x', blockNumber: toHex(b) }));
    },
  } as unknown as Reader;
  return { r, windows };
}

describe('contract interface', () => {
  it('matches the deployed ABI', () => {
    expect(SELECTOR.entry).toBe(toFunctionSelector('entry(address,uint64)'));
    expect(SELECTOR.unlockedBalance).toBe(toFunctionSelector('unlockedBalance(address)'));
    expect(SELECTOR.lockedBalance).toBe(toFunctionSelector('lockedBalance(address)'));
    expect(SELECTOR.table).toBe(toFunctionSelector('table(address)'));
    expect(SELECTOR.status).toBe(toFunctionSelector('status(bytes32)'));
    expect(SELECTOR.gate).toBe(toFunctionSelector('gate()'));
    expect(SELECTOR.claimsPaused).toBe(toFunctionSelector('claimsPaused()'));
    expect(TOPIC.gateSet).toBe(keccak256(toHex('GateSet(address)')));
    expect(TOPIC.findingClaimed).toBe(
      keccak256(toHex('FindingClaimed(bytes32,address,address,uint64,uint64,bytes32,address,uint256)')),
    );
    expect(TOPIC.upgraded).toBe(keccak256(toHex('Upgraded(address)')));
    expect(TOPIC.beaconUpgraded).toBe(keccak256(toHex('BeaconUpgraded(address)')));
    expect(SLOT.implementation).toBe(toHex(BigInt(keccak256(toHex('eip1967.proxy.implementation'))) - 1n));
    expect(SLOT.beacon).toBe(toHex(BigInt(keccak256(toHex('eip1967.proxy.beacon'))) - 1n));
  });
});

describe('scanLogs', () => {
  it('reads a short range in one request', async () => {
    const { r, windows } = fakeLogs([5, 9]);
    expect((await scanLogs(r, FILTER, 0, 20))?.length).toBe(2);
    expect(windows).toEqual([[0, 20]]);
  });

  it('splits windows the RPC refuses and still finds every log', async () => {
    const { r, windows } = fakeLogs([3, 40, 77], 25);
    const logs = await scanLogs(r, FILTER, 0, 99);
    expect(logs?.map((l) => Number(l.blockNumber))).toEqual([3, 40, 77]);
    expect(windows.every(([from, to]) => from <= to)).toBe(true);
  });

  it('caps the public RPC window at ten million blocks', async () => {
    const { r, windows } = fakeLogs([], 10_000_000);
    await scanLogs(r, FILTER, 117_818_341, 135_000_000);
    expect(windows.map(([from, to]) => to - from + 1).every((span) => span <= 10_000_000)).toBe(true);
    expect(windows.length).toBe(2);
    expect(HOME.logs.maxSpan).toBe(10_000_000);
  });

  it('starts at the window it is given', async () => {
    const { r, windows } = fakeLogs([5, 1_500, 3_999]);
    expect((await scanLogs(r, FILTER, 0, 3_999, 24, 2_000))?.length).toBe(3);
    expect(windows).toEqual([[0, 1_999], [2_000, 3_999]]);
  });

  it('splits a window that holds more logs than the RPC returns', async () => {
    const blocks = Array.from({ length: 40 }, (_, i) => i * 2);
    const { r, windows } = fakeLogs(blocks, Infinity, 10);
    const logs = await scanLogs(r, FILTER, 0, 99);
    expect(logs?.map((l) => Number(l.blockNumber))).toEqual(blocks);
    expect(windows.length).toBeGreaterThan(4);
  });

  it('gives up instead of returning a partial count', async () => {
    const { r } = fakeLogs([1], 1);
    expect(await scanLogs(r, FILTER, 0, 10_000, 5)).toBeNull();
  });
});

describe('latestLog', () => {
  it('returns the newest log in the most recent window', async () => {
    const { r } = fakeLogs([10, 70, 90]);
    const found = await latestLog(r, FILTER, 100);
    expect(Number(found?.log?.blockNumber)).toBe(90);
  });

  it('walks back until it finds one', async () => {
    const { r } = fakeLogs([12], 30);
    const found = await latestLog(r, FILTER, 100);
    expect(Number(found?.log?.blockNumber)).toBe(12);
  });

  it('reports how far back it looked when nothing changed', async () => {
    const { r } = fakeLogs([], 30);
    const found = await latestLog(r, FILTER, 100, 3);
    expect(found?.log).toBeNull();
    expect(found?.from).toBeGreaterThan(0);
  });

  it('returns null when the RPC answers nothing', async () => {
    const { r } = fakeLogs([], 0);
    expect(await latestLog(r, FILTER, 100)).toBeNull();
  });
});

describe('gatesOf', () => {
  const COMPILED = DEPLOYMENT.contracts.SapperSettlementGate;
  const MIDDLE = '0x00000000000000000000000000000000000000aa';
  const LATER = '0x00000000000000000000000000000000000000bb';
  const word = (a: string) => `0x${a.slice(2).padStart(64, '0')}` as const;

  // A pot whose gate() answers `current` and whose GateSet logs name `history`, or are refused.
  const pot = (current: string, history: string[] | null) =>
    ({
      call: async (_: string, data: string) => {
        expect(data).toBe(SELECTOR.gate);
        return word(current);
      },
      logs: async (filter: Filter) => {
        expect(filter).toEqual({ address: DEPLOYMENT.contracts.SapperBountyPot, topics: [TOPIC.gateSet] });
        if (!history) throw new Error('refused');
        return history.map((g, i) => ({ topics: [TOPIC.gateSet], data: word(g), blockNumber: toHex(DEPLOYMENT.startBlock + i) }));
      },
    }) as unknown as Reader;

  it('follows the pot through every gate it has used', async () => {
    const gates = await gatesOf(pot(LATER, [COMPILED, MIDDLE, LATER]), DEPLOYMENT.startBlock + 10);
    expect(gates).toEqual({ current: LATER, all: [COMPILED, MIDDLE, LATER], complete: true });
  });

  it('falls back to the compiled-in gate when the history is refused', async () => {
    const gates = await gatesOf(pot(COMPILED, null), DEPLOYMENT.startBlock + 10);
    expect(gates).toEqual({ current: COMPILED, all: [COMPILED], complete: true });
  });

  it('marks the list incomplete when the pot moved and the history is refused', async () => {
    const gates = await gatesOf(pot(LATER, null), DEPLOYMENT.startBlock + 10);
    expect(gates).toEqual({ current: LATER, all: [COMPILED, LATER], complete: false });
  });
});

describe('format', () => {
  it.each(['USDG', 'USDC'])('shows %s without rounding up', (symbol) => {
    const asset = { symbol, decimals: 6 };
    expect(money(0n, asset)).toBe(`0 ${symbol}`);
    expect(money(22_000_000_000n, asset)).toBe(`22,000 ${symbol}`);
    expect(money(10_000_000_000n, asset)).toBe(`10,000 ${symbol}`);
    expect(money(1_234_567_890n, asset)).toBe(`1,234.56 ${symbol}`);
    expect(money(800_000n, asset)).toBe(`0.8 ${symbol}`);
    expect(money(13_333n, asset)).toBe(`0.013333 ${symbol}`);
  });

  it("shows amounts in the home chain's settlement asset", () => {
    expect(money(22_000_000_000n)).toBe(`22,000 ${home.asset}`);
    expect(money(1_234_567_890n)).toBe(`1,234.56 ${home.asset}`);
    expect(money(13_333n)).toBe(`0.013333 ${home.asset}`);
  });

  it('follows the decimals it is given', () => {
    expect(money(1_234_567_890_000_000_000_000n, { symbol: 'TKN', decimals: 18 })).toBe('1,234.56 TKN');
    expect(money(5n * 10n ** 17n, { symbol: 'TKN', decimals: 18 })).toBe('0.5 TKN');
  });

  it('writes dates and ages the way a person would', () => {
    expect(day(Date.UTC(2026, 10, 19) / 1000)).toBe('19 Nov 2026');
    expect(ago(10_000, 10_000)).toBe('just now');
    expect(ago(10_000, 10_000 - 60)).toBe('1 minute ago');
    expect(ago(100_000, 100_000 - 2 * 3600)).toBe('2 hours ago');
    expect(ago(1_000_000, 1_000_000 - 3 * 86_400 - 5)).toBe('3 days ago');
  });
});
