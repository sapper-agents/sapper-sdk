import { accessSync, closeSync, constants, openSync, readFileSync, statSync, unlinkSync, writeSync } from "node:fs";
import { chmod, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { keccak256, parseAbiItem, toHex, type Address, type Hex } from "viem";
import { checkerNetAbi, gateAbi, GATE_STATUS, potAbi, SEVERITY_NAME } from "./abi";
import { boxKeypair, packageMessage, replayPackage, type Api, type ReplayPackage } from "./api";
import { connect, explain, forkFor, origin, revertName, tokens, unanswered } from "./chain";
import { ballot, bundle as bundleSchema, bundleHash, commitmentOf, passes, rate, replay, resultHash, rootCause, RULING, SEVERITY, UNAVAILABLE, voteCommitmentOf, type Bundle, type Measurement } from "./replay";

export type CheckerOptions = {
  rpc: string;
  // Serve state at each bundle's pinned block: `archiveRpcs` by the bundle's chain id, then `archiveRpc`, then `rpc`.
  archiveRpcs?: Record<number, string>;
  archiveRpc?: string;
  key: Hex;
  api: Api;
  // Sapper's settlement gate, for a chain this kit has no record of. The other contracts are read from it.
  gate?: Address;
  // Salts wait here between commit and reveal. Lose the file and the reveal is lost with it. Default
  // sapper-checker.json in the working directory.
  statePath?: string;
  fromBlock?: number;
  lookback?: number;
  logRange?: number;
  log?: (line: string) => void;
};

type Entry = {
  kind: "round" | "vote";
  findingId: Hex;
  commitEnd: number;
  revealEnd: number;
  salt?: Hex;
  passed?: boolean;
  result?: Hex;
  ruling?: keyof typeof RULING;
  severity?: keyof typeof SEVERITY;
  reason?: string;
  // The commitment on chain, once it is there.
  commitment?: Hex;
  revealTx?: Hex;
  missed?: boolean;
  // Committed or revealed from somewhere else: nothing more for this runner to do.
  elsewhere?: boolean;
};

type State = { checker?: Address; block: number | null; entries: Record<string, Entry> };
type Claimed = { target: Address; chainId: bigint; forkBlock: bigint; bundleHash: Hex };

const roundOpened = parseAbiItem("event RoundOpened(bytes32 indexed findingId, address[] checkers, uint64 commitEnd, uint64 revealEnd)");
const voteOpened = parseAbiItem("event VoteOpened(bytes32 indexed findingId, address[] checkers, uint64 commitEnd, uint64 revealEnd, uint8 rated, uint8 claim, uint8 claimed)");

// A bundle stands behind a claim only when it is the one the claim names.
export const matchesClaim = (b: Bundle, g: Claimed) =>
  bundleHash(b) === g.bundleHash && b.target === g.target.toLowerCase() && BigInt(b.chainId) === g.chainId && BigInt(b.forkBlock) === g.forkBlock;

const randomSalt = () => keccak256(toHex(crypto.getRandomValues(new Uint8Array(32))));
const ZERO = `0x${"00".repeat(32)}`;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

// The salts on file are the only way to reveal what was committed, so a file this kit cannot read is never replaced.
function readState(path: string, fromBlock?: number): State {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { block: fromBlock != null ? fromBlock - 1 : null, entries: {} };
    throw new Error(`${path} cannot be read (${(err as NodeJS.ErrnoException).code ?? explain(err)}). Fix its permissions, or pass --state with another file.`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  if (!isObject(parsed) || !isObject(parsed.entries) || !(parsed.block === null || Number.isSafeInteger(parsed.block))) {
    throw new Error(`${path} is not a Checker state file this kit can read, so the runner will not start or write over it. Restore it from a backup, or move it aside to start fresh, knowing that any round committed with a salt only in it cannot be revealed and costs stake.`);
  }
  return parsed as State;
}

function checkFolder(path: string) {
  const dir = dirname(path);
  let writable = false;
  try {
    writable = statSync(dir).isDirectory();
    if (writable) accessSync(dir, constants.W_OK);
  } catch {
    writable = false;
  }
  if (!writable) throw new Error(`The state file's folder ${dir} does not exist or this user cannot write to it. Create it, or pass --state with a file in a folder you can write.`);
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
};

// One runner per state file: two on the same file overwrite each other's salts, and a commit whose salt is lost can
// never be revealed. The lock holds the runner's pid; a lock whose process has died is taken over.
const held = new Set<string>();
function lock(path: string) {
  const at = `${path}.lock`;
  if (held.has(path)) throw new Error(`Another runner in this process is using ${path}. Give this runner its own --state.`);
  for (;;) {
    try {
      const fd = openSync(at, "wx", 0o600);
      writeSync(fd, String(process.pid));
      closeSync(fd);
      held.add(path);
      return () => {
        held.delete(path);
        if (readFileSync(at, "utf8").trim() === String(process.pid)) unlinkSync(at);
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw new Error(`Could not lock ${path} (${(err as NodeJS.ErrnoException).code ?? explain(err)}).`);
    }
    const pid = Number(readFileSync(at, "utf8").trim());
    if (Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid && alive(pid)) throw new Error(`Another runner (pid ${pid}) is using ${path}. Stop it, or give this runner its own --state.`);
    unlinkSync(at);
  }
}

// Runs one staked Checker key: finds the rounds and dispute votes it is drawn for, replays each
// finding on a fresh fork and commits, then reveals when the window opens.
export async function checker(opts: CheckerOptions) {
  const session = await connect(opts.rpc, opts.key, opts.gate);
  const { pub, address: me, contracts } = session;
  const log = opts.log ?? console.log;
  const netAt = contracts.checkerNet;
  const gateAt = contracts.gate;
  const statePath = resolve(opts.statePath ?? "sapper-checker.json");
  checkFolder(statePath);
  const state = readState(statePath, opts.fromBlock);
  if (state.checker && state.checker !== me) throw new Error(`${statePath} holds the rounds of the Checker ${state.checker}. Give ${me} its own state file.`);
  state.checker = me;
  // The salts are secrets until revealed: written whole or not at all, readable by this user only.
  async function save() {
    const next = `${statePath}.${process.pid}.tmp`;
    await writeFile(next, JSON.stringify(state, null, 2), { mode: 0o600 });
    await chmod(next, 0o600);
    await rename(next, statePath);
  }

  async function fetchPackage(findingId: Hex): Promise<ReplayPackage | null> {
    const box = await boxKeypair();
    const issued = new Date().toISOString();
    const signature = await session.account.signMessage({ message: packageMessage(findingId, box.publicKey, issued) });
    const answer = await opts.api.package(findingId, { checker: me, key: box.publicKey, issued, signature });
    if (!answer.available) return null;
    // A package that does not parse is voted like a missing one: every Checker is sent the same package.
    const pkg = replayPackage.safeParse(JSON.parse(box.open(answer.sealed)));
    const parsed = bundleSchema.safeParse(pkg.data?.bundle);
    if (!pkg.success || !parsed.success) return null;
    const claimed = await pub.readContract({ address: gateAt, abi: gateAbi, functionName: "finding", args: [findingId] });
    return matchesClaim(parsed.data, claimed) ? { ...pkg.data, bundle: parsed.data } : null;
  }

  async function measure(pkg: ReplayPackage): Promise<Measurement> {
    const lab = await forkFor(opts, pkg.bundle);
    try {
      return await replay(lab, pkg.bundle, pkg.rules, pkg.watchTokens);
    } finally {
      await lab.stop();
    }
  }

  // The same duplicate rule Sapper's own Checkers apply, from chain data alone.
  async function knownIssue(findingId: Hex, g: { client: Address; target: Address; chainId: bigint }, cause: Hex, ref: Hex) {
    if (BigInt(ref) === 0n) return false;
    if (ref.toLowerCase() === cause.toLowerCase()) return true;
    if (ref.toLowerCase() === findingId.toLowerCase()) return false;
    const orig = await pub.readContract({ address: gateAt, abi: gateAbi, functionName: "finding", args: [ref] });
    const rated = ["review", "disputed", "settled"].includes(GATE_STATUS[orig.status] ?? "");
    return rated && orig.client === g.client && orig.target === g.target && orig.chainId === g.chainId && orig.rootCauseHash.toLowerCase() === cause.toLowerCase();
  }

  // What this key has on chain for the round: its commitment, zero when there is none, and whether it revealed.
  async function onChain(e: Entry) {
    const v = await pub.readContract({ address: netAt, abi: checkerNetAbi, functionName: e.kind === "round" ? "voteOf" : "ballotOf", args: [e.findingId, me] });
    return { commitment: v.commitment, revealed: v.revealed };
  }

  // The commitment the salt on file makes, if there is one.
  const mine = (e: Entry) =>
    !e.salt ? undefined : e.kind === "round" ? commitmentOf(e.findingId, me, e.passed!, e.result!, e.salt) : voteCommitmentOf(e.findingId, me, e.ruling!, e.severity!, e.salt);

  // Checked before every commit. A commitment on chain that the salt on file makes is this runner's own, landed before
  // it could record it. Any other was made with a salt this file never had, so it cannot be revealed from here.
  async function committedAlready(e: Entry) {
    const { commitment, revealed } = await onChain(e);
    if (commitment === ZERO) return false;
    if (commitment === mine(e)) {
      e.commitment = commitment;
      return true;
    }
    e.elsewhere = true;
    if (!revealed) log(`the salt for this key's commit on ${e.findingId} is not on file, so this runner cannot reveal it. Another runner with this key made it.`);
    return true;
  }

  // A commit that failed is retried with the result and salt already on file: the first attempt may still land, and
  // only that salt opens it.
  async function commitRound(e: Entry) {
    if (!e.result) {
      const pkg = await fetchPackage(e.findingId);
      const m = pkg ? await measure(pkg) : null;
      e.passed = m ? passes(m) : false;
      e.result = m ? resultHash(m) : UNAVAILABLE;
      e.reason = !m ? "no bundle matching the claim was filed" : m.confirmed && !e.passed ? "replay reached HyperCore, which a fork cannot verify" : m.reason;
    }
    e.salt ??= randomSalt();
    await save();
    if (!(await send(e, "commit", commitmentOf(e.findingId, me, e.passed!, e.result, e.salt)))) return;
    log(`committed ${e.findingId}: ${e.passed ? "reproduced" : "not reproduced"} (${e.reason})`);
  }

  // A commit that reverts with AlreadyCommitted landed earlier, from this file's salt or another's.
  async function send(e: Entry, functionName: "commit" | "commitVote", commitment: Hex) {
    try {
      await session.send(netAt, checkerNetAbi, functionName, [e.findingId, commitment]);
    } catch (err) {
      if (revertName(err) === "AlreadyCommitted" && (await committedAlready(e))) return false;
      throw err;
    }
    e.commitment = commitment;
    return true;
  }

  async function commitVote(e: Entry) {
    if (!e.ruling || !e.severity) {
      const pkg = await fetchPackage(e.findingId);
      if (!pkg) throw new Error(`no bundle on file for the disputed finding ${e.findingId}`);
      const [g, d] = await Promise.all([
        pub.readContract({ address: gateAt, abi: gateAbi, functionName: "finding", args: [e.findingId] }),
        pub.readContract({ address: gateAt, abi: gateAbi, functionName: "disputeOf", args: [e.findingId] }),
      ]);
      const m = await measure(pkg);
      const rubric = rate(pkg.bundle, m, pkg.rules, pkg.prices);
      const duplicate = await knownIssue(e.findingId, g, rootCause(pkg.bundle), d.duplicateOf);
      const choice = ballot(SEVERITY_NAME[g.severity]!, rubric.severity, duplicate);
      [e.ruling, e.severity, e.reason] = [choice.ruling, choice.severity, m.reason];
    }
    e.salt ??= randomSalt();
    await save();
    if (!(await send(e, "commitVote", voteCommitmentOf(e.findingId, me, e.ruling, e.severity, e.salt)))) return;
    log(`voted on ${e.findingId}: ${e.ruling === "Lower" ? `lower to ${e.severity}` : e.ruling.toLowerCase()}`);
  }

  // Reveals open when the commit window closes, or as soon as every drawn Checker has committed.
  async function reveal(e: Entry, now: number) {
    const r = await pub.readContract({ address: netAt, abi: checkerNetAbi, functionName: e.kind === "round" ? "round" : "voteRound", args: [e.findingId] });
    if (now <= e.commitEnd && r.committed < r.assigned.length) return;
    try {
      const receipt = e.kind === "round"
        ? await session.send(netAt, checkerNetAbi, "reveal", [e.findingId, e.passed!, e.result!, e.salt!])
        : await session.send(netAt, checkerNetAbi, "revealVote", [e.findingId, RULING[e.ruling!], SEVERITY[e.severity!], e.salt!]);
      e.revealTx = receipt.transactionHash;
    } catch (err) {
      // A reveal sent just before a restart has landed already.
      if (revertName(err) !== "AlreadyRevealed") throw err;
      e.elsewhere = true;
      return;
    }
    log(`revealed ${e.findingId}`);
  }

  async function discover(head: number) {
    const range = opts.logRange ?? 2_000;
    let from = state.block === null ? Math.max(0, head - (opts.lookback ?? 5_000)) : state.block + 1;
    while (from <= head) {
      const to = Math.min(head, from + range - 1);
      const logs = await pub.getLogs({ address: netAt, events: [roundOpened, voteOpened], fromBlock: BigInt(from), toBlock: BigInt(to) });
      for (const l of logs) {
        if (!l.args.checkers?.some((a) => a.toLowerCase() === me)) continue;
        const kind = l.eventName === "RoundOpened" ? "round" : "vote";
        state.entries[`${kind}:${l.args.findingId}`] ??= { kind, findingId: l.args.findingId!, commitEnd: Number(l.args.commitEnd), revealEnd: Number(l.args.revealEnd) };
      }
      state.block = to;
      from = to + 1;
    }
  }

  // A round whose commit window closed with nothing from this file. Only a round this runner had a salt for is its
  // own miss; for the rest the chain says whether this key took part from somewhere else.
  async function closedWithoutCommit(e: Entry) {
    e.missed = true;
    if (e.salt) return log(`missed the commit window for ${e.findingId}: this costs stake`);
    if ((await onChain(e)).revealed) e.elsewhere = true;
    else log(`no salt on file for round ${e.findingId}`);
  }

  // One line per failure. An endpoint that does not answer is named by its setting and its scheme and host.
  const said = (err: unknown) => (unanswered(err) ? `RPC_URL (${origin(opts.rpc)}) failed: ${explain(err)}` : explain(err));

  // One pass: pick up new draws, commit what is due, reveal what has opened.
  async function tick() {
    await discover(Number(await pub.getBlockNumber({ cacheTime: 0 })));
    const now = await session.now();
    for (const e of Object.values(state.entries)) {
      if (e.revealTx || e.missed || e.elsewhere) continue;
      try {
        // A commitment found on chain from this file's salt goes on to its reveal in the same pass.
        if (!e.commitment && !(await committedAlready(e))) {
          if (now > e.commitEnd) await closedWithoutCommit(e);
          else await (e.kind === "round" ? commitRound(e) : commitVote(e));
        } else if (e.elsewhere) continue;
        else if (now > e.revealEnd) {
          e.missed = true;
          log(`missed the reveal window for ${e.findingId}: this costs stake`);
        } else await reveal(e, now);
      } catch (err) {
        log(`${e.findingId}: ${said(err)}`);
      }
    }
    const done = Object.entries(state.entries).filter(([, e]) => e.revealTx || e.missed || e.elsewhere);
    for (const [key] of done.slice(0, Math.max(0, done.length - 200))) delete state.entries[key];
    await save();
  }

  // Holds the state file's lock while it runs, so a second runner on the same file refuses to start.
  async function run(signal?: AbortSignal, intervalMs = 3_000) {
    const release = lock(statePath);
    try {
      log(`checker ${me} on chain ${session.chainId}`);
      while (!signal?.aborted) {
        await tick().catch((err) => log(said(err)));
        await Bun.sleep(intervalMs);
      }
    } finally {
      release();
    }
  }

  async function status() {
    const [record, eligible, earned] = await Promise.all([
      pub.readContract({ address: netAt, abi: checkerNetAbi, functionName: "checkerOf", args: [me] }),
      pub.readContract({ address: netAt, abi: checkerNetAbi, functionName: "isEligible", args: [me] }),
      pub.readContract({ address: contracts.pot, abi: potAbi, functionName: "earningsOf", args: [me] }),
    ]);
    return { address: me, stake: record.stake, pendingUnstake: record.pending, strikes: record.strikes, removed: record.removed, drawable: eligible, unpaid: earned };
  }

  // The stake goes in only when the key holds it and the key's stake then reaches the minimum. The Checker network is
  // approved for exactly this amount.
  async function stake(amount: bigint) {
    const token = contracts.stakeToken;
    const [held, min, record] = await Promise.all([
      session.balance(token.address),
      pub.readContract({ address: netAt, abi: checkerNetAbi, functionName: "minStake" }),
      pub.readContract({ address: netAt, abi: checkerNetAbi, functionName: "checkerOf", args: [me] }),
    ]);
    if (amount <= 0n) throw new Error("The stake must be above 0.");
    if (held < amount) throw new Error(`Insufficient balance: this key holds ${tokens(held, token)}, and the stake is ${tokens(amount, token)}.`);
    if (record.stake + amount < min) throw new Error(`${tokens(record.stake + amount, token)} is below the minimum stake of ${tokens(min, token)}.`);
    await session.approve(token.address, netAt, amount);
    return session.send(netAt, checkerNetAbi, "stake", [amount]);
  }

  // Moves what the pot owes this key to the key's own address.
  async function collect() {
    const owed = await pub.readContract({ address: contracts.pot, abi: potAbi, functionName: "earningsOf", args: [me] });
    if (owed > 0n) await session.send(contracts.pot, potAbi, "withdrawEarnings", [owed]);
    return owed;
  }

  // Leaving takes two calls: the first starts the exit cooldown on the whole stake, and once it has passed and no
  // open round holds the key, the next one takes the stake out. Each call says where the key stands.
  async function leave() {
    const c = await pub.readContract({ address: netAt, abi: checkerNetAbi, functionName: "checkerOf", args: [me] });
    if (c.pending === 0n) {
      if (c.stake === 0n) return { step: "nothing staked" as const };
      const { transactionHash: tx } = await session.send(netAt, checkerNetAbi, "requestUnstake", [c.stake]);
      const after = await pub.readContract({ address: netAt, abi: checkerNetAbi, functionName: "checkerOf", args: [me] });
      return { step: "cooldown started" as const, amount: c.stake, unlockAt: Number(after.unlockAt), tx };
    }
    if ((await session.now()) < Number(c.unlockAt)) return { step: "cooling down" as const, amount: c.pending, unlockAt: Number(c.unlockAt) };
    if (c.openRounds > 0) return { step: "waiting for open rounds" as const, amount: c.pending, openRounds: c.openRounds };
    const { transactionHash: tx } = await session.send(netAt, checkerNetAbi, "withdrawStake");
    return { step: "withdrawn" as const, amount: c.pending, tx };
  }

  return { address: me, contracts, bountyToken: session.bountyToken, tick, run, status, stake, collect, leave, entries: () => Object.values(state.entries) };
}
