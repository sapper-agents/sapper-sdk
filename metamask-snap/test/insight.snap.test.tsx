import { describe, expect, it } from '@jest/globals';
import { installSnap } from '@metamask/snaps-jest';

import { DEPLOYMENT } from '../src/deployment';
import { SELECTOR, TOPIC } from '../src/chain';
import { chainId, home, NAMES, otherHome } from './home';
import { call, forwardTo, lines, links, transact } from './rpc';
import { readStack, STATUS } from './stack';

const stack = readStack();
const HOME_CHAIN = `eip155:${chainId}`;
const { network, asset } = home;
const word = (value: string) => value.slice(2).toLowerCase().padStart(64, '0');

async function insight(to: `0x${string}`, opts: Parameters<typeof forwardTo>[1] = {}, on = HOME_CHAIN) {
  const snap = await installSnap();
  const rpc = forwardTo(stack.url, opts);
  snap.mockJsonRpc(rpc as Parameters<typeof snap.mockJsonRpc>[0]);
  const response = await snap.onTransaction({ chainId: on, to, from: stack.client, data: '0x', value: '0x0' });
  const ui = response.getInterface();
  return { text: lines(ui.content), links: links(ui.content), calls: rpc.calls, requests: rpc.requests, logFilters: rpc.logFilters };
}

describe('transaction insight', () => {
  it('runs against a local chain with the id the Snap was built for', async () => {
    expect(stack.chainId).toBe(chainId);
    expect(BigInt((await call(stack.url, 'eth_chainId', [])) as string)).toBe(BigInt(chainId));
  });

  it('shows a watched contract with its pot, price table and finding record', async () => {
    const { text } = await insight(stack.watched);
    expect(text).toEqual([
      'Watched by Sapper',
      "Its owner opted it in, so Sapper's agents test each change on a private fork. Confirmed bugs are paid from the owner's bounty pot.",
      expect.stringMatching(/^Watched since: \d{1,2} [A-Z][a-z]{2} \d{4}$/u),
      `Opted in by: ${stack.client.toLowerCase()}`,
      'Bounty pot',
      `Available: 18,500 ${asset}`,
      `Held for open findings: 1,500 ${asset}`,
      'Bounty per finding',
      `Critical: 10,000 ${asset}`,
      `High: 2,500 ${asset}`,
      `Medium: 500 ${asset}`,
      'Low: No bounty',
      "Paid at the finding's severity, up to the available balance.",
      'Confirmed findings: 5',
      'Bounties paid: 2',
      'Implementation: Changed 2 hours ago [warning]',
      'Watched means Sapper monitors this contract and its owner funds bounties. It is not a safety rating or an audit. How Sapper works',
    ]);
  });

  it('warns when a watched contract has nothing available in its pot', async () => {
    const { text } = await insight(stack.emptyPot);
    expect(text.slice(0, 4)).toEqual([
      'Watched by Sapper',
      expect.any(String),
      '[warning] No funds available in the pot',
      `Sapper holds new scans of this contract until its owner adds ${asset}.`,
    ]);
    expect(text).toContain(`Opted in by: ${stack.emptyClient.toLowerCase()}`);
    expect(text).toContain(`Available: 0 ${asset}`);
    expect(text).toContain('Confirmed findings: 0');
    expect(text.some((line) => line.startsWith('Implementation'))).toBe(false);
  });

  it('says a contract nobody opted in is not watched, with its upgrade history', async () => {
    const { text, links: hrefs } = await insight(stack.unwatched);
    expect(text).toEqual([
      'Not watched by Sapper',
      "Its owner has not opted it in, so Sapper's agents don't test it and no bounty pot backs it.",
      expect.stringMatching(/^Implementation: Last changed \d{1,2} [A-Z][a-z]{2} \d{4}$/u),
      'Sapper only watches contracts whose owners opt in. How Sapper works',
    ]);
    expect(hrefs).toContain('https://sapperagents.com/docs');
  });

  it('says when an owner opted a contract out', async () => {
    const { text } = await insight(stack.optedOut);
    expect(text[0]).toBe('Not watched by Sapper');
    expect(text[1]).toMatch(
      /^Its owner opted it in on \d{1,2} [A-Z][a-z]{2} \d{4} and later opted out\. Sapper's agents no longer test it, and no bounty pot backs it\.$/u,
    );
  });

  it('says an address without code is not a contract', async () => {
    const { text } = await insight(stack.account);
    expect(text).toEqual([
      'Not a contract',
      `This address has no contract code on ${network}. Sapper watches contracts only.`,
    ]);
  });

  it("names Sapper's own contracts", async () => {
    const { text, links: hrefs, calls } = await insight(DEPLOYMENT.contracts.SapperBountyPot);
    expect(text).toEqual([
      "Sapper's bounty pot",
      `One of Sapper's own contracts on ${network}. Its source code is public.`,
      'View it on the explorer',
      'View the contracts',
    ]);
    expect(hrefs).toEqual([
      `${home.explorer}/address/${DEPLOYMENT.contracts.SapperBountyPot}`,
      'https://github.com/sapper-agents/sapper-contracts',
    ]);
    expect(calls).toEqual([]);
  });

  it('names every contract in the deployment it was built from', async () => {
    const compiled = Object.entries(DEPLOYMENT.contracts) as [string, `0x${string}`][];
    expect(compiled.length).toBeGreaterThanOrEqual(7);
    for (const [name, address] of compiled) {
      expect((await call(stack.url, 'eth_getCode', [address, 'latest'])) as string).not.toBe('0x');
      expect((await insight(address)).text[0]).toBe(`Sapper's ${NAMES[name]}`);
    }
  });

  it('reads nothing on other networks', async () => {
    const { text, calls } = await insight(stack.watched, {}, 'eip155:1');
    expect(text).toEqual([`This Snap reads Sapper's contracts on ${network}. This transaction is on another network, so there is nothing to show.`]);
    expect(calls).toEqual([]);
  });

  it("treats Sapper's other home chain as another network", async () => {
    for (const to of [stack.watched, DEPLOYMENT.contracts.SapperBountyPot] as const) {
      const { text, calls, requests } = await insight(to, {}, `eip155:${otherHome}`);
      expect(text).toEqual([`This Snap reads Sapper's contracts on ${network}. This transaction is on another network, so there is nothing to show.`]);
      expect(calls).toEqual([]);
      expect(requests).toEqual([]);
    }
  });

  it('switches its own provider to the home chain and reads the scope entry for that chain', async () => {
    const { requests } = await insight(stack.watched);
    expect(requests).toContainEqual({ method: 'wallet_switchEthereumChain', params: [{ chainId: home.chainIdHex }] });
    const entry = requests.find(
      (r) => r.method === 'eth_call' && (r.params as [{ data: string }])[0].data.startsWith(SELECTOR.entry),
    );
    expect(entry?.params).toEqual([
      { to: DEPLOYMENT.contracts.SapperScope, data: SELECTOR.entry + word(stack.watched) + word(home.chainIdHex) },
      'latest',
    ]);
  });

  it('counts findings through an RPC that limits log ranges', async () => {
    const { text, calls } = await insight(stack.watched, { maxLogSpan: 25 });
    expect(text).toContain('Confirmed findings: 5');
    expect(text).toContain('Bounties paid: 2');
    expect(calls.filter((m) => m === 'eth_getLogs').length).toBeGreaterThan(2);
  });

  it('still shows the pot when the RPC refuses log queries', async () => {
    const { text } = await insight(stack.watched, { refuseLogs: true });
    expect(text).toContain(`Available: 18,500 ${asset}`);
    expect(text).toContain('Findings: Unavailable');
    expect(text).toContain('Implementation: Change history unavailable');
  });

  it('counts findings on every gate the pot has used, one event type per query', async () => {
    const { text, logFilters } = await insight(stack.watched);
    // First gate: settled, in review, rejected. Second: settled, in review. Third (current): in review.
    expect(text).toContain('Confirmed findings: 5');
    expect(text).toContain('Bounties paid: 2');
    const claimedOn = new Set(
      logFilters.filter((f) => f.topics?.[0] === TOPIC.findingClaimed).map((f) => f.address?.toLowerCase()),
    );
    expect(claimedOn).toEqual(
      new Set([DEPLOYMENT.contracts.SapperSettlementGate, stack.secondGate.toLowerCase(), stack.currentGate.toLowerCase()]),
    );
    expect(logFilters.every((f) => typeof f.address === 'string' && !(f.topics ?? []).some(Array.isArray))).toBe(true);
    // Elysium's public RPC answers 2,000 blocks at most for a query without an address or topic.
    expect(logFilters.every((f) => typeof f.topics?.[0] === 'string')).toBe(true);
    expect(logFilters.every((f) => Number(f.fromBlock) >= DEPLOYMENT.startBlock || f.topics?.[0] !== TOPIC.findingClaimed)).toBe(true);
  });

  it('leaves out a finding on the same address on another chain', async () => {
    // The current gate holds two claims naming the watched address: one for this chain and one for the
    // address as registered on another chain by another client.
    const logs = (await call(stack.url, 'eth_getLogs', [
      {
        address: stack.currentGate,
        topics: [TOPIC.findingClaimed, null, `0x${word(stack.watched)}`],
        fromBlock: `0x${DEPLOYMENT.startBlock.toString(16)}`,
        toBlock: 'latest',
      },
    ])) as { data: string }[];
    const byNumber = (a: number, b: number) => a - b;
    expect(logs.map((log) => Number(BigInt(log.data.slice(0, 66)))).sort(byNumber)).toEqual([chainId, stack.remoteChainId].sort(byNumber));
    const remote = stack.findings.find((f) => f.label === 'remote')!;
    expect(Number(BigInt((await call(stack.url, 'eth_call', [{ to: remote.gate, data: SELECTOR.status + word(remote.id) }, 'latest'])) as string))).toBe(STATUS.Review);

    const { text } = await insight(stack.watched);
    expect(text).toContain('Confirmed findings: 5');
    expect(text).toContain(`Held for open findings: 1,500 ${asset}`);
  });

  it('counts a finding from replay to settlement and no other', async () => {
    // One client, its own bounty table, and a finding in each status settlement does not reach:
    // expired, waiting for its Checkers, confirmed and unrated, disputed. Its pot also holds the lock
    // of the finding on the address it registered on another chain.
    const { text } = await insight(stack.busy);
    expect(text).toEqual([
      'Watched by Sapper',
      "Its owner opted it in, so Sapper's agents test each change on a private fork. Confirmed bugs are paid from the owner's bounty pot.",
      expect.stringMatching(/^Watched since: \d{1,2} [A-Z][a-z]{2} \d{4}$/u),
      `Opted in by: ${stack.busyClient.toLowerCase()}`,
      'Bounty pot',
      `Available: 19,000 ${asset}`,
      `Held for open findings: 31,000 ${asset}`,
      'Bounty per finding',
      `Critical: 20,000 ${asset}`,
      `High: 5,000 ${asset}`,
      `Medium: 1,000 ${asset}`,
      `Low: 100 ${asset}`,
      "Paid at the finding's severity, up to the available balance.",
      'Confirmed findings: 2',
      'Bounties paid: 0',
      'Watched means Sapper monitors this contract and its owner funds bounties. It is not a safety rating or an audit. How Sapper works',
    ]);
  });

  it('shows no partial count when the gate history is unreadable after a switch', async () => {
    const { text } = await insight(stack.watched, { refuseTopics: [TOPIC.gateSet] });
    expect(text).toContain(`Available: 18,500 ${asset}`);
    expect(text).toContain('Findings: Unavailable');
  });

  it('flags a pot whose settlement contract has paused new findings', async () => {
    const pause = (on: boolean) =>
      transact(stack.url, stack.guardian, stack.currentGate, `0xcc6d1ede${on ? '1'.padStart(64, '0') : '0'.repeat(64)}`);
    await pause(true);
    try {
      const { text } = await insight(stack.watched);
      expect(text.slice(2, 4)).toEqual([
        '[warning] New findings are paused',
        "Sapper isn't taking new findings for this pot right now. The owner can still withdraw its balance.",
      ]);
    } finally {
      await pause(false);
    }
    expect((await insight(stack.watched)).text).not.toContain('[warning] New findings are paused');
  });

  it(`explains when MetaMask cannot reach ${network}`, async () => {
    const { text } = await insight(stack.watched, { chainId: '0x1' });
    expect(text).toEqual([
      `Sapper couldn't read ${network} through MetaMask, so there are no details to show. Your transaction is unaffected.`,
    ]);
  });

  it('does not call a contract unwatched when the scope registry gives no answer', async () => {
    const { text } = await insight(stack.unwatched, { noContractAt: DEPLOYMENT.contracts.SapperScope });
    expect(text).toEqual([
      `Sapper couldn't read ${network} through MetaMask, so there are no details to show. Your transaction is unaffected.`,
    ]);
  });
});

describe('the contracts on the local chain', () => {
  it('have the functions, events and layouts the Snap decodes by hand', () => {
    const { selectors, topics } = stack.interface;
    expect(SELECTOR).toEqual({
      entry: selectors.entry,
      unlockedBalance: selectors.unlockedBalance,
      lockedBalance: selectors.lockedBalance,
      table: selectors.table,
      status: selectors.status,
      gate: selectors.gate,
      claimsPaused: selectors.claimsPaused,
    });
    expect(selectors.setClaimsPaused).toBe('0xcc6d1ede');
    expect(TOPIC.findingClaimed).toBe(topics.findingClaimed);
    expect(TOPIC.gateSet).toBe(topics.gateSet);
    // insight.ts reads client, active and optedInAt as words 4 to 6 of entry().
    expect(stack.interface.entry).toEqual([
      'target address',
      'chainId uint64',
      'invariantsRoot bytes32',
      'disclosureAddr address',
      'client address',
      'active bool',
      'optedInAt uint64',
    ]);
    expect(stack.interface.table).toEqual(['crit uint128', 'high uint128', 'med uint128', 'low uint128']);
    // The finding id is topic 1, the target topic 2, and the chain id the first data word.
    expect(stack.interface.findingClaimed).toEqual([
      'findingId bytes32 indexed',
      'target address indexed',
      'client address indexed',
      'chainId uint64',
      'forkBlock uint64',
      'bundleHash bytes32',
      'breakerOperator address',
      'agentId uint256',
    ]);
    expect(stack.interface.gateSet).toEqual(['gate address']);
    expect(stack.interface.status).toBe('enum SapperSettlementGate.Status');
  });

  it('number each finding status as the Snap counts it', async () => {
    const read = async (f: (typeof stack.findings)[number]) =>
      Number(BigInt((await call(stack.url, 'eth_call', [{ to: f.gate, data: SELECTOR.status + word(f.id) }, 'latest'])) as string));
    for (const f of stack.findings) expect([f.label, await read(f)]).toEqual([f.label, f.status]);
    // Every status a finding can be left in was reached by the real flow.
    expect([...new Set(stack.findings.map((f) => f.status))].sort()).toEqual([
      STATUS.Claimed,
      STATUS.Confirmed,
      STATUS.Review,
      STATUS.Disputed,
      STATUS.Settled,
      STATUS.Rejected,
      STATUS.Expired,
    ]);
  });
});
