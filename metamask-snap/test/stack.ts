// A local stand-in for the build's home chain: anvil with that chain id, Sapper's contracts deployed by
// the repo's own scripts at the addresses compiled into the Snap, and a handful of contracts in every
// state the Snap reports. Findings go through the real flow: bond, claim, a draw in a later block,
// commit, reveal, finalize, rating, review, settlement. Anvil's published dev keys only.
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import {
  createPublicClient,
  createTestClient,
  createWalletClient,
  encodeAbiParameters,
  erc20Abi,
  getAbiItem,
  getContractAddress,
  http,
  keccak256,
  toEventSelector,
  toHex,
  type Abi,
  type AbiEvent,
  type AbiFunction,
  type AbiParameter,
  type Address,
  type Hex,
} from 'viem';
import { mnemonicToAccount } from 'viem/accounts';

import { DEPLOYMENT } from '../src/deployment';

const PACKAGE = join(__dirname, '..');
const ROOT = join(PACKAGE, '..');
const CONTRACTS = join(ROOT, 'contracts');
const FIXTURES = join(ROOT, 'fixtures');
const MNEMONIC = 'test test test test test test test test test test test junk';
const DAY = 86_400;
const TREASURY = '0x000000000000000000000000000000000000bEEF';
// SapperBountyPot storage slot of `gate` (forge inspect SapperBountyPot storageLayout).
const POT_GATE_SLOT = 3;
const UNIT = 10n ** 6n;

const ELYSIUM = 99901;
// Where DeployElysium.s.sol expects Elysium's USDC and Safe's proxy factory.
const ELYSIUM_USDC = '0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65';
const SAFE_FACTORY = '0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67';
// A local Elysium starts near the real chain's height (11.9M blocks on 2026-11-28). A fresh deployment
// starts the admin key at nonce forty, which keeps its addresses clear of the recorded ones: the same key
// created the suite at the same nonces on both chains, so both records name the same addresses.
const LOCAL_ELYSIUM_GENESIS = 12_000_000;
const LOCAL_ADMIN_NONCE = 40;

// Dev account numbers. The holder owns both tokens' supply and governs the gates the pot moves to.
const HOLDER = 0;
const CLIENT = 1;
const KEEPER = 2;
const CHECKERS = [3, 4, 5];
const BREAKER = 6;
const EMPTY_CLIENT = 7;
const STRANGER = 8;
const LEAVER = 9;
const SAFE_OWNERS = [11, 12, 13];
const JOBS_PROVIDER = 14;
const BUSY_CLIENT = 15;
const ATTESTER = 16;
const LOCK_CLIENT = 17;
const ACCOUNTS = 18;

export const SEVERITY = { Low: 0, Medium: 1, High: 2, Critical: 3 } as const;
// SapperSettlementGate.Status, in the order the contract declares it.
export const STATUS = { None: 0, Claimed: 1, Confirmed: 2, Review: 3, Disputed: 4, Settled: 5, Rejected: 6, Expired: 7 } as const;

// What the Snap decodes by hand, read from the compiled contracts so a test can hold the two together.
export type Interface = {
  selectors: Record<string, Hex>;
  topics: Record<string, Hex>;
  entry: string[];
  table: string[];
  findingClaimed: string[];
  gateSet: string[];
  status: string;
};

export type Stack = {
  url: string;
  pid: number;
  chainId: number;
  watched: Address;
  emptyPot: Address;
  unwatched: Address;
  optedOut: Address;
  account: Address;
  client: Address;
  emptyClient: Address;
  // Gates the pot moved to after the one compiled into the Snap.
  secondGate: Address;
  currentGate: Address;
  guardian: Address;
  // A contract with a finding in every status settlement does not reach, and its own bounty table.
  busy: Address;
  busyClient: Address;
  // The chain on which the busy client also registered the watched contract's address.
  remoteChainId: number;
  // A contract funded below its Critical price, with two Breaker bonds already posted on the current
  // gate, and what a test needs to take both claims through their life with real calls.
  lifecycle: {
    target: Address;
    client: Address;
    gate: Address;
    net: Address;
    claims: [Hex, Hex];
    keeper: Address;
    breaker: Address;
    holder: Address;
    abi: { gate: Abi; net: Abi; pot: Abi };
  };
  findings: { label: string; gate: Address; id: Hex; status: number }[];
  interface: Interface;
};

type Artifact = { abi: Abi; bytecode: Hex; deployedBytecode: Hex; methodIdentifiers: Record<string, string> };
type Gate = { gate: Address; net: Address };
type Suite = { deployer: Address; contracts: Record<string, Address>; asset: Address; stake: Address; files: string[] };

const account = (i: number) => mnemonicToAccount(MNEMONIC, { addressIndex: i });
const port = () => Number(process.env.SNAP_ANVIL_PORT ?? 18513);

// One file per port, so two checkouts can run their tests at the same time.
export const stackFile = () => join(tmpdir(), `sapper-snap-stack-${port()}.json`);

async function answers(url: string) {
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}',
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function waitFor(url: string) {
  for (let i = 0; i < 100; i++) {
    if (await answers(url)) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('anvil did not start');
}

// The deploy scripts read their settings from the environment, so forge gets only what is named here.
function forge(args: string[], settings: Record<string, string> = {}) {
  const kept = Object.entries(process.env).filter(([name]) => /^(PATH|HOME|TMPDIR|FOUNDRY_.+|SVM_.+)$/u.test(name));
  try {
    execFileSync('forge', args, { stdio: 'pipe', env: { ...Object.fromEntries(kept), ...settings } });
  } catch (error) {
    const { stdout, stderr } = error as { stdout?: Buffer; stderr?: Buffer };
    throw new Error(`forge ${args.slice(0, 2).join(' ')} failed:\n${stdout ?? ''}${stderr ?? ''}`);
  }
}

function artifact(root: string, file: string, name: string): Artifact {
  const a = JSON.parse(readFileSync(join(root, 'out', file, `${name}.json`), 'utf8'));
  return {
    abi: a.abi,
    bytecode: a.bytecode.object,
    deployedBytecode: a.deployedBytecode.object,
    methodIdentifiers: a.methodIdentifiers,
  };
}

// The deploy scripts write deployments/<chain>.json, so they run on a scratch copy of contracts/ and
// the committed files are never touched. DeployElysium reads the keeper from 4663.json.
function scratchContracts() {
  const dir = mkdtempSync(join(tmpdir(), 'sapper-snap-contracts-'));
  for (const entry of ['src', 'script', 'vendor', 'dependencies', 'foundry.toml', 'remappings.txt', 'soldeer.lock']) {
    cpSync(join(CONTRACTS, entry), join(dir, entry), { recursive: true });
  }
  cpSync(join(CONTRACTS, 'test', 'mocks'), join(dir, 'test', 'mocks'), { recursive: true });
  mkdirSync(join(dir, 'deployments'));
  copyFileSync(join(CONTRACTS, 'deployments', '4663.json'), join(dir, 'deployments', '4663.json'));
  try {
    forge(['build', '--root', dir]);
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  return dir;
}

type Local = Awaited<ReturnType<typeof connect>>;

function connect(url: string, chainId: number) {
  const chain = {
    id: chainId,
    name: `Local chain ${chainId}`,
    nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    rpcUrls: { default: { http: [url] } },
  } as const;
  const transport = http(url);
  const pub = createPublicClient({ chain, transport, pollingInterval: 50, cacheTime: 0 });
  const test = createTestClient({ chain, mode: 'anvil', transport });
  const wallet = (i: number) => createWalletClient({ chain, transport, account: account(i) });

  const mined = async (hash: Hex) => {
    const receipt = await pub.waitForTransactionReceipt({ hash });
    if (receipt.status !== 'success') throw new Error(`transaction ${hash} reverted`);
    return receipt;
  };
  const deploy = async (from: number, a: Artifact, args: unknown[] = []) =>
    (await mined(await wallet(from).deployContract({ abi: a.abi, bytecode: a.bytecode, args } as never)))
      .contractAddress as Address;
  const send = async (from: number, address: Address, abi: Abi, functionName: string, args: unknown[] = []) =>
    mined(await wallet(from).writeContract({ address, abi, functionName, args } as never));
  const read = <T>(address: Address, abi: Abi, functionName: string, args: unknown[] = []) =>
    pub.readContract({ address, abi, functionName, args } as never) as Promise<T>;
  // Sends as an address anvil signs for: the account that deployed the real suite has no key here.
  const sendAs = async (from: Address, address: Address, abi: Abi, functionName: string, args: unknown[]) => {
    await test.impersonateAccount({ address: from });
    const as = createWalletClient({ chain, transport, account: from });
    await mined(await as.writeContract({ address, abi, functionName, args } as never));
  };
  const warp = async (seconds: number) => {
    await test.increaseTime({ seconds });
    await test.mine({ blocks: 1 });
  };
  return { url, chain, pub, test, wallet, mined, deploy, send, read, sendAs, warp };
}

async function launch<T>(chainId: number, genesisBlock: number, keep: boolean, run: (c: Local, contracts: string) => Promise<T>) {
  const contracts = scratchContracts();
  // Anvil counts on from the genesis timestamp; this lands the last block about an hour before now.
  const genesisTime = Math.floor(Date.now() / 1000) - (21 * DAY + 3 * 3600);
  const genesis = join(contracts, 'genesis.json');
  writeFileSync(
    genesis,
    JSON.stringify({
      config: { chainId },
      number: toHex(genesisBlock),
      timestamp: toHex(genesisTime),
      gasLimit: '0x1c9c380',
      difficulty: '0x0',
      baseFeePerGas: '0x3b9aca00',
      alloc: {},
    }),
  );

  const url = `http://127.0.0.1:${port()}`;
  if (await answers(url)) {
    rmSync(contracts, { recursive: true, force: true });
    throw new Error(`port ${port()} is already in use; set SNAP_ANVIL_PORT`);
  }
  const anvil: ChildProcess = spawn(
    'anvil',
    ['--port', String(port()), '--host', '127.0.0.1', '--init', genesis, '--accounts', String(ACCOUNTS), '--silent'],
    { stdio: 'ignore', detached: true },
  );
  anvil.unref();
  try {
    await waitFor(url);
    const result = await run(connect(url, chainId), contracts);
    if (!keep) anvil.kill();
    return { result, pid: anvil.pid! };
  } catch (error) {
    anvil.kill();
    throw error;
  } finally {
    rmSync(contracts, { recursive: true, force: true });
  }
}

// The account's nonce when it created `address`.
function nonceAt(deployer: Address, address: string, name: string) {
  for (let nonce = 0n; nonce < 5_000n; nonce++) {
    if (getContractAddress({ from: deployer, nonce }).toLowerCase() === address.toLowerCase()) return Number(nonce);
  }
  throw new Error(`${name} at ${address} was not created by ${deployer}, so the local chain cannot place it`);
}

/**
 * Runs the release's deploy scripts as `deployer`, an address anvil signs for. With `wanted`, the
 * addresses a build has compiled in, each contract is created at the nonce that gives that address,
 * and the deploy fails if one differs. Elysium gets the launch-day sequence: treasury Safe,
 * DeployElysium, then the contracts beside the suite.
 */
async function deploySuite(c: Local, root: string, deployer: Address, wanted: Record<string, string> | null): Promise<Suite> {
  const elysium = c.chain.id === ELYSIUM;
  const usdg = artifact(root, 'Mocks.sol', 'MockUSDG');
  const holder = account(HOLDER).address;
  const settings: Record<string, string> = {
    KEEPER: account(KEEPER).address,
    SAPPER_CHECKERS: CHECKERS.map((i) => account(i).address).join(','),
    CONTROL_ATTESTER: account(ATTESTER).address,
  };
  // forge keeps what it reads from an RPC in a cache keyed by chain id and block number, shared by
  // every checkout on the machine. This chain reuses a real chain's id and block numbers, so the cache
  // stays off: nothing stale is read and nothing local is left for a fork of the real chain to find.
  const script = (name: string, sender: Address, extra: Record<string, string> = {}) =>
    forge(
      [
        'script', join(root, 'script', `${name}.s.sol`), '--root', root, '--rpc-url', c.url,
        '--unlocked', '--sender', sender, '--broadcast', '--slow', '--legacy', '--no-storage-caching',
      ],
      { ...settings, ...extra },
    );
  const written = (suffix = '') => join(root, 'deployments', `${c.chain.id}${suffix}.json`);
  // Runs a deploy script and returns the file it wrote. With `wanted`, the contract the file calls
  // `name` lands at its compiled-in address: the script runs once to show how many transactions it
  // sends before creating that contract, the chain is rolled back, and it runs again from the nonce
  // that fits.
  const run = async (scriptName: string, name: string, suffix: string, extra: Record<string, string> = {}) => {
    const once = () => {
      script(scriptName, deployer, extra);
      return JSON.parse(readFileSync(written(suffix), 'utf8')) as Record<string, Address>;
    };
    if (!wanted) return once();
    const id = await c.test.snapshot();
    const before = await c.pub.getTransactionCount({ address: deployer });
    const lead = nonceAt(deployer, once()[name]!, name) - before;
    await c.test.revert({ id });
    const nonce = nonceAt(deployer, wanted[name]!, name) - lead;
    if (nonce < 0) throw new Error(`${name} is at nonce ${nonce + lead} of ${deployer}, but ${scriptName} sends ${lead} transactions first`);
    await c.test.setNonce({ address: deployer, nonce });
    return once();
  };

  let asset: Address;
  let stake: Address;
  if (elysium) {
    const stable = await c.deploy(HOLDER, usdg);
    await c.test.setCode({ address: ELYSIUM_USDC, bytecode: (await c.pub.getCode({ address: stable }))! });
    await c.test.setCode({ address: SAFE_FACTORY, bytecode: artifact(root, 'Mocks.sol', 'MockSafeFactory').deployedBytecode });
    asset = ELYSIUM_USDC;
    stake = await c.deploy(HOLDER, artifact(root, 'Mocks.sol', 'MockSapr'));
    Object.assign(settings, {
      SAPR_TOKEN: stake,
      TREASURY_SAFE_OWNERS: SAFE_OWNERS.map((i) => account(i).address).join(','),
    });
    // The Safe first and from another key, so the suite script sends as few transactions before
    // SapperScope here as it can have sent in the real deployment, which may have found its Safe in place.
    script('DeploySafe', holder);
  } else {
    asset = stake = await c.deploy(HOLDER, usdg);
    const identity = await c.deploy(HOLDER, artifact(root, 'Mocks.sol', 'MockIdentity'));
    Object.assign(settings, {
      SETTLEMENT_TOKEN: asset,
      TREASURY,
      GUARDIAN: holder,
      RESOLVER: holder,
      IDENTITY_REGISTRY: identity,
      MIN_STAKE: String(100n * UNIT),
    });
  }
  // The holder's float of the settlement asset. Where that token is also the stake token, its supply
  // sets the claim bonds when a gate is deployed: one million gives 500, 200 and 50. Nothing is
  // minted after this, so every later gate gets the same bonds.
  await c.send(HOLDER, asset, usdg.abi, 'mint', [holder, 1_000_000n * UNIT]);

  await c.test.impersonateAccount({ address: deployer });
  await c.test.setBalance({ address: deployer, value: 10n ** 20n });
  if (!wanted) await c.test.setNonce({ address: deployer, nonce: LOCAL_ADMIN_NONCE });
  const contracts = await run(elysium ? 'DeployElysium' : 'Deploy', 'SapperScope', '');
  const files = [written()];

  const beside = async (name: string, suffix: string, scriptName: string, extra: Record<string, string> = {}) => {
    if (wanted ? !wanted[name] : !elysium) return false;
    if (!elysium) throw new Error(`${name} is compiled in, but the local chain deploys it for an Elysium build only`);
    contracts[name] = (await run(scriptName, name, suffix, extra))[name]!;
    files.push(written(suffix));
    return true;
  };
  if (await beside('SapperBoost', '.boost', 'DeployBoost')) {
    const { abi } = artifact(root, 'SapperSettlementGate.sol', 'SapperSettlementGate');
    await c.sendAs(deployer, contracts.SapperSettlementGate!, abi, 'setBoost', [contracts.SapperBoost]);
  }
  await beside('SapperFixBond', '.fix-bond', 'DeployFixBond');
  await beside('SapperJobs', '.jobs', 'DeployJobs', { PROVIDER: account(JOBS_PROVIDER).address });

  for (const [name, address] of Object.entries(wanted ?? {})) {
    if (contracts[name]?.toLowerCase() !== address) {
      throw new Error(`${name} deployed at ${contracts[name]}, expected ${address}`);
    }
  }
  return { deployer, contracts, asset, stake, files };
}

const parameter = (p: AbiParameter & { indexed?: boolean }) => `${p.name} ${p.type}${p.indexed ? ' indexed' : ''}`;

function interfaceOf(root: string): Interface {
  const scope = artifact(root, 'SapperScope.sol', 'SapperScope');
  const pot = artifact(root, 'SapperBountyPot.sol', 'SapperBountyPot');
  const gate = artifact(root, 'SapperSettlementGate.sol', 'SapperSettlementGate');
  const selector = (a: Artifact, signature: string) => {
    const id = a.methodIdentifiers[signature];
    if (!id) throw new Error(`the compiled contracts have no ${signature}`);
    return `0x${id}` as Hex;
  };
  const fn = (a: Artifact, name: string) => getAbiItem({ abi: a.abi, name }) as AbiFunction;
  const event = (a: Artifact, name: string) => getAbiItem({ abi: a.abi, name }) as AbiEvent;
  const components = (a: Artifact, name: string) =>
    (fn(a, name).outputs[0] as AbiParameter & { components: AbiParameter[] }).components.map(parameter);
  return {
    selectors: {
      entry: selector(scope, 'entry(address,uint64)'),
      unlockedBalance: selector(pot, 'unlockedBalance(address)'),
      lockedBalance: selector(pot, 'lockedBalance(address)'),
      table: selector(pot, 'table(address)'),
      gate: selector(pot, 'gate()'),
      status: selector(gate, 'status(bytes32)'),
      claimsPaused: selector(gate, 'claimsPaused()'),
      setClaimsPaused: selector(gate, 'setClaimsPaused(bool)'),
    },
    topics: {
      findingClaimed: toEventSelector(event(gate, 'FindingClaimed')),
      gateSet: toEventSelector(event(pot, 'GateSet')),
    },
    entry: components(scope, 'entry'),
    table: components(pot, 'table'),
    findingClaimed: event(gate, 'FindingClaimed').inputs.map(parameter),
    gateSet: event(pot, 'GateSet').inputs.map(parameter),
    status: (fn(gate, 'status').outputs[0] as AbiParameter & { internalType: string }).internalType,
  };
}

async function populate(c: Local, root: string, suite: Suite): Promise<Omit<Stack, 'url' | 'pid' | 'chainId' | 'interface'>> {
  const chainId = BigInt(c.chain.id);
  const remoteChainId = c.chain.id === ELYSIUM ? 4663 : ELYSIUM;
  const scope = suite.contracts.SapperScope!;
  const pot = suite.contracts.SapperBountyPot!;
  const first: Gate = { gate: suite.contracts.SapperSettlementGate!, net: suite.contracts.SapperCheckerNet! };
  const abi = {
    scope: artifact(root, 'SapperScope.sol', 'SapperScope').abi,
    pot: artifact(root, 'SapperBountyPot.sol', 'SapperBountyPot').abi,
    gate: artifact(root, 'SapperSettlementGate.sol', 'SapperSettlementGate').abi,
    net: artifact(root, 'SapperCheckerNet.sol', 'SapperCheckerNet').abi,
  };
  const proxy = artifact(FIXTURES, 'Bugs.sol', 'Proxy');
  const v1 = artifact(FIXTURES, 'Bugs.sol', 'VaultV1');
  const v2 = artifact(FIXTURES, 'Bugs.sol', 'VaultV2');
  const rules = keccak256(toHex('withdraw only by owner'));
  const breaker = account(BREAKER).address;
  const findings: Stack['findings'] = [];

  const pay = (token: Address, to: Address, amount: bigint) => c.send(HOLDER, token, erc20Abi, 'transfer', [to, amount]);
  const vault = async (owner: number, upgradeable: boolean) => {
    const impl = await c.deploy(owner, v1);
    const target = upgradeable ? await c.deploy(owner, proxy, [impl]) : impl;
    await c.send(owner, target, v1.abi, 'init', [account(owner).address]);
    return target;
  };
  const optIn = (client: number, target: Address) =>
    c.send(client, scope, abi.scope, 'optIn', [target, chainId, rules, account(client).address, '0x']);
  const fund = async (client: number, amount: bigint) => {
    await pay(suite.asset, account(client).address, amount);
    await c.send(client, suite.asset, erc20Abi, 'approve', [pot, amount]);
    await c.send(client, pot, abi.pot, 'fund', [amount]);
  };
  // The three Checkers stake the minimum. `flag` marks them Sapper-run, which a net deployed by the
  // suite script already did: no contract here is open to outside operators, so every round draws
  // Sapper-run Checkers only.
  const staff = async (net: Address, flag: boolean) => {
    const minStake = await c.read<bigint>(net, abi.net, 'minStake');
    for (const i of CHECKERS) {
      await pay(suite.stake, account(i).address, minStake);
      await c.send(i, suite.stake, erc20Abi, 'approve', [net, minStake]);
      await c.send(i, net, abi.net, 'stake', [minStake]);
      if (flag) await c.send(HOLDER, net, abi.net, 'setSapperRun', [account(i).address, true]);
    }
  };

  /**
   * One finding, as far as `to` says: the Breaker bonds the severity it claims, the keeper claims, the
   * round is drawn in a later block, the drawn Checkers commit and reveal `passed`, the round is
   * finalized and the keeper rates it. Returns the finding id.
   */
  const finding = async (
    label: string,
    target: Address,
    o: { on: Gate; claimed: number; passed?: boolean; rated?: number; drawOnly?: boolean; chain?: bigint },
  ) => {
    const id = keccak256(toHex(`finding ${label}`));
    const bond = await c.read<bigint>(o.on.gate, abi.gate, 'bondFor', [o.claimed]);
    await pay(suite.stake, breaker, bond);
    await c.send(BREAKER, suite.stake, erc20Abi, 'approve', [o.on.gate, bond]);
    await c.send(BREAKER, o.on.gate, abi.gate, 'postBond', [id, o.claimed]);
    const head = await c.pub.getBlockNumber();
    await c.send(KEEPER, o.on.gate, abi.gate, 'claim', [id, target, o.chain ?? chainId, head, keccak256(toHex(`bundle ${label}`)), breaker, 0n, 0]);
    // The claim only requests the round. Its seed is the hash of the claim's block, so the draw waits for the next one.
    await c.test.mine({ blocks: 1 });
    await c.send(HOLDER, o.on.net, abi.net, 'draw', [id]);
    const record = (status: number) => findings.push({ label, gate: o.on.gate, id, status });
    if (o.drawOnly) {
      record(STATUS.Claimed);
      return id;
    }

    const passed = o.passed ?? true;
    const { assigned } = await c.read<{ assigned: Address[] }>(o.on.net, abi.net, 'round', [id]);
    const drawn = assigned.map((a) => CHECKERS.find((i) => account(i).address === a)!);
    const result = keccak256(toHex(`result ${label}`));
    const salt = keccak256(toHex(`salt ${label}`));
    for (const i of drawn) {
      const commitment = keccak256(
        encodeAbiParameters(
          [{ type: 'bytes32' }, { type: 'address' }, { type: 'bool' }, { type: 'bytes32' }, { type: 'bytes32' }],
          [id, account(i).address, passed, result, salt],
        ),
      );
      await c.send(i, o.on.net, abi.net, 'commit', [id, commitment]);
    }
    for (const i of drawn) await c.send(i, o.on.net, abi.net, 'reveal', [id, passed, result, salt]);
    await c.send(HOLDER, o.on.net, abi.net, 'finalize', [id]);
    if (o.rated === undefined) {
      record(passed ? STATUS.Confirmed : STATUS.Rejected);
      return id;
    }
    await c.send(KEEPER, o.on.gate, abi.gate, 'rate', [id, o.rated, keccak256(toHex(`root cause ${label}`)), [breaker], [10_000]]);
    record(STATUS.Review);
    return id;
  };
  const closed = (id: Hex, status: number) => {
    findings.find((f) => f.id === id)!.status = status;
  };

  await staff(first.net, false);

  // Upgraded more than a week before the Snap reads it.
  const unwatched = await vault(STRANGER, true);
  await c.send(STRANGER, unwatched, proxy.abi, 'upgradeTo', [await c.deploy(STRANGER, v2)]);

  // A second client with its own bounty table. Its first finding is never replayed and never rated,
  // so its lock runs out with the rating window and the pot refunds it.
  const busy = await vault(BUSY_CLIENT, false);
  await optIn(BUSY_CLIENT, busy);
  await c.send(BUSY_CLIENT, pot, abi.pot, 'setTable', [{ crit: 20_000n * UNIT, high: 5_000n * UNIT, med: 1_000n * UNIT, low: 100n * UNIT }]);
  await fund(BUSY_CLIENT, 50_000n * UNIT);
  const expired = await finding('unrated', busy, { on: first, claimed: SEVERITY.Critical, drawOnly: true });
  await c.warp(9 * DAY);
  await c.send(HOLDER, pot, abi.pot, 'reclaimExpired', [expired]);
  closed(expired, STATUS.Expired);

  const watched = await vault(CLIENT, true);
  await optIn(CLIENT, watched);
  await fund(CLIENT, 25_000n * UNIT);

  const settle = async (id: Hex) => {
    await c.warp(4 * DAY);
    await c.send(HOLDER, pot, abi.pot, 'settle', [id]);
    closed(id, STATUS.Settled);
  };
  await settle(await finding('1', watched, { on: first, claimed: SEVERITY.High, rated: SEVERITY.High }));
  await finding('2', watched, { on: first, claimed: SEVERITY.Medium, rated: SEVERITY.Medium });
  await finding('3', watched, { on: first, claimed: SEVERITY.Critical, passed: false });

  // The deployed pot accepts its gate once. Clearing the slot models a pot that moves to a new
  // settlement contract, so findings on every gate have to count.
  const moveTo = async (): Promise<Gate> => {
    const net = await c.deploy(HOLDER, artifact(root, 'SapperCheckerNet.sol', 'SapperCheckerNet'), [
      suite.stake, TREASURY, await c.read<bigint>(first.net, abi.net, 'minStake'), account(HOLDER).address,
    ]);
    const gate = await c.deploy(HOLDER, artifact(root, 'SapperSettlementGate.sol', 'SapperSettlementGate'), [
      scope, pot, net, suite.contracts.SapperValidationRegistry, account(KEEPER).address, account(HOLDER).address,
      account(HOLDER).address, account(HOLDER).address,
    ]);
    await c.send(HOLDER, net, abi.net, 'setGate', [gate]);
    await staff(net, true);
    await c.test.setStorageAt({ address: pot, index: POT_GATE_SLOT, value: toHex(0, { size: 32 }) });
    await c.sendAs(suite.deployer, pot, abi.pot, 'setGate', [gate]);
    return { gate, net };
  };

  // Second gate: one settled, one in review. It is only reachable through the pot's GateSet history.
  const second = await moveTo();
  await settle(await finding('4', watched, { on: second, claimed: SEVERITY.High, rated: SEVERITY.High }));
  await finding('5', watched, { on: second, claimed: SEVERITY.Medium, rated: SEVERITY.Medium });

  // Third and current gate: one in review.
  const third = await moveTo();
  await finding('6', watched, { on: third, claimed: SEVERITY.Medium, rated: SEVERITY.Medium });

  const lockable = await vault(LOCK_CLIENT, false);
  await optIn(LOCK_CLIENT, lockable);
  await fund(LOCK_CLIENT, 6_000n * UNIT);
  const lifecycleClaims = [keccak256(toHex('finding lifecycle')), keccak256(toHex('finding lifecycle expired'))] as [Hex, Hex];
  const lifecycleBond = await c.read<bigint>(third.gate, abi.gate, 'bondFor', [SEVERITY.Critical]);
  await pay(suite.stake, breaker, 2n * lifecycleBond);
  await c.send(BREAKER, suite.stake, erc20Abi, 'approve', [third.gate, 2n * lifecycleBond]);
  for (const id of lifecycleClaims) await c.send(BREAKER, third.gate, abi.gate, 'postBond', [id, SEVERITY.Critical]);

  // The busy client's open findings: one waiting for its Checkers, one confirmed and not yet rated,
  // one rated below its claim and then disputed. Every staked Checker replayed that one, so no vote
  // can form and it waits for the resolver.
  await finding('waiting', busy, { on: third, claimed: SEVERITY.High, drawOnly: true });
  await finding('confirmed', busy, { on: third, claimed: SEVERITY.Critical });
  const disputed = await finding('disputed', busy, { on: third, claimed: SEVERITY.Critical, rated: SEVERITY.High });
  await c.send(BUSY_CLIENT, third.gate, abi.gate, 'dispute', [disputed, SEVERITY.Medium, toHex(0, { size: 32 }), keccak256(toHex('evidence'))]);
  closed(disputed, STATUS.Disputed);

  // The same client registers the watched contract's address on another chain, through the attester,
  // and a finding there is paid. It is another contract: the watched one's record must not count it.
  const deadline = 2n ** 62n;
  const signature = await account(ATTESTER).signTypedData({
    domain: { name: 'SapperScope', version: '1', chainId: c.chain.id, verifyingContract: scope },
    types: {
      RemoteControl: [
        { name: 'target', type: 'address' },
        { name: 'chainId', type: 'uint64' },
        { name: 'client', type: 'address' },
        { name: 'deadline', type: 'uint64' },
        { name: 'nonce', type: 'uint256' },
      ],
    },
    primaryType: 'RemoteControl',
    message: { target: watched, chainId: BigInt(remoteChainId), client: account(BUSY_CLIENT).address, deadline, nonce: 0n },
  });
  const proof = encodeAbiParameters([{ type: 'uint64' }, { type: 'bytes' }], [deadline, signature]);
  await c.send(BUSY_CLIENT, scope, abi.scope, 'optIn', [watched, BigInt(remoteChainId), rules, account(BUSY_CLIENT).address, proof]);
  await settle(await finding('remote', watched, { on: third, claimed: SEVERITY.Medium, rated: SEVERITY.Medium, chain: BigInt(remoteChainId) }));

  const emptyPot = await vault(EMPTY_CLIENT, false);
  await optIn(EMPTY_CLIENT, emptyPot);

  const optedOut = await vault(LEAVER, false);
  await optIn(LEAVER, optedOut);
  await c.send(LEAVER, scope, abi.scope, 'optOut', [optedOut, chainId]);

  await c.send(CLIENT, watched, proxy.abi, 'upgradeTo', [await c.deploy(CLIENT, v2)]);
  await c.warp(2 * 3600);

  return {
    watched,
    emptyPot,
    unwatched,
    optedOut,
    account: account(CHECKERS[2]!).address,
    client: account(CLIENT).address,
    emptyClient: account(EMPTY_CLIENT).address,
    secondGate: second.gate,
    currentGate: third.gate,
    guardian: account(HOLDER).address,
    busy,
    busyClient: account(BUSY_CLIENT).address,
    remoteChainId,
    lifecycle: {
      target: lockable,
      client: account(LOCK_CLIENT).address,
      gate: third.gate,
      net: third.net,
      claims: lifecycleClaims,
      keeper: account(KEEPER).address,
      breaker,
      holder: account(HOLDER).address,
      abi,
    },
    findings,
  };
}

const record = (file: string): { deployer: Address } => JSON.parse(readFileSync(file, 'utf8'));

// The deployment file the build was generated from names the account that deployed it.
function buildSource() {
  const out = execFileSync('node', [join(PACKAGE, 'scripts', 'sync-deployment.mjs'), '--source'], { encoding: 'utf8' });
  return record(JSON.parse(out).files[0]);
}

/** The chain the Snap tests run against: the build's home chain, populated, left running. */
export async function startStack(): Promise<Stack> {
  if (!existsSync(join(FIXTURES, 'out', 'Bugs.sol', 'Proxy.json'))) forge(['build', '--root', FIXTURES]);
  const { deployer } = buildSource();
  const { chainId, startBlock, contracts: wanted } = DEPLOYMENT;
  const { result, pid } = await launch(chainId, startBlock, true, async (c, root) => {
    const suite = await deploySuite(c, root, deployer, wanted);
    return { ...(await populate(c, root, suite)), interface: interfaceOf(root) };
  });
  const stack: Stack = { url: `http://127.0.0.1:${port()}`, pid, chainId, ...result };
  writeFileSync(stackFile(), JSON.stringify(stack, null, 2));
  return stack;
}

/**
 * Deploys the suite on a fresh local Elysium, as the account that deployed Sapper on Robinhood Chain,
 * and writes the deployment files the scripts produced into `out`, for a build of the Snap against a
 * deployment other than the recorded one. The chain is stopped afterwards; startStack deploys the same
 * suite again at the same addresses.
 */
export async function writeLocalDeployment(out: string) {
  const { deployer } = record(join(CONTRACTS, 'deployments', '4663.json'));
  const { result } = await launch(ELYSIUM, LOCAL_ELYSIUM_GENESIS, false, async (c, root) => {
    const { files } = await deploySuite(c, root, deployer, null);
    mkdirSync(out, { recursive: true });
    return files.map((file) => {
      const to = join(out, basename(file));
      copyFileSync(file, to);
      return to;
    });
  });
  return result;
}

export const readStack = (): Stack => JSON.parse(readFileSync(stackFile(), 'utf8'));
