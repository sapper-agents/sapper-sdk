import { afterAll, beforeAll, expect, test } from "bun:test";
import { readdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createPublicClient, createTestClient, createWalletClient, encodeFunctionData, getAddress, http, keccak256, parseAbi, parseEther, toHex, type Abi, type Address, type Hex, type PublicClient } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import pkg from "../package.json" with { type: "json" };
import { checkerNetAbi, gateAbi } from "../src/abi";
import { boxKeypair, sapperApi, scopesText, seal, type Api, type Network, type ReplayPackage } from "../src/api";
import { ERRORS } from "../src/abi";
import { connect, explain, forkFor, GATES, nativeSymbol, sapperOn, tokensUp } from "../src/chain";
import { breaker } from "../src/breaker";
import { checker } from "../src/checker";
import { ANVIL_VERSION, assertAnvil, ballot, bundleHash, commitmentOf, evaluate, fork, FORK_GAS_LIMITS, mined, rate, replay, resultHash, rootCause, timelockRoles, UNAVAILABLE, type Bundle, type Measurement, type Rule } from "../src/replay";
import { isRevert } from "../src/replay/rules";

const CONTRACTS = new URL("../../contracts/out/", import.meta.url);
const FIXTURES = new URL("../../fixtures/out/", import.meta.url);
const CHAIN_ID = 4663;
// Anvil's published development keys; they only ever sign on local test chains.
const KEYS = [
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
  "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
  "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a",
  "0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba",
] as const satisfies readonly Hex[];
const [GOV, CLIENT, KEEPER, BREAKER, OTHER, ME] = [0, 1, 2, 3, 4, 5];
const address = (i: number) => privateKeyToAccount(KEYS[i]!).address.toLowerCase() as Address;
const STAKE = 100_000_000n;
const quiet = () => {};

let anvil: Bun.Subprocess;
let url: string;
let pub: PublicClient;
let test_: ReturnType<typeof createTestClient>;
let net: Network;
let proxy: Address;
let withdraw: (to: Address, amount: bigint) => Hex;
let setupBlock: number;
const packages = new Map<Hex, ReplayPackage | null>();
const fetched = new Map<Hex, number>();
let files = 0;
const stateFile = () => `${tmpdir()}/sapper-checker-${process.pid}-${++files}.json`;

const chainOf = (rpc: string) => ({ id: CHAIN_ID, name: "local", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } }) as const;
const wallet = (i: number) => createWalletClient({ chain: chainOf(url), transport: http(url), pollingInterval: 50, account: privateKeyToAccount(KEYS[i]!) });

async function deploy(root: URL, file: string, name: string, args: unknown[] = [], from = GOV) {
  const artifact = (await Bun.file(new URL(`${file}/${name}.json`, root)).json()) as { abi: Abi; bytecode: { object: Hex } };
  const hash = await wallet(from).deployContract({ abi: artifact.abi, bytecode: artifact.bytecode.object, args: args as never });
  return { address: (await pub.waitForTransactionReceipt({ hash })).contractAddress!.toLowerCase() as Address, abi: artifact.abi };
}

async function send(from: number, to: Address, abi: Abi | readonly unknown[], functionName: string, args: unknown[] = []) {
  return pub.waitForTransactionReceipt({ hash: await wallet(from).writeContract({ address: to, abi: abi as Abi, functionName, args } as never) });
}

async function warp(seconds: number) {
  await test_.increaseTime({ seconds });
  await test_.mine({ blocks: 1 });
}

// Sapper's API as a drawn Checker sees it: the network's terms and one sealed package per finding.
const api: Api = {
  network: async () => net,
  scopes: async () => [],
  file: async () => {
    throw new Error("not used");
  },
  package: async (findingId, body) => {
    fetched.set(findingId, (fetched.get(findingId) ?? 0) + 1);
    const pkg = packages.get(findingId);
    return pkg ? { available: true, sealed: await seal(JSON.stringify(pkg), body.key) } : { available: false };
  },
};

async function drain(amount = parseEther("12")): Promise<Bundle> {
  const attacker = privateKeyToAccount(generatePrivateKey()).address.toLowerCase() as Address;
  return { version: 1, chainId: CHAIN_ID, target: proxy, forkBlock: Number(await pub.getBlockNumber({ cacheTime: 0 })), attacker, calls: [{ to: proxy, data: withdraw(attacker, amount), value: "0" }], claim: { kind: "balance", token: "eth" } };
}

// The keeper claims for Sapper's Breaker and the round is drawn in the next block. The contract is
// not open to the operator network, so the three staked Checkers are flagged Sapper-run.
async function claim(b: Bundle, claimedHash = bundleHash(b)) {
  const findingId = keccak256(toHex(`finding:${claimedHash}:${Math.random()}`));
  await send(BREAKER, net.contracts.gate, gateAbi, "postBond", [findingId, 3]);
  const claimAbi = [{ type: "function", name: "claim", stateMutability: "nonpayable", inputs: ["bytes32", "address", "uint64", "uint64", "bytes32", "address", "uint256", "uint8"].map((type) => ({ type, name: "" })), outputs: [] }] as const;
  await send(KEEPER, net.contracts.gate, claimAbi, "claim", [findingId, b.target, BigInt(b.chainId), BigInt(b.forkBlock), claimedHash, address(BREAKER), 0n, 0]);
  await send(GOV, net.contracts.checkerNet, checkerNetAbi, "draw", [findingId]);
  return findingId;
}

const voteOf = (findingId: Hex, who = address(ME)) => pub.readContract({ address: net.contracts.checkerNet, abi: checkerNetAbi, functionName: "voteOf", args: [findingId, who] });

async function startAnvil(args: string[]) {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const at = `http://127.0.0.1:${port}`;
  const proc = Bun.spawn(["anvil", "--port", String(port), "--silent", "--host", "127.0.0.1", ...args], { stdout: "ignore", stderr: "ignore" });
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(at, { method: "POST", headers: { "content-type": "application/json" }, body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' })).ok) break;
    } catch {}
    await Bun.sleep(50);
  }
  return { proc, url: at };
}

beforeAll(async () => {
  ({ proc: anvil, url } = await startAnvil(["--chain-id", String(CHAIN_ID)]));
  pub = createPublicClient({ chain: chainOf(url), transport: http(url), pollingInterval: 50 }) as PublicClient;
  test_ = createTestClient({ chain: chainOf(url), mode: "anvil", transport: http(url) });

  const token = await deploy(FIXTURES, "Token.sol", "Token");
  const identity = await deploy(CONTRACTS, "Mocks.sol", "MockIdentity");
  const sapper = (name: string, args: unknown[]) => deploy(CONTRACTS, `${name}.sol`, name, args);
  const scope = await sapper("SapperScope", [address(GOV), "0x0000000000000000000000000000000000000000"]);
  const burn = await sapper("SapperBurnBuffer", [address(GOV)]);
  const pot = await sapper("SapperBountyPot", [token.address, address(GOV), burn.address, address(GOV)]);
  const checkerNet = await sapper("SapperCheckerNet", [token.address, address(GOV), STAKE, address(GOV)]);
  const validation = await sapper("SapperValidationRegistry", [identity.address]);
  const gate = await sapper("SapperSettlementGate", [scope.address, pot.address, checkerNet.address, validation.address, address(KEEPER), address(GOV), address(GOV), address(GOV)]);
  await send(GOV, pot.address, pot.abi, "setGate", [gate.address]);
  await send(GOV, checkerNet.address, checkerNet.abi, "setGate", [gate.address]);
  net = {
    chainId: CHAIN_ID, vaultKey: "", open: false, minStake: STAKE.toString(), cooldownSeconds: 604800, slashBps: 1000, maxOpenClaims: 4, breakerShareBps: 8000,
    contracts: { scope: scope.address, pot: pot.address, gate: gate.address, checkerNet: checkerNet.address, operators: null, bountyToken: token.address },
    stakeToken: { address: token.address, symbol: "TUSD", decimals: 6 }, bonds: { Critical: "0", High: "0", Medium: "0", Low: "0" },
    prices: { eth: { usd: 3000, decimals: 18 }, [token.address]: { usd: 1, decimals: 6 } },
  };

  const v1 = await deploy(FIXTURES, "Bugs.sol", "VaultV1", [], CLIENT);
  const p = await deploy(FIXTURES, "Bugs.sol", "Proxy", [v1.address], CLIENT);
  proxy = p.address;
  await send(CLIENT, proxy, v1.abi, "init", [address(CLIENT)]);
  await pub.waitForTransactionReceipt({ hash: await wallet(CLIENT).sendTransaction({ to: proxy, value: parseEther("12") }) });
  const v2 = await deploy(FIXTURES, "Bugs.sol", "VaultV2", [], CLIENT);
  await send(CLIENT, proxy, p.abi, "upgradeTo", [v2.address]);
  withdraw = (to, amount) => encodeFunctionData({ abi: v2.abi, functionName: "withdraw", args: [to, amount] });
  await send(CLIENT, scope.address, scope.abi, "optIn", [proxy, BigInt(CHAIN_ID), keccak256(toHex("no rules")), address(CLIENT), "0x"]);

  for (const i of [CLIENT, KEEPER, OTHER, ME]) await send(GOV, token.address, token.abi, "mint", [address(i), 10n * STAKE]);
  for (const i of [KEEPER, OTHER]) {
    await send(i, token.address, token.abi, "approve", [checkerNet.address, STAKE]);
    await send(i, checkerNet.address, checkerNetAbi, "stake", [STAKE]);
  }
  for (const i of [KEEPER, OTHER, ME]) await send(GOV, checkerNet.address, checkerNet.abi, "setSapperRun", [address(i), true]);
  setupBlock = Number(await pub.getBlockNumber({ cacheTime: 0 }));
}, 120_000);
afterAll(() => anvil?.kill());

test("the runner stakes, replays a real bundle on a fresh fork, commits and reveals", async () => {
  const state = stateFile();
  const runner = await checker({ rpc: url, key: KEYS[ME]!, api, gate: net.contracts.gate, statePath: state, log: quiet });
  await runner.stake(STAKE);
  expect(await runner.status()).toMatchObject({ stake: STAKE, drawable: true, strikes: 0 });

  const bundle = await drain();
  const findingId = await claim(bundle);
  packages.set(findingId, { bundle, rules: [], watchTokens: [], prices: net.prices });

  await runner.tick();
  const committed = await voteOf(findingId);
  expect(committed.assigned).toBe(true);
  expect(committed.commitment).not.toBe(`0x${"00".repeat(32)}`);
  expect(committed.revealed).toBe(false);
  await runner.tick();
  expect((await voteOf(findingId)).revealed).toBe(false);

  // The salt waits on disk: a runner started after a crash reveals what the first one committed.
  await warp(6 * 60);
  const restarted = await checker({ rpc: url, key: KEYS[ME]!, api, gate: net.contracts.gate, statePath: state, log: quiet });
  await restarted.tick();
  const revealed = await voteOf(findingId);
  expect(revealed.revealed).toBe(true);
  expect(revealed.passed).toBe(true);
  expect((await stat(state)).mode & 0o777).toBe(0o600);
  expect((await readdir(tmpdir())).filter((f) => f.startsWith(state.split("/").at(-1)!) && f.endsWith(".tmp"))).toEqual([]);

  // A second replay on a fresh fork measures the same bundle to the result hash the runner revealed.
  const again = await measure(bundle);
  expect(again.reason).toBe("attacker balance of eth increased");
  expect(revealed.resultHash).toBe(resultHash(again));
  expect(rate(bundle, again, [], net.prices)).toMatchObject({ severity: "Critical", gainUsd: 36_000 });
}, 120_000);

test("the contracts and bonds come from the gate on chain, and a chain without a record needs one named", async () => {
  const on = await sapperOn(url, net.contracts.gate);
  expect(on.chainId).toBe(CHAIN_ID);
  expect(on.contracts).toEqual({
    gate: net.contracts.gate, checkerNet: net.contracts.checkerNet, operators: null, pot: net.contracts.pot,
    stakeToken: { address: net.contracts.bountyToken, symbol: "TUSD", decimals: 6 }, bonds: { Critical: 0n, High: 0n, Medium: 0n, Low: 0n },
  });
  const other = await startAnvil(["--chain-id", "31337"]);
  try {
    const refused = "This kit has no record of Sapper's contracts on chain 31337. Pass the settlement gate's address there (SAPPER_GATE or --gate) to use them.";
    await expect(checker({ rpc: other.url, key: KEYS[ME]!, api, log: quiet })).rejects.toThrow(refused);
    const network = (path: string) => (path === "/operators" ? Response.json(net) : path === "/operators/scopes" ? Response.json({ scopes: [] }) : new Response("404 Not Found", { status: 404 }));
    for (const command of ["info", "scopes"]) expect(await standIn(network, [command], { RPC_URL: other.url })).toEqual({ code: 1, out: "", err: refused });
    expect(await standIn(network, ["scopes"], { RPC_URL: other.url, SAPPER_GATE: net.contracts.gate })).toMatchObject({ code: 0, out: "[]\n" });
    expect(await standIn(network, ["scopes"], { RPC_URL: url })).toMatchObject({ code: 0, out: "[]\n" });
  } finally {
    other.proc.kill();
  }
});

test("the recorded gates are the ones in the contracts' deployment records", async () => {
  const records: Record<number, string> = {};
  for await (const file of new Bun.Glob("*.json").scan(new URL("../../contracts/deployments/", import.meta.url).pathname)) {
    // <chain id>.json records the suite; a file such as 99901.boost.json records a contract deployed beside it.
    if (!/^\d+\.json$/.test(file)) continue;
    const d = await Bun.file(new URL(`../../contracts/deployments/${file}`, import.meta.url)).json();
    records[d.chainId] = d.SapperSettlementGate.toLowerCase();
  }
  expect(records).toEqual(GATES);
});

// Checkers only agree when every engine measures a bundle to the same hash, so this one is pinned: a change to the
// engine that moves it changes every Checker's vote.
test("a bundle that reproduces measures to its pinned result hash", async () => {
  const attacker = "0x00000000000000000000000000000000000a77ac" as Address;
  const bundle: Bundle = { version: 1, chainId: CHAIN_ID, target: proxy, forkBlock: setupBlock, attacker, calls: [{ to: proxy, data: withdraw(attacker, parseEther("12")), value: "0" }], claim: { kind: "balance", token: "eth" } };
  const m = await measure(bundle);
  expect(m).toMatchObject({ confirmed: true, txs: [{ status: "success", gasUsed: "33595", created: null }] });
  expect(resultHash(m)).toBe("0x44d8ae8b1e7fe182fc88d5f24407cbefd7e2b46897d8453b99685d015c4e44a4");
}, 60_000);

test("forks of HyperEVM and its testnet take the 30M block gas limit, and a fork of the wrong chain is refused", async () => {
  for (const chainId of [998, 999]) {
    const upstream = await startAnvil(["--chain-id", String(chainId), "--gas-limit", "2000000"]);
    try {
      await createTestClient({ mode: "anvil", transport: http(upstream.url) }).mine({ blocks: 3 });
      const f = await fork({ upstream: upstream.url, block: 2, chainId });
      try {
        expect({ chainId, gasLimit: (await f.pub.getBlock()).gasLimit }).toEqual({ chainId, gasLimit: 30_000_000n });
        const from = "0x00000000000000000000000000000000000000aa" as Address;
        await f.test.impersonateAccount({ address: from });
        await f.test.setBalance({ address: from, value: parseEther("1") });
        const hash = (await f.test.request({ method: "eth_sendTransaction" as never, params: [{ from, to: from, data: "0x", value: "0x0", gas: "0x1c9c380", gasPrice: "0x0" }] as never })) as Hex;
        expect((await mined(f, hash)).status).toBe("success");
      } finally {
        await f.stop();
      }
    } finally {
      upstream.proc.kill();
    }
  }
  await expect(fork({ upstream: url, block: 1, chainId: 999 })).rejects.toThrow("upstream RPC serves chain 4663, the fork needs chain 999");
}, 60_000);

// The engine is sapper-replay's, changed only there: each file is the blob that repository holds at 618eace, as
// `git ls-tree 618eace src/` lists it. index.ts is the kit's own, exporting what the kit vendors.
const ENGINE: Record<string, string> = {
  "anvil.ts": "c86507323355b8f7cfd2b305fc828522c737c081",
  "bundle.ts": "63a6b0926b0a72775ba44e0b171bc1cc8b809cae",
  "commitment.ts": "fe8065f66fc4f344a3fa7742e6da0a44a569ad82",
  "hypercore.ts": "e9cafad101ec5409161c6f65f6542fc2bd54f7f9",
  "probe.ts": "9a758f6b7898f4dfdd13ce208cbc86c5cb86facc",
  "replay.ts": "b041014ef58d9efe6c03840051cacea169356dae",
  "rubric.ts": "bf4c0fd4cc872284d653e0401a56e55faf981990",
  "rules.ts": "c0989517864d97dfe95310580c849d83270e570f",
  "seed.ts": "e5aa9b543463dcea20431897223f6113aed1b8c3",
  "timelock.ts": "04ecce4cfa7332cfc9c5491d9062cca7cd4b325d",
  "v4/artifacts.json": "c5e90571680828eee71f5bf184b684b901d9ab26",
};

test("the vendored engine is sapper-replay 618eace's, file for file", async () => {
  const dir = new URL("../src/replay/", import.meta.url);
  const blob = (bytes: Uint8Array) => new Bun.CryptoHasher("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
  const files = [...new Bun.Glob("**/*").scanSync(dir.pathname)].filter((f) => f !== "index.ts").sort();
  const held = Object.fromEntries(await Promise.all(files.map(async (f) => [f, blob(await Bun.file(new URL(f, dir)).bytes())] as const)));
  expect(held).toEqual(ENGINE);
});

// Result hashes depend on the block gas limit and on how anvil executes and mines, so every Checker forks alike.
test("forks use the engine's gas limits and need its anvil release, which this machine runs", async () => {
  expect(FORK_GAS_LIMITS).toEqual({ 998: 30_000_000, 999: 30_000_000 });
  expect(ANVIL_VERSION).toBe("1.8.1");
  await assertAnvil();
});

test("a read that fails in transport stops the replay, and a revert or an EVM halt stays a result", async () => {
  const upstream = await startAnvil(["--chain-id", "4663"]);
  const up = createTestClient({ mode: "anvil", transport: http(upstream.url) });
  const [reverts, halts, unread] = ["0x60006000fd", "0xfe", ""].map((_, i) => `0x${(0xd00 + i).toString(16).padStart(40, "0")}` as Address);
  await up.setCode({ address: reverts!, bytecode: "0x60006000fd" });
  await up.setCode({ address: halts!, bytecode: "0xfe" });
  await up.mine({ blocks: 2 });
  const f = await fork({ upstream: upstream.url, block: 2, chainId: 4663 });
  const read = (target: Address): Rule => ({ id: "reads", description: "a read", lhs: { call: { target, fn: "totalSupply() view returns (uint256)", args: [] } }, op: ">=", rhs: { const: "0" } });
  try {
    expect(await evaluate(f.pub, [read(reverts!), read(halts!)])).toMatchObject([{ holds: false, lhs: "revert" }, { holds: false, lhs: "revert" }]);
    upstream.proc.kill();
    await upstream.proc.exited;
    // The fork has not fetched this account yet, so the read goes to the dead upstream.
    const err = await evaluate(f.pub, [read(unread!)]).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(isRevert(err)).toBe(false);
    await expect(timelockRoles(f, unread!, unread!)).rejects.toThrow();
  } finally {
    await f.stop();
    upstream.proc.kill();
  }
  const refused = await f.pub.getBalance({ address: reverts! }).catch((e) => e);
  expect(refused).toBeInstanceOf(Error);
  expect(isRevert(refused)).toBe(false);
}, 60_000);

test("a commit that fails is sent again with the result and salt on file, without replaying again", async () => {
  const state = stateFile();
  const runner = await checker({ rpc: url, key: KEYS[ME]!, api, gate: net.contracts.gate, statePath: state, log: quiet });
  const bundle = await drain(parseEther("1"));
  const findingId = await claim(bundle);
  packages.set(findingId, { bundle, rules: [], watchTokens: [], prices: net.prices });
  const gas = await pub.getBalance({ address: address(ME) });
  await test_.setBalance({ address: address(ME), value: 0n });
  await runner.tick();
  const { passed, salt, result, commitment } = runner.entries().find((e) => e.findingId === findingId)!;
  expect([passed, commitment]).toEqual([true, undefined]);
  expect(salt).toMatch(/^0x[0-9a-f]{64}$/);
  expect((await voteOf(findingId)).commitment).toBe(`0x${"00".repeat(32)}`);

  await test_.setBalance({ address: address(ME), value: gas });
  const restarted = await checker({ rpc: url, key: KEYS[ME]!, api, gate: net.contracts.gate, statePath: state, log: quiet });
  await restarted.tick();
  expect((await voteOf(findingId)).commitment).toBe(commitmentOf(findingId, address(ME), true, result!, salt!));
  expect(fetched.get(findingId)).toBe(1);
  await expect(checker({ rpc: url, key: KEYS[OTHER]!, api, gate: net.contracts.gate, statePath: state, log: quiet })).rejects.toThrow(`holds the rounds of the Checker ${address(ME)}`);
}, 120_000);

test("no bundle on file, or one that is not the claimed one, is voted as a failed replay", async () => {
  const runner = await checker({ rpc: url, key: KEYS[ME]!, api, gate: net.contracts.gate, statePath: stateFile(), log: quiet });
  const bundle = await drain(parseEther("1"));
  const unfiled = await claim(bundle);
  const swapped = await claim(bundle, keccak256(toHex("some other bundle")));
  const garbled = await claim(bundle);
  const doubled = await claim(bundle);
  packages.set(unfiled, null);
  packages.set(swapped, { bundle, rules: [], watchTokens: [], prices: net.prices });
  packages.set(garbled, { bundle, rules: [], watchTokens: [], prices: { eth: { usd: "a lot", decimals: 18 } } } as never);
  packages.set(doubled, { bundle, rules: [], watchTokens: [], prices: { ...net.prices, ETH: { usd: 1, decimals: 18 } } });

  await runner.tick();
  await warp(6 * 60);
  await runner.tick();
  for (const id of [unfiled, swapped, garbled, doubled]) expect(await voteOf(id)).toMatchObject({ revealed: true, passed: false, resultHash: UNAVAILABLE });
}, 120_000);

test("a round the runner never had a salt for says so once, and is never revealed late", async () => {
  const lines: string[] = [];
  const runner = await checker({ rpc: url, key: KEYS[ME]!, api, gate: net.contracts.gate, statePath: stateFile(), log: (l) => lines.push(l) });
  const bundle = await drain(parseEther("2"));
  const findingId = await claim(bundle);
  packages.set(findingId, { bundle, rules: [], watchTokens: [], prices: net.prices });
  await warp(6 * 60);
  await runner.tick();
  await runner.tick();
  expect((await voteOf(findingId)).commitment).toBe(`0x${"00".repeat(32)}`);
  expect(lines.filter((l) => l.includes(findingId))).toEqual([`no salt on file for round ${findingId}`]);
}, 60_000);

test("only a round this runner committed, or tried to, is reported missed", async () => {
  const lines: string[] = [];
  const runner = await checker({ rpc: url, key: KEYS[ME]!, api, gate: net.contracts.gate, statePath: stateFile(), log: (l) => lines.push(l) });
  // Without gas the commit fails after its salt is on file, and the window closes before it lands.
  const failing = await claim(await drain(parseEther("0.5")));
  packages.set(failing, null);
  const gas = await pub.getBalance({ address: address(ME) });
  await test_.setBalance({ address: address(ME), value: 0n });
  await runner.tick();
  await test_.setBalance({ address: address(ME), value: gas });
  expect(runner.entries().find((e) => e.findingId === failing)!.salt).toBeDefined();
  await warp(6 * 60);
  await runner.tick();
  expect(lines).toContain(`missed the commit window for ${failing}: this costs stake`);

  const committed = await claim(await drain(parseEther("0.6")));
  packages.set(committed, null);
  await runner.tick();
  expect((await voteOf(committed)).commitment).not.toBe(`0x${"00".repeat(32)}`);
  await warp(40 * 60);
  await runner.tick();
  expect(lines).toContain(`missed the reveal window for ${committed}: this costs stake`);
  expect(lines.filter((l) => l.includes("no salt on file") && (l.includes(failing) || l.includes(committed)))).toEqual([]);
}, 120_000);

test("a commit made with a salt that is not on file is named once and never retried", async () => {
  const findingId = await claim(await drain(parseEther("0.7")));
  packages.set(findingId, null);
  const ours = await checker({ rpc: url, key: KEYS[ME]!, api, gate: net.contracts.gate, statePath: stateFile(), log: quiet });
  await ours.tick();
  const committed = (await voteOf(findingId)).commitment;
  expect(committed).not.toBe(`0x${"00".repeat(32)}`);

  // The same key with another state file finds the commit on chain before it sends one of its own.
  const lines: string[] = [];
  const other = await checker({ rpc: url, key: KEYS[ME]!, api, gate: net.contracts.gate, statePath: stateFile(), log: (l) => lines.push(l) });
  const nonce = await pub.getTransactionCount({ address: address(ME) });
  await other.tick();
  await other.tick();
  expect(await pub.getTransactionCount({ address: address(ME) })).toBe(nonce);
  expect(lines.filter((l) => l.includes(findingId))).toEqual([`the salt for this key's commit on ${findingId} is not on file, so this runner cannot reveal it. Another runner with this key made it.`]);

  // After a restart that lost only the commitment, the salt on file still matches the chain: no alarm, and it reveals.
  const restartedLines: string[] = [];
  const own = ours.entries().find((e) => e.findingId === findingId)!;
  const state = stateFile();
  await Bun.write(state, JSON.stringify({ checker: address(ME), block: null, entries: { [`round:${findingId}`]: { ...own, commitment: undefined } } }));
  const restarted = await checker({ rpc: url, key: KEYS[ME]!, api, gate: net.contracts.gate, statePath: state, log: (l) => restartedLines.push(l) });
  await warp(6 * 60);
  await restarted.tick();
  expect(restartedLines.filter((l) => l.includes(findingId))).toEqual([`revealed ${findingId}`]);
}, 120_000);

test("the rubric rates by the gain the watched contract paid for and by the rules broken", () => {
  const t = "0x00000000000000000000000000000000000000aa" as Address;
  const usdc = "0x00000000000000000000000000000000000000cc";
  const prices = { eth: { usd: 3000, decimals: 18 }, [usdc]: { usd: 1, decimals: 6 } };
  const gain: Bundle = { version: 1, chainId: 1, target: t, forkBlock: 1, attacker: "0x00000000000000000000000000000000000000bb", calls: [{ to: t, data: "0x11111111", value: "0" }], claim: { kind: "balance", token: usdc } };
  const rule: Bundle = { version: 1, chainId: 1, target: t, forkBlock: 1, attacker: "0x00000000000000000000000000000000000000bb", calls: [{ create: "0x6000", data: "0x", value: "5" }], claim: { kind: "invariant", invariantId: "a" } };
  const m = (attacker: bigint, target: bigint, eth: bigint, broken: boolean): Measurement => ({
    bundleHash: `0x${"00".repeat(32)}`, attackerFresh: true, privileged: false, txs: [], confirmed: true, reason: "",
    rules: [{ id: "a", before: { id: "a", holds: true, lhs: "1", rhs: "1" }, after: { id: "a", holds: !broken, lhs: "0", rhs: "1" } }],
    balances: [{ token: "eth", before: "1000", after: (1000n + eth).toString() }, { token: usdc, before: "0", after: attacker.toString() }],
    target: [{ token: "eth", before: "0", after: "0" }, { token: usdc, before: (10n ** 12n).toString(), after: (10n ** 12n - target).toString() }],
  });
  const rules = [{ id: "a", description: "rule a", lhs: { const: "1" }, op: "==" as const, rhs: { const: "1" }, severity: "Medium" as const }];

  // Taken from the watched contract in full, then only partly: the gain counts as far as the contract lost it.
  expect(rate(gain, m(20_000_000_000n, 20_000_000_000n, 0n, false), rules, prices)).toEqual({ severity: "Critical", gainUsd: 20_000, broken: [] });
  expect(rate(gain, m(20_000_000_000n, 150_000_000n, 0n, false), rules, prices)).toEqual({ severity: "Medium", gainUsd: 150, broken: [] });
  // Paying more ETH in than it took out leaves no gain; the broken rule's own severity rates it.
  expect(rate(gain, m(5_000_000n, 5_000_000n, -(10n ** 18n), true), rules, prices)).toEqual({ severity: "Medium", gainUsd: 0, broken: ["a"] });
  // A confirmed balance claim that cannot be priced is Medium; a rule claim with nothing broken and no gain is Low.
  expect(rate(gain, m(0n, 0n, 0n, false), rules, prices)).toEqual({ severity: "Medium", gainUsd: 0, broken: [] });
  expect(rate(rule, m(0n, 0n, 0n, false), rules, prices)).toEqual({ severity: "Low", gainUsd: 0, broken: [] });
  expect(rate(rule, m(0n, 0n, 0n, true), rules, prices)).toEqual({ severity: "Medium", gainUsd: 0, broken: ["a"] });
  // A broken rule without its own severity counts as High.
  expect(rate(rule, m(0n, 0n, 0n, true), [{ ...rules[0]!, severity: undefined }], prices)).toEqual({ severity: "High", gainUsd: 0, broken: ["a"] });
});

test("a root cause is the target and its entry points, whatever the arguments, order or claim", () => {
  const t = "0x00000000000000000000000000000000000000aa" as Address;
  const base: Bundle = { version: 1, chainId: 1, target: t, forkBlock: 1, attacker: "0x00000000000000000000000000000000000000bb", calls: [{ to: t, data: "0x11111111aa", value: "0" }, { to: t, data: "0x22222222", value: "0" }], claim: { kind: "balance", token: "eth" } };
  const reordered: Bundle = { ...base, calls: [{ to: t, data: "0x22222222ff", value: "1" }, { to: t, data: "0x11111111", value: "0" }], claim: { kind: "invariant", invariantId: "a" } };
  expect(rootCause(reordered)).toBe(rootCause(base));
  expect(rootCause({ ...base, calls: [{ to: t, data: "0x33333333", value: "0" }] })).not.toBe(rootCause(base));
  expect(rootCause({ ...base, calls: [{ to: t, data: "0xABCDEF12", value: "0" }] })).toBe(rootCause({ ...base, calls: [{ to: t, data: "0xabcdef12", value: "0" }] }));
  const bare: Bundle = { ...base, calls: [{ create: "0x6000", data: "0x", value: "0" }] };
  expect(rootCause({ ...bare, claim: { kind: "invariant", invariantId: "a" } })).not.toBe(rootCause(bare));
});

test("a dispute ballot keeps, lowers or rejects as a duplicate", () => {
  expect(ballot("High", "Critical", true)).toEqual({ ruling: "Duplicate", severity: "High" });
  expect(ballot("Critical", "Medium", false)).toEqual({ ruling: "Lower", severity: "Medium" });
  expect(ballot("Medium", "Medium", false)).toEqual({ ruling: "Keep", severity: "Medium" });
  expect(ballot("Low", "Critical", false)).toEqual({ ruling: "Keep", severity: "Low" });
});

// Sapper's API in this process, answering `answer` by path; the CLI then runs without blocking it.
async function standIn(answer: (path: string) => Response, args: string[], env: Record<string, string>) {
  const server = Bun.serve({ port: 0, fetch: (req) => answer(new URL(req.url).pathname) });
  try {
    const p = Bun.spawn(["bun", new URL("../src/cli.ts", import.meta.url).pathname, ...args], { env: { PATH: process.env.PATH ?? "", ...env, SAPPER_API: `http://127.0.0.1:${server.port}` }, stdout: "pipe", stderr: "pipe" });
    return { code: await p.exited, out: await new Response(p.stdout).text(), err: (await new Response(p.stderr).text()).trim() };
  } finally {
    server.stop(true);
  }
}

test("breaker check replays a bundle with no key and no operator registry, and claiming says the network is not open", async () => {
  expect((await sapperOn(url, net.contracts.gate)).contracts.operators).toBeNull();
  const bundle = await drain(parseEther("12"));
  const file = `${tmpdir()}/sapper-bundle-${process.pid}.json`;
  await Bun.write(file, JSON.stringify(bundle));
  const network = (path: string) => (path === "/operators" ? Response.json(net) : path === "/operators/scopes" ? Response.json({ scopes: [] }) : new Response("404 Not Found", { status: 404 }));

  const r = await standIn(network, ["breaker", "check", "--bundle", file], { RPC_URL: url });
  expect(r.code).toBe(0);
  expect(JSON.parse(r.out)).toMatchObject({ open: false, confirmed: true, severity: "Critical" });
  expect(r.err).toBe(`${proxy} on Robinhood Chain is not open to outside operators, so this replay used the built-in rule alone. It cannot be claimed until its owner opens it to the operator network.`);

  const status = await standIn(network, ["breaker", "status"], asMe());
  expect(status).toMatchObject({ code: 1, err: "The operator network is not open yet: Sapper's settlement gate on Robinhood Chain names no operator registry. `breaker check` replays a bundle without it." });
  const op = await breaker({ rpc: url, key: KEYS[OTHER]!, api, gate: net.contracts.gate, log: quiet });
  await expect(op.register(1n)).rejects.toThrow("The operator network is not open yet");

  // The flags a command needs are named before any setting or file.
  expect(cli(["breaker", "check"])).toMatchObject({ code: 1, err: "--bundle is required: sapper-operator breaker check --bundle bundle.json" });
  expect(cli(["breaker", "claim", "--bundle", file])).toMatchObject({ code: 1, err: '--title is required: a one-line name for the finding, such as --title "Withdraw lost its owner check"' });
  expect(cli(["breaker", "check", "--bundle", `${file}.missing`])).toMatchObject({ code: 1, err: `No bundle at ${file}.missing.` });
  expect(await standIn(network, ["breaker", "check", "--bundle", file], {})).toMatchObject({ code: 1, err: "No endpoint is set for Robinhood Chain. Set ARCHIVE_RPC_URL_4663 to an endpoint with past state on chain 4663." });
}, 60_000);

test("info prints every amount in whole tokens, rounds minimums and bonds up, and checks SAPPER_GATE", async () => {
  const terms = { ...net, minStake: "99999999", operators: [{ address: address(KEEPER), role: "checker", stake: "100000000" }] };
  const r = await standIn((path) => (path === "/operators" ? Response.json(terms) : new Response("404 Not Found", { status: 404 })), ["info"], { RPC_URL: url, SAPPER_GATE: net.contracts.gate });
  expect(r.code).toBe(0);
  const info = JSON.parse(r.out);
  expect(info).toMatchObject({ minStake: "100 TUSD", operators: [{ stake: "100 TUSD" }] });
  expect(info.prices).toEqual({ native: { symbol: "ETH", usd: 3000, decimals: 18 }, [net.contracts.bountyToken]: { usd: 1, decimals: 6 } });
  for (const bond of Object.values(info.bonds)) expect(bond).toMatch(/^[\d,]+(\.\d{1,2})? TUSD$/);

  expect(cli(["info"], { RPC_URL: url, SAPPER_GATE: "0x1234" })).toMatchObject({ code: 1, err: "SAPPER_GATE must be a contract address: 0x and 40 hex characters." });
  expect(cli(["info"], { SAPPER_API: "http://127.0.0.1:9" })).toMatchObject({ code: 1, err: "RPC_URL is not set. Set it to an RPC endpoint for Elysium, Sapper's home chain, such as https://rpc.elysium.kinetiq.xyz." });

  const sapr = { symbol: "SAPR", decimals: 18 };
  expect([999999999999999999999996n, 499999999999999999999998n, 1234560000000000000n, 1500000000000000000n, 0n].map((v) => tokensUp(v, sapr))).toEqual(["1,000,000 $SAPR", "500,000 $SAPR", "1.24 $SAPR", "1.5 $SAPR", "0 $SAPR"]);
  expect([nativeSymbol(99901), nativeSymbol(4663), (await sapperOn(url, net.contracts.gate)).chain.nativeCurrency.symbol]).toEqual(["HYPE", "ETH", "ETH"]);
}, 60_000);

test("scopes says when nothing is open on a terminal, and prints JSON when piped", async () => {
  expect(scopesText([])).toBe("No contracts are open to outside operators yet.");
  expect(JSON.parse(scopesText([{ target: proxy, chainId: CHAIN_ID, since: 1, rulesRoot: `0x${"00".repeat(32)}`, rules: [], watchTokens: [] }]))).toHaveLength(1);
  const piped = await standIn((path) => (path === "/operators/scopes" ? Response.json({ scopes: [] }) : new Response("404 Not Found", { status: 404 })), ["scopes"], {});
  expect(piped).toMatchObject({ code: 0, out: "[]\n" });
});

test("a read from Sapper's API is sent once more after a 502 or 503, and a POST never is", async () => {
  let answers: number[] = [];
  const seen: string[] = [];
  const flaky = sapperApi("https://api.test", async (input, init) => {
    seen.push(`${init?.method ?? "GET"} ${new URL(input).pathname}`);
    const status = answers.shift()!;
    return status === 200 ? Response.json({ scopes: [] }) : new Response("<html>Bad gateway</html>", { status });
  }, 0);
  const run = (statuses: number[], call: () => Promise<unknown>) => {
    answers = statuses;
    seen.length = 0;
    return call().catch((e: Error) => e.message);
  };
  for (const first of [502, 503]) {
    expect(await run([first, 200], () => flaky.scopes())).toEqual([]);
    expect(seen).toEqual(["GET /operators/scopes", "GET /operators/scopes"]);
  }
  expect(await run([503, 503], () => flaky.scopes())).toBe("Sapper's API at https://api.test answered 503 without JSON");
  expect(seen).toHaveLength(2);
  expect(await run([500, 200], () => flaky.scopes())).toBe("Sapper's API at https://api.test answered 500 without JSON");
  expect(seen).toHaveLength(1);
  expect(await run([503, 200], () => flaky.file({ findingId: "0x01", operator: address(ME), sealed: "", signature: "0x" }))).toBe("Sapper's API at https://api.test answered 503 without JSON");
  expect(seen).toEqual(["POST /operators/claims"]);
});

test("preflight replays with the rules and watch tokens the contract is listed with", async () => {
  const operators = await deploy(CONTRACTS, "SapperOperators.sol", "SapperOperators", [net.contracts.gate, address(GOV)]);
  const gateAbiFull = (await Bun.file(new URL("SapperSettlementGate.sol/SapperSettlementGate.json", CONTRACTS)).json()).abi as Abi;
  await send(GOV, net.contracts.gate, gateAbiFull, "setOperators", [operators.address]);
  const floor = { id: "assets-floor", description: "The vault keeps at least 1 ETH", lhs: { call: { target: proxy, fn: "totalAssets() view returns (uint256)", args: [] } }, op: ">=" as const, rhs: { const: parseEther("1").toString() } };
  const vault = await boxKeypair();
  const listing: Api = { ...api, network: async () => ({ ...net, vaultKey: vault.publicKey }), scopes: async () => [{ target: getAddress(proxy), chainId: CHAIN_ID, since: 1, rulesRoot: `0x${"00".repeat(32)}`, rules: [floor], watchTokens: [] }] };
  const op = await breaker({ rpc: url, key: KEYS[OTHER]!, api: listing, gate: net.contracts.gate, log: quiet });
  expect(op.contracts.operators).toBe(operators.address);

  const bundle = await drain(parseEther("12"));
  const check = await op.preflight(bundle);
  expect(check).toMatchObject({ confirmed: true, severity: "Critical", broken: ["assets-floor"] });
  expect(check.measurement.rules.map((r) => r.id)).toEqual(["assets-floor"]);
  await expect(op.preflight({ ...bundle, chainId: 1 })).rejects.toThrow(`${proxy} on chain 1 is not open to the operator network.`);

  // Filing fails, and so does taking the bond back: the claim stops with both reasons and says the bond is still posted.
  await send(CLIENT, operators.address, operators.abi, "setOpen", [proxy, BigInt(CHAIN_ID), true]);
  await op.register(await op.createAgent());
  const gas = await pub.getBalance({ address: address(OTHER) });
  const failing: Api = { ...listing, file: async () => {
    await test_.setBalance({ address: address(OTHER), value: 0n });
    throw new Error("Sapper's API answered 503");
  } };
  const stuck = await breaker({ rpc: url, key: KEYS[OTHER]!, api: failing, gate: net.contracts.gate, log: quiet });
  const err = await stuck.claim(bundle, { title: "Withdraw lost its owner check", summary: "Any account can withdraw the vault's ether.", severity: "Critical" }).catch((e) => e);
  await test_.setBalance({ address: address(OTHER), value: gas });
  expect(err).toBeInstanceOf(AggregateError);
  expect(err.errors).toHaveLength(2);
  expect(err.message).toContain("Filing the bundle for");
  expect(err.message).toContain("failed (Sapper's API answered 503), so nothing was claimed. Taking the bond back failed too");
  expect(err.message).toContain("it is still posted");

  // With gas back, the same claim refunds the bond it finds posted when filing fails again.
  const refunding: Api = { ...listing, file: async () => { throw new Error("Sapper's API answered 503"); } };
  const again = await breaker({ rpc: url, key: KEYS[OTHER]!, api: refunding, gate: net.contracts.gate, log: quiet });
  const second = await again.claim(bundle, { title: "t", summary: "s", severity: "Critical" }).catch((e) => e);
  expect(second.message).toContain("The bond is back in your bond credit");
  expect(second.cause.message).toBe("Sapper's API answered 503");
}, 60_000);

test("a Checker leaves in two runs: the cooldown starts, then the stake comes out", async () => {
  // A key drawn for rounds that are still open waits for them.
  const drawn = await checker({ rpc: url, key: KEYS[ME]!, api, gate: net.contracts.gate, statePath: stateFile(), log: quiet });
  expect(await drawn.leave()).toMatchObject({ step: "cooldown started", amount: STAKE });

  const key = generatePrivateKey();
  const fresh = privateKeyToAccount(key).address;
  await test_.setBalance({ address: fresh, value: parseEther("1") });
  await send(GOV, net.contracts.bountyToken, parseAbi(["function mint(address to, uint256 amount)"]), "mint", [fresh, STAKE]);
  const runner = await checker({ rpc: url, key, api, gate: net.contracts.gate, statePath: stateFile(), log: quiet });
  await runner.stake(STAKE);
  const started = (await runner.leave()) as { step: string; amount: bigint; unlockAt: number };
  expect(started).toMatchObject({ step: "cooldown started", amount: STAKE });
  expect(await runner.leave()).toMatchObject({ step: "cooling down", amount: STAKE, unlockAt: started.unlockAt });
  await warp(started.unlockAt - Number((await pub.getBlock()).timestamp) + 1);
  expect(await drawn.leave()).toMatchObject({ step: "waiting for open rounds" });
  expect(await runner.leave()).toMatchObject({ step: "withdrawn", amount: STAKE });
  expect(await runner.leave()).toEqual({ step: "nothing staked" });
}, 60_000);

test("the CLI exits 0 for --help, and an unreachable API is one line on stderr", async () => {
  const cli = (args: string[], env: Record<string, string> = {}) => {
    const p = Bun.spawnSync(["bun", new URL("../src/cli.ts", import.meta.url).pathname, ...args], { env: { PATH: process.env.PATH ?? "", ...env } });
    return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
  };
  expect(cli(["--help"])).toMatchObject({ code: 0, out: expect.stringContaining("sapper-operator checker leave") });
  expect(cli([]).code).toBe(1);
  const down = cli(["scopes"], { SAPPER_API: "http://127.0.0.1:9" });
  expect(down.code).toBe(1);
  expect(down.err.trim()).toStartWith("Sapper's API at http://127.0.0.1:9 could not be reached");
  expect(down.err.trim().split("\n")).toHaveLength(1);
});

async function measure(b: Bundle) {
  const f = await fork({ upstream: url, block: b.forkBlock, chainId: b.chainId });
  try {
    return await replay(f, b, [], []);
  } finally {
    await f.stop();
  }
}

const cli = (args: string[], env: Record<string, string> = {}) => {
  const p = Bun.spawnSync(["bun", new URL("../src/cli.ts", import.meta.url).pathname, ...args], { env: { PATH: process.env.PATH ?? "", ...env } });
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString().trim() };
};
const asMe = () => ({ RPC_URL: url, SAPPER_GATE: net.contracts.gate, OPERATOR_KEY: KEYS[ME]!.slice(2), SAPPER_API: "http://127.0.0.1:9" });

test("the npm launcher hands the command to bun, passes its exit code back, and says what it needs without bun", () => {
  const node = Bun.which("node");
  if (!node) throw new Error("This test starts the launcher with node; put node on PATH.");
  const launch = (args: string[], env: Record<string, string> = {}) => {
    const p = Bun.spawnSync([node, new URL("../bin/sapper-operator.mjs", import.meta.url).pathname, ...args], { env: { PATH: process.env.PATH ?? "", ...env } });
    return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString().trim() };
  };
  expect(launch(["--version"])).toMatchObject({ code: 0, out: `${pkg.version}\n` });
  expect(launch(["frobnicate"])).toMatchObject({ code: 1, err: 'Unknown command "frobnicate". Run sapper-operator --help.' });
  // The version is read from package.json, so it needs no Bun.
  expect(launch(["--version"], { BUN: "/nonexistent/bun" })).toMatchObject({ code: 0, out: `${pkg.version}\n` });
  expect(launch(["--help"], { BUN: "/nonexistent/bun" })).toMatchObject({ code: 1, out: "", err: "sapper-operator runs on Bun 1.3 or later: https://bun.sh\nBUN is set to /nonexistent/bun, which is not a Bun executable. Point it at one, or unset it to use bun from PATH." });
  expect(launch(["--help"], { PATH: "/usr/bin:/bin" })).toMatchObject({ code: 1, out: "", err: "sapper-operator runs on Bun 1.3 or later: https://bun.sh" });
});

test("one runner per state file: a second refuses in one line, and a dead runner's lock is taken over", async () => {
  const state = stateFile();
  const first = Bun.spawn(["bun", new URL("../src/cli.ts", import.meta.url).pathname, "checker", "run", "--state", state], { env: { PATH: process.env.PATH ?? "", ...asMe() }, stdout: "pipe", stderr: "pipe" });
  try {
    for (let i = 0; i < 100 && !(await Bun.file(`${state}.lock`).exists()); i++) await Bun.sleep(100);
    const second = cli(["checker", "run", "--state", state], asMe());
    expect(second).toMatchObject({ code: 1, err: `Another runner (pid ${first.pid}) is using ${state}. Stop it, or give this runner its own --state.` });
  } finally {
    first.kill(9);
    await first.exited;
  }
  // Killed, the first runner leaves its lock behind; its pid is gone, so the next runner takes the file.
  expect(await Bun.file(`${state}.lock`).text()).toBe(String(first.pid));
  const runner = await checker({ rpc: url, key: KEYS[ME]!, api, gate: net.contracts.gate, statePath: state, log: quiet });
  const stop = new AbortController();
  const running = runner.run(stop.signal, 50);
  await Bun.sleep(200);
  await expect(runner.run(stop.signal)).rejects.toThrow(`Another runner in this process is using ${state}.`);
  stop.abort();
  await running;
  expect(await Bun.file(`${state}.lock`).exists()).toBe(false);
}, 60_000);

test("a state file the kit cannot read, or a folder it cannot write, stops the runner and is left as it was", async () => {
  const start = (statePath: string) => checker({ rpc: url, key: KEYS[ME]!, api, gate: net.contracts.gate, statePath, log: quiet });
  await expect(start(`${tmpdir()}/no-such-folder-${process.pid}/sapper-checker.json`)).rejects.toThrow(`The state file's folder ${tmpdir()}/no-such-folder-${process.pid} does not exist or this user cannot write to it.`);
  for (const text of ["{not json", "{}", "", "[]", '{"entries": []}']) {
    const state = stateFile();
    await Bun.write(state, text);
    await expect(start(state)).rejects.toThrow(`${state} is not a Checker state file this kit can read, so the runner will not start or write over it. Restore it from a backup, or move it aside to start fresh`);
    expect(await Bun.file(state).text()).toBe(text);
  }
}, 60_000);

test("reverts read as the contracts' custom errors, which are the kit's errors", async () => {
  const session = await connect(url, KEYS[ME]!, net.contracts.gate);
  const err = await session.send(net.contracts.checkerNet, checkerNetAbi, "stake", [0n]).catch((e) => e);
  expect(explain(err)).toBe("stake reverted: ZeroAmount");
  const names = new Set<string>();
  for (const name of ["SapperSettlementGate", "SapperCheckerNet", "SapperOperators", "SapperBountyPot", "ERC20"]) {
    for (const item of (await Bun.file(new URL(`${name}.sol/${name}.json`, CONTRACTS)).json()).abi as { type: string; name: string; inputs: { type: string }[] }[]) {
      if (item.type === "error") names.add(`${item.name}(${item.inputs.map((i) => i.type).join(",")})`);
    }
  }
  const kit = ERRORS.map((e) => e.replace(/^error /, "").replace(/ \w+(?=[,)])/g, "").replace(/, /g, ","));
  expect(new Set(kit)).toEqual(names);
});

test("a stake is checked against the balance and the minimum before anything is sent, and approved exactly", async () => {
  const key = generatePrivateKey();
  const fresh = privateKeyToAccount(key).address;
  await test_.setBalance({ address: fresh, value: parseEther("1") });
  const runner = await checker({ rpc: url, key, api, gate: net.contracts.gate, statePath: stateFile(), log: quiet });
  await expect(runner.stake(STAKE)).rejects.toThrow("Insufficient balance: this key holds 0 TUSD, and the stake is 100 TUSD.");
  await send(GOV, net.contracts.bountyToken, parseAbi(["function mint(address to, uint256 amount)"]), "mint", [fresh, 2n * STAKE]);
  await expect(runner.stake(STAKE / 2n)).rejects.toThrow("50 TUSD is below the minimum stake of 100 TUSD.");
  expect(await pub.getTransactionCount({ address: fresh })).toBe(0);
  await runner.stake(STAKE);
  const allowance = await pub.readContract({ address: net.contracts.bountyToken, abi: parseAbi(["function allowance(address, address) view returns (uint256)"]), functionName: "allowance", args: [fresh, net.contracts.checkerNet] });
  expect(allowance).toBe(0n);
}, 60_000);

test("a gate without the operator network, a gate with no code and a contract that is not a gate are each named", async () => {
  const old = await deploy(CONTRACTS, "MockGate.sol", "MockGate");
  await send(GOV, old.address, old.abi, "setCheckerNet", [net.contracts.checkerNet]);
  await send(GOV, old.address, old.abi, "setPot", [net.contracts.pot]);
  await expect(sapperOn(url, old.address)).rejects.toThrow("The operator network is not on Robinhood Chain: its settlement gate has no operator-network functions.");
  const empty = "0x000000000000000000000000000000000000dead";
  await expect(sapperOn(url, empty)).rejects.toThrow(`SAPPER_GATE (${empty}) has no contract on Robinhood Chain.`);
  await expect(sapperOn(url, net.contracts.bountyToken)).rejects.toThrow(`SAPPER_GATE (${net.contracts.bountyToken}) is not a Sapper settlement gate on Robinhood Chain.`);
  await expect(sapperOn(`http://127.0.0.1:1/v2/SECRETRPCKEY444`)).rejects.toThrow("RPC_URL (http://127.0.0.1:1) failed: HTTP request failed.");
});

test("a bundle with no archive endpoint for its chain, or one that lacks its block, says which setting to fix", async () => {
  const b = await drain();
  await expect(forkFor({ rpc: url }, { ...b, chainId: 999 })).rejects.toThrow(`No archive endpoint is set for HyperEVM: RPC_URL (${url}) serves Robinhood Chain. Set ARCHIVE_RPC_URL_999 to an endpoint with past state on chain 999.`);
  await expect(forkFor({ rpc: url, archiveRpcs: { 999: url } }, { ...b, chainId: 999 })).rejects.toThrow(`ARCHIVE_RPC_URL_999 (${url}) serves Robinhood Chain, and the bundle is on HyperEVM.`);
  await expect(forkFor({ rpc: url }, { ...b, forkBlock: 10_000_000 })).rejects.toThrow(`RPC_URL (${url}) lacks block 10000000 on Robinhood Chain. Set it to an archive endpoint that serves that block's state.`);
}, 60_000);

test("the CLI checks the command before any setting, names OPERATOR_KEY without echoing it, and prints whole tokens", async () => {
  expect(cli(["--version"])).toMatchObject({ code: 0, out: `${pkg.version}\n` });
  expect(cli(["checker", "stake", "--help"])).toMatchObject({ code: 0, out: expect.stringContaining("Stakes <amount> whole tokens") });
  expect(cli(["help", "breaker"])).toMatchObject({ code: 0, out: expect.stringContaining("sapper-operator breaker claim") });
  expect(cli(["checker", "frobnicate"])).toMatchObject({ code: 1, err: 'Unknown command "checker frobnicate". Run sapper-operator checker --help.' });
  expect(cli(["frobnicate"])).toMatchObject({ code: 1, err: 'Unknown command "frobnicate". Run sapper-operator --help.' });
  const off = "f".repeat(64);
  for (const [key, said] of [["0x12", "OPERATOR_KEY is not a private key: it needs 64 hex characters, with or without 0x."], [off, "OPERATOR_KEY is not a private key an Ethereum account can have."]] as const) {
    const r = cli(["checker", "status"], { ...asMe(), OPERATOR_KEY: key });
    expect(r).toMatchObject({ code: 1, err: said });
    expect(r.err).not.toContain(BigInt(`0x${off}`).toString());
  }
  expect(cli(["checker", "status"], { ...asMe(), RPC_URL: "http://127.0.0.1:1/v2/SECRETRPCKEY444" })).toMatchObject({ code: 1, err: "RPC_URL (http://127.0.0.1:1) failed: HTTP request failed." });

  const status = cli(["checker", "status"], asMe());
  expect(status.code).toBe(0);
  expect(JSON.parse(status.out)).toMatchObject({ stake: expect.stringMatching(/^[\d,.]+ TUSD$/), pendingUnstake: expect.stringMatching(/ TUSD$/), unpaid: expect.stringMatching(/ TUSD$/) });
}, 60_000);

test("info and scopes on an API without operator routes name its origin only", async () => {
  const closed = Bun.serve({ port: 0, fetch: () => new Response("404 Not Found", { status: 404 }) });
  // The stand-in answers from this process, so the CLI runs without blocking it.
  const run = async (args: string[], env: Record<string, string>) => {
    const p = Bun.spawn(["bun", new URL("../src/cli.ts", import.meta.url).pathname, ...args], { env: { PATH: process.env.PATH ?? "", ...env }, stdout: "pipe", stderr: "pipe" });
    return { code: await p.exited, err: (await new Response(p.stderr).text()).trim() };
  };
  try {
    const at = `http://127.0.0.1:${closed.port}`;
    for (const command of ["scopes", "info"]) {
      expect(await run([command], { SAPPER_API: `${at}/v1?key=SECRETKEY123`, RPC_URL: url })).toEqual({ code: 1, err: `Sapper's API at ${at} does not offer the operator network.` });
    }
  } finally {
    closed.stop(true);
  }
});

