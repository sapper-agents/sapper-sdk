import { keccak256, parseEventLogs, toHex, type Address, type Hex } from "viem";
import { checkerNetAbi, gateAbi, GATE_STATUS, identityAbi, operatorsAbi, potAbi, SEVERITY_NAME } from "./abi";
import { claimMessage, replayInputs, seal, type Api, type WatchedScope } from "./api";
import { chainName, connect, explain, forkFor, tokens, type ArchiveOptions } from "./chain";
import { bundle as bundleSchema, bundleHash, priceTable, rate, replay, SEVERITY, type Bundle, type Severity } from "./replay";

// `gate` is Sapper's settlement gate, for a chain this kit has no record of.
const text = explain;

export type BreakerOptions = { rpc: string; archiveRpcs?: Record<number, string>; archiveRpc?: string; key: Hex; api: Api; gate?: Address; log?: (line: string) => void };

const listing = (scopes: WatchedScope[], b: Bundle) => scopes.find((s) => s.target.toLowerCase() === b.target && s.chainId === b.chainId);

// Replays the bundle on a fresh fork with the contract's listed rules and watch tokens, or the built-in rule alone
// when it is not listed, and rates it with Sapper's price table.
async function measure(opts: ArchiveOptions, b: Bundle, listed: WatchedScope | undefined, prices: unknown) {
  const { rules, watchTokens } = listed ? replayInputs.parse(listed) : { rules: [], watchTokens: [] };
  const lab = await forkFor(opts, b);
  try {
    const m = await replay(lab, b, rules, watchTokens);
    return { confirmed: m.confirmed, reason: m.reason, ...rate(b, m, rules, priceTable.parse(prices)), measurement: m };
  } finally {
    await lab.stop();
  }
}

/**
 * Replays a bundle on this machine as the Checkers will. Needs no key and no operator registry: only an endpoint with
 * the bundle's block and Sapper's API, for the contract's rules and the price table. `open` says whether the contract
 * is open to the operator network; when it is not, only the built-in rule applies and the finding cannot be claimed.
 */
export async function checkBundle(opts: ArchiveOptions & { api: Api }, raw: Bundle) {
  const b = bundleSchema.parse(raw);
  const [net, scopes] = await Promise.all([opts.api.network(), opts.api.scopes()]);
  const listed = listing(scopes, b);
  return { open: Boolean(listed), ...(await measure(opts, b, listed, net.prices)) };
}

// One operator key that claims findings itself: register behind an ERC-8004 agent, bond a claim,
// file its bundle sealed to Sapper's vault key, claim on chain and follow the payout.
export async function breaker(opts: BreakerOptions) {
  const net = await opts.api.network();
  const session = await connect(opts.rpc, opts.key, opts.gate);
  const { pub, address: me, contracts } = session;
  if (net.chainId !== session.chainId) throw new Error(`Sapper's API runs its operator network on chain ${net.chainId}, and RPC_URL serves chain ${session.chainId}.`);
  const log = opts.log ?? console.log;
  const { gate, pot, stakeToken } = contracts;
  // Registering, claiming and a claim's status need the operator registry; a replay does not.
  const registry = () => {
    if (contracts.operators) return contracts.operators;
    throw new Error(`The operator network is not open yet: Sapper's settlement gate on ${chainName(session.chainId)} names no operator registry. \`breaker check\` replays a bundle without it.`);
  };

  const record = () => pub.readContract({ address: registry(), abi: operatorsAbi, functionName: "operatorOf", args: [me] });

  // Mints an agent on the identity registry the gate reads. Skip it if this key already owns one.
  async function createAgent(agentURI?: string) {
    const identity = await pub.readContract({ address: registry(), abi: operatorsAbi, functionName: "identity" });
    const receipt = await session.send(identity, identityAbi, "register", agentURI ? [agentURI] : []);
    return parseEventLogs({ abi: identityAbi, logs: receipt.logs, eventName: "Transfer" })[0]!.args.tokenId;
  }

  const minStake = () => pub.readContract({ address: registry(), abi: operatorsAbi, functionName: "minStake" });

  // The stake goes in only when the key holds it and it reaches the registry's minimum. The registry is approved for
  // exactly this amount.
  async function checkStake(amount: bigint, staked: bigint) {
    const [held, min] = await Promise.all([session.balance(stakeToken.address), minStake()]);
    if (amount <= 0n) throw new Error("The stake must be above 0.");
    if (held < amount) throw new Error(`Insufficient balance: this key holds ${tokens(held, stakeToken)}, and the stake is ${tokens(amount, stakeToken)}.`);
    if (staked + amount < min) throw new Error(`${tokens(staked + amount, stakeToken)} is below the minimum stake of ${tokens(min, stakeToken)}.`);
  }

  // `amount` defaults to the registry's minimum stake, read from the chain.
  async function register(agentId: bigint, amount?: bigint) {
    const stake = amount ?? (await minStake());
    await checkStake(stake, 0n);
    await session.approve(stakeToken.address, registry(), stake);
    return session.send(registry(), operatorsAbi, "register", [agentId, stake]);
  }

  async function addStake(amount: bigint) {
    await checkStake(amount, (await record()).stake);
    await session.approve(stakeToken.address, registry(), amount);
    return session.send(registry(), operatorsAbi, "addStake", [amount]);
  }

  // Replays the bundle the way a Checker will, with the rules and watch tokens the contract is listed with, before a
  // claim. A contract that is not open to the operator network is refused before the replay.
  async function preflight(raw: Bundle) {
    const b = bundleSchema.parse(raw);
    const listed = listing(await opts.api.scopes(), b);
    if (!listed) throw new Error(`${b.target} on chain ${b.chainId} is not open to the operator network.`);
    return measure(opts, b, listed, net.prices);
  }

  // Bonds, files and claims. The claimed severity sets the bond and caps what the finding pays; a
  // rating below it costs the difference between the two bonds, a failed replay costs all of it
  // and a share of the operator's stake.
  async function claim(raw: Bundle, about: { title: string; summary: string; severity: Severity }) {
    const b = bundleSchema.parse(raw);
    const hash = bundleHash(b);
    const findingId = await pub.readContract({ address: registry(), abi: operatorsAbi, functionName: "findingIdOf", args: [me, hash] });
    if (!(await pub.readContract({ address: registry(), abi: operatorsAbi, functionName: "isOpen", args: [b.target, BigInt(b.chainId)] }))) {
      throw new Error("The owner has not opened this contract to the operator network.");
    }
    if (!(await pub.readContract({ address: registry(), abi: operatorsAbi, functionName: "canClaim", args: [me] }))) {
      throw new Error("This operator cannot claim now: check its stake, its open claims and that it still owns its agent.");
    }

    const posted = await pub.readContract({ address: gate, abi: gateAbi, functionName: "bondOf", args: [findingId, me] });
    if (posted.status === 0) {
      await session.approve(stakeToken.address, gate, contracts.bonds[about.severity]);
      await session.send(gate, gateAbi, "postBond", [findingId, SEVERITY[about.severity]]);
      log(`bonded ${findingId} at ${about.severity}`);
    }

    const sealed = await seal(JSON.stringify({ bundle: b, title: about.title, summary: about.summary }), net.vaultKey);
    const signature = await session.account.signMessage({ message: claimMessage(findingId, keccak256(toHex(sealed))) });
    try {
      await opts.api.file({ findingId, operator: me, sealed, signature });
    } catch (err) {
      // A claim without a filed bundle fails its replay, so the bond is taken back instead.
      const filing = `Filing the bundle for ${findingId} failed (${text(err)}), so nothing was claimed.`;
      try {
        await session.send(gate, gateAbi, "cancelBond", [findingId]);
      } catch (cancel) {
        throw new AggregateError([err, cancel], `${filing} Taking the bond back failed too (${text(cancel)}): it is still posted. Run the claim again, or send cancelBond(${findingId}) to the gate yourself.`);
      }
      throw new Error(`${filing} The bond is back in your bond credit; \`breaker withdraw\` moves it to your address.`, { cause: err });
    }
    log(`filed the sealed bundle for ${findingId}`);

    const receipt = await session.send(registry(), operatorsAbi, "claim", [b.target, BigInt(b.chainId), BigInt(b.forkBlock), hash]);
    log(`claimed ${findingId} in ${receipt.transactionHash}`);
    await draw(findingId);
    return { findingId, bundleHash: hash, tx: receipt.transactionHash };
  }

  // The Checkers are drawn from the hash of the block that held the claim, so the draw waits for
  // a later block. Anyone may send it, and Sapper does too; whoever is first, the result is the same.
  async function draw(findingId: Hex) {
    const pending = () => pub.readContract({ address: contracts.checkerNet, abi: checkerNetAbi, functionName: "pendingRound", args: [findingId] });
    let last: unknown;
    for (let attempt = 0; attempt < 20; attempt++) {
      if ((await pending()).seedBlock === 0n) return;
      await session.send(contracts.checkerNet, checkerNetAbi, "draw", [findingId]).catch(async (err) => {
        last = err;
        await Bun.sleep(500);
      });
    }
    if ((await pending()).seedBlock !== 0n) log(`the Checker draw for ${findingId} did not go through after 20 tries${last ? ` (last error: ${text(last)})` : ""}. Anyone may send it, and Sapper does too.`);
  }

  async function track(findingId: Hex) {
    const [g, bond, claimed, unpaid, bondCredit] = await Promise.all([
      pub.readContract({ address: gate, abi: gateAbi, functionName: "finding", args: [findingId] }),
      pub.readContract({ address: gate, abi: gateAbi, functionName: "bondOf", args: [findingId, me] }),
      pub.readContract({ address: registry(), abi: operatorsAbi, functionName: "claimOf", args: [findingId] }),
      pub.readContract({ address: pot, abi: potAbi, functionName: "earningsOf", args: [me] }),
      pub.readContract({ address: gate, abi: gateAbi, functionName: "bondCredit", args: [me] }),
    ]);
    const status = GATE_STATUS[g.status]!;
    return { findingId, status, severity: g.status >= 3 ? SEVERITY_NAME[g.severity]! : null, reviewEndsAt: Number(g.reviewEndsAt), bondHeld: bond.amount, open: claimed.open, unpaid, bondCredit };
  }

  // Frees the claim slot once the gate is done with the finding. Anyone may send it.
  const close = (findingId: Hex) => session.send(registry(), operatorsAbi, "close", [findingId]);

  // Moves bounty payments and returned bonds to this key's own address.
  async function withdraw() {
    const [unpaid, bondCredit] = await Promise.all([
      pub.readContract({ address: pot, abi: potAbi, functionName: "earningsOf", args: [me] }),
      pub.readContract({ address: gate, abi: gateAbi, functionName: "bondCredit", args: [me] }),
    ]);
    if (unpaid > 0n) await session.send(pot, potAbi, "withdrawEarnings", [unpaid]);
    if (bondCredit > 0n) await session.send(gate, gateAbi, "withdrawBondCredit", [bondCredit]);
    return { paid: unpaid, bondReturned: bondCredit };
  }

  const requestUnregister = () => session.send(registry(), operatorsAbi, "requestUnregister");
  const unregister = () => session.send(registry(), operatorsAbi, "unregister");

  return { address: me as Address, network: net, contracts, bountyToken: session.bountyToken, record, createAgent, register, addStake, preflight, claim, draw, track, close, withdraw, requestUnregister, unregister };
}
