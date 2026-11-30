import { afterAll, describe, expect, it } from '@jest/globals';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { DEPLOYMENT, HOME } from '../src/deployment';
import { OWN_NAMES } from '../src/insight';
import { chainId, home, NAMES } from './home';

const PACKAGE = join(__dirname, '..');
const COMMITTED = join(PACKAGE, '..', 'contracts', 'deployments');
const SYNC = join(PACKAGE, 'scripts', 'sync-deployment.mjs');
const SUITE = [
  'SapperScope',
  'SapperBountyPot',
  'SapperSettlementGate',
  'SapperCheckerNet',
  'SapperReceiptLog',
  'SapperValidationRegistry',
  'SapperBurnBuffer',
];
const USDC = '0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65';
// The chain keyword sits between these, and only it changes with the home chain.
const KEYWORDS_BEFORE = ['metamask', 'snap', 'transaction-insight', 'signature-insight'];
const KEYWORDS_AFTER = ['hyperliquid', 'hyperevm', 'sapper'];

// The README up to its Hyperliquid section, which names USDC whatever the home chain is.
const homeSection = (readme: string) => readme.split('\n## Hyperliquid')[0]!;

type Settings = { HOME_CHAIN_ID?: string; SNAP_DEPLOYMENTS_DIR?: string };

// Runs the generator. Without settings it sees what this build saw; with them, only those.
function sync(flag: string, settings?: Settings) {
  const env = settings ? { ...process.env, HOME_CHAIN_ID: '', SNAP_DEPLOYMENTS_DIR: '', ...settings } : process.env;
  return execFileSync('node', [SYNC, flag], { encoding: 'utf8', env, stdio: 'pipe' });
}
const source = (settings?: Settings) => JSON.parse(sync('--source', settings)) as { chainId: number; local: boolean; files: string[] };
const printed = (settings: Settings) => JSON.parse(sync('--print', settings)) as Record<string, string>;
const json = (file: string) => JSON.parse(readFileSync(file, 'utf8'));

const folders: string[] = [];
const folder = () => {
  const dir = mkdtempSync(join(tmpdir(), 'sapper-snap-deployments-'));
  folders.push(dir);
  return dir;
};
afterAll(() => folders.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

// Mixed-case, as the deploy scripts write them.
const address = (n: number) => `0x${'0'.repeat(36)}Ab${n.toString(16).padStart(2, '0').toUpperCase()}`;

// An Elysium deployment as the launch-day scripts leave it: the suite and the three files beside it.
function elysium(dir: string, suite: Record<string, unknown> = {}) {
  const names = [...SUITE, 'SapperOperators'];
  writeFileSync(
    join(dir, '99901.json'),
    JSON.stringify({
      chainId: 99901,
      startBlock: 12_000_123,
      asset: USDC,
      ...Object.fromEntries(names.map((name, i) => [name, address(i + 1)])),
      ...suite,
    }),
  );
  const beside = (suffix: string, name: string, n: number, gate = address(3)) =>
    writeFileSync(join(dir, `99901.${suffix}.json`), JSON.stringify({ chainId: 99901, gate, [name]: address(n) }));
  beside('boost', 'SapperBoost', 20);
  beside('fix-bond', 'SapperFixBond', 21);
  writeFileSync(join(dir, '99901.jobs.json'), JSON.stringify({ chainId: 99901, SapperJobs: address(22) }));
  return dir;
}

describe('the home chain of this build', () => {
  it('is compiled in from its deployment record', () => {
    const { files } = source();
    const [suite, ...beside] = files.map(json);
    expect(DEPLOYMENT.chainId).toBe(suite.chainId);
    expect(DEPLOYMENT.startBlock).toBe(suite.startBlock);
    const compiled: Record<string, string> = DEPLOYMENT.contracts;
    for (const name of SUITE) expect(compiled[name]).toBe(suite[name].toLowerCase());
    for (const [name, value] of Object.entries(compiled)) {
      const record = [suite, ...beside].find((file) => typeof file[name] === 'string');
      expect(value).toBe(record[name].toLowerCase());
    }
  });

  it('has no stale generated file', () => {
    expect(sync('--check')).toMatch(/^up to date for .+ \(\d+\), from .+\n$/u);
  });

  it('prints its usage for --help and refuses an option it does not take', () => {
    expect(sync('--help')).toContain('node scripts/sync-deployment.mjs --check');
    expect(() => sync('--chek')).toThrow(/unknown option --chek\. Run node scripts\/sync-deployment\.mjs --help\./u);
  });

  it('carries the facts of its chain', () => {
    expect(HOME).toEqual({
      chainId,
      chainIdHex: home.chainIdHex,
      network: home.network,
      rpc: home.rpc,
      explorer: home.explorer,
      asset: { symbol: home.asset, decimals: 6 },
      logs: { maxSpan: 10_000_000 },
    });
    expect(BigInt(HOME.chainIdHex)).toBe(BigInt(chainId));
    expect(json(join(PACKAGE, 'snap.manifest.json')).description).toContain(home.network);
    expect(json(join(PACKAGE, 'package.json')).description).toContain(home.network);
    expect(readFileSync(join(PACKAGE, 'README.md'), 'utf8')).toContain(`on ${home.network} (chain ${chainId})`);
  });

  it('names every contract it compiles in', () => {
    for (const name of Object.keys(DEPLOYMENT.contracts)) expect(OWN_NAMES[name]).toBe(NAMES[name]);
    expect(Object.keys(DEPLOYMENT.contracts).every((name) => NAMES[name])).toBe(true);
  });
});

describe('choosing the home chain', () => {
  const robinhoodOnly = folder();
  copyFileSync(join(COMMITTED, '4663.json'), join(robinhoodOnly, '4663.json'));
  const elysiumOnly = elysium(folder());
  const both = elysium(folder());
  copyFileSync(join(COMMITTED, '4663.json'), join(both, '4663.json'));
  const elysiumFiles = (dir: string) => ['99901.json', '99901.boost.json', '99901.fix-bond.json', '99901.jobs.json'].map((f) => join(dir, f));

  it('is Elysium while 99901.json exists, with or without a file for Robinhood Chain', () => {
    expect(source({ SNAP_DEPLOYMENTS_DIR: elysiumOnly })).toMatchObject({ chainId: 99901, local: true, files: elysiumFiles(elysiumOnly) });
    expect(source({ SNAP_DEPLOYMENTS_DIR: both })).toMatchObject({ chainId: 99901, local: true, files: elysiumFiles(both) });
  });

  it('is Robinhood Chain in a folder with only its file', () => {
    expect(source({ SNAP_DEPLOYMENTS_DIR: robinhoodOnly })).toMatchObject({ chainId: 4663, local: true, files: [join(robinhoodOnly, '4663.json')] });
  });

  it('follows HOME_CHAIN_ID over the files', () => {
    expect(source({ SNAP_DEPLOYMENTS_DIR: both, HOME_CHAIN_ID: '4663' })).toMatchObject({ chainId: 4663, files: [join(both, '4663.json')] });
    expect(source({ SNAP_DEPLOYMENTS_DIR: both, HOME_CHAIN_ID: '99901' })).toMatchObject({ chainId: 99901, files: elysiumFiles(both) });
    expect(() => source({ SNAP_DEPLOYMENTS_DIR: robinhoodOnly, HOME_CHAIN_ID: '99901' })).toThrow(/99901\.json does not exist/u);
    expect(() => source({ SNAP_DEPLOYMENTS_DIR: elysiumOnly, HOME_CHAIN_ID: '4663' })).toThrow(/4663\.json does not exist/u);
    expect(() => source({ SNAP_DEPLOYMENTS_DIR: both, HOME_CHAIN_ID: '8453' })).toThrow(/not a home chain/u);
  });

  // Robinhood Chain's record stays committed after the move, so a build can still ask for it.
  it('reads contracts/deployments unless told otherwise, and builds for Elysium from it', () => {
    expect(existsSync(join(COMMITTED, '4663.json'))).toBe(true);
    expect(source({})).toEqual({ chainId: 99901, network: 'Elysium', local: false, files: elysiumFiles(COMMITTED) });
    expect(source({ HOME_CHAIN_ID: '4663' })).toEqual({ chainId: 4663, network: 'Robinhood Chain', local: false, files: [join(COMMITTED, '4663.json')] });
  });

  it('refuses to release a build from a local folder', () => {
    expect(() => sync('--release', { SNAP_DEPLOYMENTS_DIR: both })).toThrow(/must not be published/u);
  });
});

describe('what the generator writes', () => {
  it('builds for Elysium from the suite file and the files beside it', () => {
    const dir = elysium(folder());
    const out = printed({ SNAP_DEPLOYMENTS_DIR: dir });
    const module = out['src/deployment.ts']!;
    for (const line of [
      'chainId: 99901,',
      "chainIdHex: '0x1863d',",
      "network: 'Elysium',",
      "rpc: 'https://rpc.elysium.kinetiq.xyz',",
      "explorer: 'https://elysium.kinetiq.xyz',",
      "asset: { symbol: 'USDC', decimals: 6 },",
      'logs: { maxSpan: 10000000 },',
      'startBlock: 12000123,',
      `SapperScope: '${address(1).toLowerCase()}',`,
      `SapperSettlementGate: '${address(3).toLowerCase()}',`,
      `SapperOperators: '${address(8).toLowerCase()}',`,
      `SapperBoost: '${address(20).toLowerCase()}',`,
      `SapperFixBond: '${address(21).toLowerCase()}',`,
      `SapperJobs: '${address(22).toLowerCase()}',`,
    ]) {
      expect(module).toContain(`  ${line}\n`);
    }
    // The generated module is committed, so it names its source without the folder it came from.
    expect(module.split('\n')[0]).toBe(
      '// Generated by scripts/sync-deployment.mjs from a local deployments folder: 99901.json, 99901.boost.json, 99901.fix-bond.json, 99901.jobs.json. Do not edit.',
    );
    expect(JSON.stringify(out)).not.toContain(dir);

    expect(JSON.parse(out['snap.manifest.json']!).description).toBe(
      'Shows whether an Elysium contract you are about to use is watched by Sapper and what its bounty pot holds, and explains Hyperliquid signature requests and CoreWriter actions in plain words.',
    );
    const pkg = JSON.parse(out['package.json']!);
    expect(pkg.description).toBe(
      'See in MetaMask whether an Elysium contract is watched by Sapper and what its bounty pot holds, and read Hyperliquid signature requests and CoreWriter actions in plain words.',
    );
    expect(pkg.keywords).toEqual([...KEYWORDS_BEFORE, 'elysium', ...KEYWORDS_AFTER]);
    const readme = out['README.md']!;
    expect(readme).toContain('Before you confirm a transaction on Elysium,');
    expect(readme).toContain('`SapperScope.entry(target, 99901)`');
    expect(readme).toContain('The USDC in the owner\'s pot');
    expect(homeSection(readme)).not.toMatch(/Robinhood|USDG|4663|\{\{/u);
    // npm shows this README; the note on editing the template is in MAINTAINERS.md.
    expect(readme).not.toContain('<!--');
  });

  it('builds for Robinhood Chain from 4663.json', () => {
    const out = printed({ HOME_CHAIN_ID: '4663' });
    const module = out['src/deployment.ts']!;
    const file = json(join(COMMITTED, '4663.json'));
    for (const line of [
      'chainId: 4663,',
      "chainIdHex: '0x1237',",
      "network: 'Robinhood Chain',",
      "explorer: 'https://robinhoodchain.blockscout.com',",
      "asset: { symbol: 'USDG', decimals: 6 },",
      `startBlock: ${file.startBlock},`,
      ...SUITE.map((name) => `${name}: '${file[name].toLowerCase()}',`),
    ]) {
      expect(module).toContain(`  ${line}\n`);
    }
    expect(module.split('\n')[0]).toBe('// Generated by scripts/sync-deployment.mjs from contracts/deployments: 4663.json. Do not edit.');
    expect(JSON.parse(out['snap.manifest.json']!).description).toBe(
      'Shows whether a Robinhood Chain contract you are about to use is watched by Sapper and what its bounty pot holds, and explains Hyperliquid signature requests and CoreWriter actions in plain words.',
    );
    expect(JSON.parse(out['package.json']!).keywords).toEqual([...KEYWORDS_BEFORE, 'robinhood-chain', ...KEYWORDS_AFTER]);
    expect(homeSection(out['README.md']!)).not.toMatch(/Elysium|USDC|99901|\{\{/u);
    expect(out['README.md']).not.toMatch(/\{\{/u);
  });

  it('builds for Elysium from 99901.json and the files beside it', () => {
    const module = printed({ HOME_CHAIN_ID: '99901' })['src/deployment.ts']!;
    const suite = json(join(COMMITTED, '99901.json'));
    const beside = { SapperBoost: 'boost', SapperFixBond: 'fix-bond', SapperJobs: 'jobs' };
    for (const line of [
      'chainId: 99901,',
      "network: 'Elysium',",
      "asset: { symbol: 'USDC', decimals: 6 },",
      `startBlock: ${suite.startBlock},`,
      ...[...SUITE, 'SapperOperators'].map((name) => `${name}: '${suite[name].toLowerCase()}',`),
      ...Object.entries(beside).map(([name, suffix]) => `${name}: '${json(join(COMMITTED, `99901.${suffix}.json`))[name].toLowerCase()}',`),
    ]) {
      expect(module).toContain(`  ${line}\n`);
    }
    expect(module.split('\n')[0]).toBe(
      '// Generated by scripts/sync-deployment.mjs from contracts/deployments: 99901.json, 99901.boost.json, 99901.fix-bond.json, 99901.jobs.json. Do not edit.',
    );
  });

  it('leaves out the contracts a deployment does not have', () => {
    const dir = elysium(folder(), { SapperOperators: undefined });
    for (const suffix of ['boost', 'jobs']) rmSync(join(dir, `99901.${suffix}.json`));
    const module = printed({ SNAP_DEPLOYMENTS_DIR: dir })['src/deployment.ts']!;
    expect(module).toContain('SapperFixBond');
    expect(module).not.toMatch(/SapperOperators|SapperBoost|SapperJobs/u);
  });

  it('refuses a file that is not the home chain it names', () => {
    const settings = (suite: Record<string, unknown>) => ({ SNAP_DEPLOYMENTS_DIR: elysium(folder(), suite) });
    expect(() => printed(settings({ chainId: 4663 }))).toThrow(/is a chain 4663 deployment/u);
    expect(() => printed(settings({ asset: address(9) }))).toThrow(/not Elysium's USDC/u);
    expect(() => printed(settings({ SapperBountyPot: undefined }))).toThrow(/SapperBountyPot missing/u);
    expect(() => printed(settings({ startBlock: 0 }))).toThrow(/has no startBlock/u);
    expect(() => printed(settings({ SapperSettlementGate: address(30) }))).toThrow(/belongs to another settlement gate/u);
  });
});
