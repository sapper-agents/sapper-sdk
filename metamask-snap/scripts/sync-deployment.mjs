// Generates everything the Snap compiles in for its home chain: src/deployment.ts, and the chain's
// name in snap.manifest.json, package.json and README.md. Runs before every build.
//
// Home chain: HOME_CHAIN_ID when set; otherwise Elysium, where Sapper settles, or Robinhood Chain in a
// folder without 99901.json. SNAP_DEPLOYMENTS_DIR names another folder of deployment files, for a build
// against a local chain; --release refuses such a build.
//
//   node scripts/sync-deployment.mjs            write the generated files
//   node scripts/sync-deployment.mjs --check    exit 1 if one of them is stale
//   node scripts/sync-deployment.mjs --release  --check, and the source must be contracts/deployments
//   node scripts/sync-deployment.mjs --source   print the home chain and its deployment files as JSON
//   node scripts/sync-deployment.mjs --print    print the generated files as JSON and write nothing
//   node scripts/sync-deployment.mjs --help     print this usage and write nothing
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const USAGE = `Writes the files the Snap compiles in for its home chain from Sapper's deployment record:
src/deployment.ts, and the chain's name in snap.manifest.json, package.json and README.md.

  node scripts/sync-deployment.mjs            write the generated files
  node scripts/sync-deployment.mjs --check    exit 1 if one of them is stale, and write nothing
  node scripts/sync-deployment.mjs --release  --check, and the record must be contracts/deployments
  node scripts/sync-deployment.mjs --source   print the home chain and its deployment files as JSON
  node scripts/sync-deployment.mjs --print    print the generated files as JSON and write nothing
  node scripts/sync-deployment.mjs --help     print this and write nothing

HOME_CHAIN_ID picks the home chain (99901 or 4663). Without it the build is for Elysium,
or for Robinhood Chain from a folder without 99901.json. SNAP_DEPLOYMENTS_DIR reads another folder of
deployment files, for a build against a local chain.`;
const FLAGS = ['--check', '--release', '--source', '--print', '--help'];
const COMMITTED = resolve(PACKAGE, '..', 'contracts', 'deployments');

// What a deployment file does not say about its chain. `maxSpan` is the widest eth_getLogs block range
// the chain's public RPC answers for a query filtered by address and topic, measured 2026-11-28:
// Robinhood Chain refuses 10,000,001 blocks; Elysium answered its whole history (11.9M blocks) and
// names no range limit for filtered queries. Both refuse a response of more than 10,000 logs.
const HOMES = {
  4663: {
    network: 'Robinhood Chain',
    contract: 'a Robinhood Chain contract',
    keyword: 'robinhood-chain',
    rpc: 'https://rpc.mainnet.chain.robinhood.com',
    explorer: 'https://robinhoodchain.blockscout.com',
    native: 'ETH',
    asset: { symbol: 'USDG', decimals: 6, address: '0x5fc5360d0400a0fd4f2af552add042d716f1d168' },
    logs: { maxSpan: 10_000_000 },
  },
  99901: {
    network: 'Elysium',
    contract: 'an Elysium contract',
    keyword: 'elysium',
    rpc: 'https://rpc.elysium.kinetiq.xyz',
    explorer: 'https://elysium.kinetiq.xyz',
    native: 'HYPE',
    asset: { symbol: 'USDC', decimals: 6, address: '0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65' },
    logs: { maxSpan: 10_000_000 },
  },
};
// The current home first: Elysium, where Sapper settles. Robinhood Chain's record stays committed, so
// HOME_CHAIN_ID=4663 still builds for it.
const PREFERENCE = [99901, 4663];

const SUITE = [
  'SapperScope',
  'SapperBountyPot',
  'SapperSettlementGate',
  'SapperCheckerNet',
  'SapperReceiptLog',
  'SapperValidationRegistry',
  'SapperBurnBuffer',
];
// Deployments from before the operator registry have no SapperOperators.
const OPTIONAL = ['SapperOperators'];
// Contracts deployed beside the suite, each in <chain>.<suffix>.json. A missing file means the
// feature is off.
const BESIDE = { boost: 'SapperBoost', 'fix-bond': 'SapperFixBond', jobs: 'SapperJobs' };

const isAddress = (v) => typeof v === 'string' && /^0x[0-9a-fA-F]{40}$/u.test(v);
const json = (file) => JSON.parse(readFileSync(file, 'utf8'));

function resolveHome(env = process.env) {
  const local = Boolean(env.SNAP_DEPLOYMENTS_DIR);
  const dir = local ? resolve(env.SNAP_DEPLOYMENTS_DIR) : COMMITTED;
  const wanted = env.HOME_CHAIN_ID ? Number(env.HOME_CHAIN_ID) : undefined;
  const id = wanted ?? PREFERENCE.find((chain) => existsSync(join(dir, `${chain}.json`)));
  if (id === undefined) throw new Error(`no deployment file for ${PREFERENCE.join(' or ')} in ${dir}`);
  const facts = HOMES[id];
  if (!facts) throw new Error(`HOME_CHAIN_ID=${env.HOME_CHAIN_ID} is not a home chain: use ${PREFERENCE.join(' or ')}`);
  const file = join(dir, `${id}.json`);
  if (!existsSync(file)) throw new Error(`HOME_CHAIN_ID=${id}, but ${file} does not exist`);

  const d = json(file);
  if (d.chainId !== id) throw new Error(`${file} is a chain ${d.chainId} deployment`);
  if (!Number.isSafeInteger(d.startBlock) || d.startBlock <= 0) throw new Error(`${file} has no startBlock`);
  // Files written before the settlement asset was configurable name it `usdg`.
  const asset = d.asset ?? d.usdg;
  if (!isAddress(asset) || asset.toLowerCase() !== facts.asset.address) {
    throw new Error(`${file} settles in ${asset}, not ${facts.network}'s ${facts.asset.symbol} (${facts.asset.address})`);
  }

  const contracts = {};
  const take = (from, name, source) => {
    if (!isAddress(from[name])) throw new Error(`${name} missing from ${source}`);
    contracts[name] = from[name].toLowerCase();
  };
  for (const name of SUITE) take(d, name, file);
  for (const name of OPTIONAL) if (d[name] !== undefined) take(d, name, file);

  const files = [file];
  for (const [suffix, name] of Object.entries(BESIDE)) {
    const beside = join(dir, `${id}.${suffix}.json`);
    if (!existsSync(beside)) continue;
    const b = json(beside);
    if (b.chainId !== id) throw new Error(`${beside} is a chain ${b.chainId} deployment`);
    if (b.gate !== undefined && String(b.gate).toLowerCase() !== contracts.SapperSettlementGate) {
      throw new Error(`${beside} belongs to another settlement gate (${b.gate})`);
    }
    take(b, name, beside);
    files.push(beside);
  }

  const names = files.map((f) => basename(f)).join(', ');
  return {
    id,
    ...facts,
    local,
    files,
    startBlock: d.startBlock,
    contracts,
    // Never a path outside the repository: this line is committed.
    label: local ? `a local deployments folder: ${names}` : `contracts/deployments: ${names}`,
  };
}

function moduleSource(h) {
  return [
    `// Generated by scripts/sync-deployment.mjs from ${h.label}. Do not edit.`,
    'export const HOME = {',
    `  chainId: ${h.id},`,
    `  chainIdHex: '0x${h.id.toString(16)}',`,
    `  network: '${h.network}',`,
    `  rpc: '${h.rpc}',`,
    `  explorer: '${h.explorer}',`,
    `  asset: { symbol: '${h.asset.symbol}', decimals: ${h.asset.decimals} },`,
    `  logs: { maxSpan: ${h.logs.maxSpan} },`,
    '} as const;',
    '',
    'export const DEPLOYMENT = {',
    `  chainId: ${h.id},`,
    `  startBlock: ${h.startBlock},`,
    '  contracts: {',
    ...Object.entries(h.contracts).map(([name, address]) => `    ${name}: '${address}',`),
    '  },',
    '} as const;',
    '',
  ].join('\n');
}

const pretty = (value) => `${JSON.stringify(value, null, 2)}\n`;

function outputs(h) {
  const at = (name) => join(PACKAGE, name);
  const manifest = json(at('snap.manifest.json'));
  manifest.description = `Shows whether ${h.contract} you are about to use is watched by Sapper, and what its bounty pot holds.`;
  const pkg = json(at('package.json'));
  pkg.description = `See in MetaMask whether ${h.contract} is watched by Sapper and what its bounty pot holds.`;
  const keywords = new Set(Object.values(HOMES).map((home) => home.keyword));
  pkg.keywords = pkg.keywords.map((k) => (keywords.has(k) ? h.keyword : k));
  const readme = readFileSync(at('scripts/readme.template.md'), 'utf8')
    .replaceAll('{{network}}', h.network)
    .replaceAll('{{asset}}', h.asset.symbol)
    .replaceAll('{{chainIdHex}}', `0x${h.id.toString(16)}`)
    .replaceAll('{{chainId}}', String(h.id))
    .replaceAll('{{rpc}}', h.rpc)
    .replaceAll('{{explorer}}', h.explorer)
    .replaceAll('{{native}}', h.native);
  return {
    'src/deployment.ts': moduleSource(h),
    'snap.manifest.json': pretty(manifest),
    'package.json': pretty(pkg),
    'README.md': readme,
  };
}

function main(args) {
  const unknown = args.find((a) => !FLAGS.includes(a));
  if (unknown) throw new Error(`unknown option ${unknown}. Run node scripts/sync-deployment.mjs --help.`);
  if (args.includes('--help')) {
    console.log(USAGE);
    return;
  }
  const home = resolveHome();
  if (args.includes('--source')) {
    console.log(JSON.stringify({ chainId: home.id, network: home.network, local: home.local, files: home.files }));
    return;
  }
  if (args.includes('--print')) {
    console.log(JSON.stringify(outputs(home)));
    return;
  }
  const release = args.includes('--release');
  if (release && home.local) {
    throw new Error('SNAP_DEPLOYMENTS_DIR is set: this build reads a local deployment and must not be published');
  }
  const check = release || args.includes('--check');

  const stale = [];
  for (const [name, content] of Object.entries(outputs(home))) {
    const file = join(PACKAGE, name);
    if (existsSync(file) && readFileSync(file, 'utf8') === content) continue;
    stale.push(name);
    if (!check) writeFileSync(file, content);
  }
  if (check && stale.length) throw new Error(`stale for ${home.network}: ${stale.join(', ')}. Run npm run build.`);
  const from = `${home.network} (${home.id}), from ${home.label}`;
  console.log(!check && stale.length ? `updated ${stale.join(', ')} for ${from}` : `up to date for ${from}`);
}

try {
  main(process.argv.slice(2));
} catch (error) {
  console.error(`sync-deployment: ${error.message}`);
  process.exit(1);
}
