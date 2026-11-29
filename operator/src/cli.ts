#!/usr/bin/env bun
import { parseArgs } from "node:util";
import { parseUnits, type Address, type Hex } from "viem";
import { z } from "zod";
import pkg from "../package.json" with { type: "json" };
import { sapperApi, scopesText } from "./api";
import { breaker, checkBundle } from "./breaker";
import { chainName, explain, gateOn, nativeSymbol, operatorKey, rpcChainId, sapperOn, tokens, tokensUp } from "./chain";
import { checker } from "./checker";
import { bundle as bundleSchema, SEVERITIES, type Severity } from "./replay";

const usage = `sapper-operator ${pkg.version}: run a Sapper Checker, or claim findings as a Breaker operator.

Reads OPERATOR_KEY (the staked key), RPC_URL, SAPPER_API (defaults to https://api.sapperagents.com) and the
endpoints that serve past state for replays: ARCHIVE_RPC_URL_<chain id> for a bundle on that chain, else
ARCHIVE_RPC_URL, else RPC_URL. Sapper's contracts are read from its settlement gate on RPC_URL's chain; on a
chain this kit has no record of, name the gate with SAPPER_GATE or --gate. Amounts are in whole tokens.

  sapper-operator info                      network terms from Sapper's API, with the contracts, stake token and
                                            bonds on RPC_URL's chain (needs SAPPER_API and RPC_URL)
  sapper-operator scopes                    contracts open to the operator network, with their rules (JSON when piped)

  sapper-operator checker stake <amount>    stake into the Checker pool
  sapper-operator checker run [--state sapper-checker.json] [--from-block n]
  sapper-operator checker status
  sapper-operator checker collect           move payments for verified work to your address
  sapper-operator checker leave             start the exit cooldown on your stake; run it again after the cooldown to take it out

  sapper-operator breaker agent [--uri <agent uri>]         mint an ERC-8004 agent for this key
  sapper-operator breaker register --agent <id> [--stake <amount>]
  sapper-operator breaker check --bundle b.json  replay it on this machine as the Checkers will; needs no key
  sapper-operator breaker claim --bundle b.json --title "..." --summary "..." [--severity High]
  sapper-operator breaker status [<findingId>]
  sapper-operator breaker close <findingId>
  sapper-operator breaker withdraw          move bounty payments and returned bonds to your address
  sapper-operator breaker leave             start the exit cooldown; run it again after the cooldown to take the stake out

Run sapper-operator <command> --help for one command, and --version for the version.`;

const KEY = "Needs OPERATOR_KEY and RPC_URL.";
const HELP: Record<string, string> = {
  info: "sapper-operator info\n\nPrints the operator network's terms from Sapper's API (SAPPER_API), with Sapper's contracts, the stake token and the bonds read from the settlement gate on RPC_URL's chain. Needs RPC_URL, and SAPPER_GATE on a chain this kit has no record of.",
  scopes: "sapper-operator scopes\n\nLists the contracts their owners opened to the operator network, with their rules, from Sapper's API (SAPPER_API). Prints JSON when its output is not a terminal. With RPC_URL set, it needs SAPPER_GATE on a chain this kit has no record of, as info does.",
  "checker stake": `sapper-operator checker stake <amount>\n\nStakes <amount> whole tokens, for example 1000000 for 1,000,000 $SAPR, into the Checker pool. sapper-operator info shows the minimum. Checks the key's balance and the minimum stake first, then approves exactly that amount. ${KEY}`,
  "checker run": `sapper-operator checker run [--state sapper-checker.json] [--from-block n]\n\nWatches for the rounds and dispute votes this key is drawn for, replays each on a fresh fork, commits and reveals. --state is where salts wait between commit and reveal, one runner per file. --from-block is where a new state file starts looking. ${KEY} It also reads SAPPER_API and the archive endpoints.`,
  "checker status": `sapper-operator checker status\n\nPrints this key's stake, stake waiting to leave, strikes, whether it can be drawn, and payments not yet collected. ${KEY}`,
  "checker collect": `sapper-operator checker collect\n\nMoves payments for verified work to this key's address. ${KEY}`,
  "checker leave": `sapper-operator checker leave\n\nStarts the exit cooldown on the whole stake. Run it again after the cooldown to take the stake out; each run says where the key stands. ${KEY}`,
  "breaker agent": `sapper-operator breaker agent [--uri <agent uri>]\n\nMints an ERC-8004 agent for this key on the identity registry the operator registry reads. ${KEY}`,
  "breaker register": `sapper-operator breaker register --agent <id> [--stake <amount>]\n\nRegisters this key behind the agent, staking <amount> whole tokens, or the registry's minimum stake. Checks the balance and the minimum first. ${KEY}`,
  "breaker check": "sapper-operator breaker check --bundle b.json\n\nReplays the bundle on a fresh fork as the Checkers will, with the contract's listed rules, and rates it. A contract that is not open to the operator network is replayed with the built-in rule alone. Needs no key and no operator registry: only an endpoint with the bundle's block (ARCHIVE_RPC_URL_<chain id>, ARCHIVE_RPC_URL or RPC_URL) and SAPPER_API.",
  "breaker claim": `sapper-operator breaker claim --bundle b.json --title "..." --summary "..." [--severity High]\n\nReplays the bundle, posts the bond, files the bundle sealed to Sapper, claims on chain and makes the Checker draw. ${KEY}`,
  "breaker status": `sapper-operator breaker status [<findingId>]\n\nPrints this operator's record, or one finding's status, bond and payments. ${KEY}`,
  "breaker close": `sapper-operator breaker close <findingId>\n\nFrees the claim slot of a finding that settled, was rejected or expired. ${KEY}`,
  "breaker withdraw": `sapper-operator breaker withdraw\n\nMoves bounty payments and returned bonds to this key's address. ${KEY}`,
  "breaker leave": `sapper-operator breaker leave\n\nStarts the exit cooldown, which needs every claim closed. Run it again after the cooldown to take the stake out. ${KEY}`,
};
HELP.checker = Object.entries(HELP).filter(([k]) => k.startsWith("checker ")).map(([, v]) => v.split("\n")[0]).join("\n");
HELP.breaker = Object.entries(HELP).filter(([k]) => k.startsWith("breaker ")).map(([, v]) => v.split("\n")[0]).join("\n");

const json = (v: unknown) => JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x), 2);
const print = (v: unknown) => console.log(json(v));
const fail = (message: string): never => {
  console.error(message);
  process.exit(1);
};
const text = (err: unknown) => (err instanceof z.ZodError ? z.prettifyError(err) : explain(err));
const date = (seconds: number | bigint) => (Number(seconds) > 0 ? new Date(Number(seconds) * 1000).toISOString() : null);
const stamped = (line: string) => console.log(`${new Date().toISOString()} ${line}`);

// Never repeats the value: a URL may carry a key.
function url(name: string, value: string | undefined) {
  if (!value) return fail(`${name} is not set.${name === "RPC_URL" ? " Set it to an RPC endpoint for Elysium, Sapper's home chain, such as https://rpc.elysium.kinetiq.xyz." : ""}`);
  if (!URL.canParse(value) || !/^https?:$/.test(new URL(value).protocol)) fail(`${name} must be an http or https URL.`);
  return value;
}

function gateSetting(flag?: string) {
  const gate = flag ?? process.env.SAPPER_GATE;
  if (gate !== undefined && !/^0x[0-9a-fA-F]{40}$/.test(gate)) fail(`${flag ? "--gate" : "SAPPER_GATE"} must be a contract address: 0x and 40 hex characters.`);
  return gate as Address | undefined;
}

// The endpoints a replay reads past state from. RPC_URL is the last of them, and optional here.
function archives() {
  const archiveRpcs = Object.fromEntries(Object.entries(process.env).flatMap(([k, v]) => (/^ARCHIVE_RPC_URL_\d+$/.test(k) && v ? [[Number(k.slice(16)), url(k, v)]] : [])));
  const archiveRpc = process.env.ARCHIVE_RPC_URL ? url("ARCHIVE_RPC_URL", process.env.ARCHIVE_RPC_URL) : undefined;
  return { archiveRpcs, archiveRpc, rpc: process.env.RPC_URL ? url("RPC_URL", process.env.RPC_URL) : undefined };
}

function settings(gateFlag?: string) {
  const raw = process.env.OPERATOR_KEY;
  if (!raw) fail("OPERATOR_KEY is not set. Set it to the private key that holds your stake.");
  let key: Hex;
  try {
    key = operatorKey(raw!);
  } catch (err) {
    return fail((err as Error).message);
  }
  const gate = gateSetting(gateFlag);
  return { ...archives(), rpc: url("RPC_URL", process.env.RPC_URL), key, gate };
}

async function main() {
  let parsed;
  try {
    parsed = parseArgs({
      args: Bun.argv.slice(2),
      allowPositionals: true,
      options: {
        bundle: { type: "string" }, title: { type: "string" }, summary: { type: "string" }, severity: { type: "string" },
        agent: { type: "string" }, stake: { type: "string" }, uri: { type: "string" }, state: { type: "string" }, "from-block": { type: "string" }, gate: { type: "string" },
        help: { type: "boolean", short: "h" }, version: { type: "boolean", short: "v" },
      },
    });
  } catch (err) {
    return fail(`${(err as Error).message.split(". ")[0]}. Run sapper-operator --help.`);
  }
  const { values, positionals } = parsed;
  if (values.version) return console.log(pkg.version);
  const [role, command, arg] = positionals[0] === "help" ? positionals.slice(1) : positionals;
  const asked = positionals[0] === "help" || values.help;
  if (!role) return asked ? console.log(usage) : fail(usage);

  // Commands are checked before any setting, so a typo is named first.
  const roles = ["info", "scopes", "checker", "breaker"];
  if (!roles.includes(role)) return fail(`Unknown command "${role}". Run sapper-operator --help.`);
  const name = role === "checker" || role === "breaker" ? `${role}${command ? ` ${command}` : ""}` : role;
  if (command && !HELP[name]) return fail(`Unknown command "${name}". Run sapper-operator ${role} --help.`);
  if (asked) return console.log(HELP[name]);
  if ((role === "checker" || role === "breaker") && !command) return fail(`${HELP[role]}\n\nRun sapper-operator ${role} <command> --help for one command.`);

  // What a command needs on its command line is checked before any setting, so a missing flag is named first.
  if (role === "breaker" && (command === "check" || command === "claim")) {
    if (!values.bundle) return fail(`--bundle is required: sapper-operator breaker ${command} --bundle bundle.json`);
    if (command === "claim" && !values.title) return fail('--title is required: a one-line name for the finding, such as --title "Withdraw lost its owner check"');
    if (command === "claim" && !values.summary) return fail("--summary is required: what the bundle does and what it takes from the contract");
  }
  const readBundle = async () => {
    const file = Bun.file(values.bundle!);
    if (!(await file.exists())) return fail(`No bundle at ${values.bundle}.`);
    let raw: unknown;
    try {
      raw = await file.json();
    } catch {
      return fail(`${values.bundle} is not valid JSON.`);
    }
    return bundleSchema.parse(raw);
  };

  const api = sapperApi(process.env.SAPPER_API ? url("SAPPER_API", process.env.SAPPER_API) : undefined);
  if (role === "scopes") {
    // The list needs only the API, but with RPC_URL set a chain this kit has no record of is refused, as info refuses it.
    if (process.env.RPC_URL) gateOn(await rpcChainId(url("RPC_URL", process.env.RPC_URL)), gateSetting(values.gate));
    const scopes = await api.scopes();
    return console.log(process.stdout.isTTY ? scopesText(scopes) : json(scopes));
  }
  if (role === "info") {
    // The terms come from Sapper's API; the contracts, the stake token and the bonds the kit uses come from the chain.
    const gate = gateSetting(values.gate);
    const rpc = url("RPC_URL", process.env.RPC_URL);
    const net = await api.network();
    const on = await sapperOn(rpc, gate);
    const { stakeToken, bonds, ...contracts } = on.contracts;
    // Minimums and bonds round up, so a stake of the amount shown meets them.
    const least = (v: bigint) => tokensUp(v, stakeToken);
    const operators = (net as { operators?: { stake?: string }[] }).operators?.map((o) => (o.stake === undefined ? o : { ...o, stake: tokens(BigInt(o.stake), stakeToken) }));
    // The engine's price tables name the native token "eth" on every chain. Printed as "native" with its symbol, so
    // HYPE's price on Elysium does not read as ether's.
    const prices = net.prices && Object.fromEntries(Object.entries(net.prices).map(([k, p]) => (k.toLowerCase() === "eth" ? ["native", { symbol: nativeSymbol(net.chainId), ...p }] : [k, p])));
    return print({ ...net, prices, minStake: least(BigInt(net.minStake)), chainId: on.chainId, contracts, stakeToken, bonds: Object.fromEntries(Object.entries(bonds).map(([s, v]) => [s, least(v)])), ...(operators ? { operators } : {}) });
  }
  if (role === "breaker" && command === "check") {
    const bundle = await readBundle();
    const check = await checkBundle({ ...archives(), api }, bundle);
    if (!check.open) console.error(`${bundle.target} on ${chainName(bundle.chainId)} is not open to outside operators, so this replay used the built-in rule alone. It cannot be claimed until its owner opens it to the operator network.`);
    return print(check);
  }

  const opts = { ...settings(values.gate), api };

  if (role === "checker") {
    const fromBlock = values["from-block"];
    if (fromBlock !== undefined && !/^\d+$/.test(fromBlock)) fail("--from-block must be a block number.");
    const c = await checker({ ...opts, statePath: values.state ?? "sapper-checker.json", fromBlock: fromBlock ? Number(fromBlock) : undefined, log: stamped });
    const stake = (v: bigint) => tokens(v, c.contracts.stakeToken);
    if (command === "run") return c.run();
    if (command === "status") {
      const [s, bounty] = await Promise.all([c.status(), c.bountyToken()]);
      return print({ ...s, stake: stake(s.stake), pendingUnstake: stake(s.pendingUnstake), unpaid: tokens(s.unpaid, bounty) });
    }
    if (command === "collect") return print({ collected: tokens(await c.collect(), await c.bountyToken()) });
    if (command === "stake") {
      const amount = parseUnits(arg ?? fail("Give the amount to stake, in whole tokens: sapper-operator checker stake 1000000"), c.contracts.stakeToken.decimals);
      return print({ staked: stake(amount), tx: (await c.stake(amount)).transactionHash });
    }
    const left: { step: string; amount?: bigint; unlockAt?: number } = await c.leave();
    return print({ ...left, ...(left.amount !== undefined ? { amount: stake(left.amount) } : {}), ...(left.unlockAt !== undefined ? { unlockAt: date(left.unlockAt) } : {}) });
  }

  const b = await breaker({ ...opts, log: stamped });
  const stake = (v: bigint) => tokens(v, b.contracts.stakeToken);
  const units = (v: string) => parseUnits(v, b.contracts.stakeToken.decimals);
  if (command === "agent") return print({ agentId: await b.createAgent(values.uri) });
  if (command === "register") return print({ tx: (await b.register(BigInt(values.agent ?? fail("--agent is required: the id of your ERC-8004 agent, which sapper-operator breaker agent prints")), values.stake ? units(values.stake) : undefined)).transactionHash });
  if (command === "claim") {
    const bundle = await readBundle();
    const check = await b.preflight(bundle);
    if (!check.confirmed) fail(`The bundle does not reproduce here: ${check.reason}. Claiming it would cost the bond and part of the stake.`);
    const severity = (values.severity ?? check.severity) as Severity;
    if (!SEVERITIES.includes(severity)) fail(`--severity is one of ${SEVERITIES.join(", ")}.`);
    return print(await b.claim(bundle, { title: values.title!, summary: values.summary!, severity }));
  }
  if (command === "status") {
    const bounty = await b.bountyToken();
    if (arg) {
      const t = await b.track(arg as Hex);
      return print({ ...t, reviewEndsAt: date(t.reviewEndsAt), bondHeld: stake(t.bondHeld), unpaid: tokens(t.unpaid, bounty), bondCredit: stake(t.bondCredit) });
    }
    const r = await b.record();
    return print({ ...r, stake: stake(r.stake), unlockAt: date(r.unlockAt) });
  }
  if (command === "close") return print({ tx: (await b.close((arg ?? fail("Give the finding id: sapper-operator breaker close <findingId>")) as Hex)).transactionHash });
  if (command === "withdraw") {
    const w = await b.withdraw();
    return print({ paid: tokens(w.paid, await b.bountyToken()), bondReturned: stake(w.bondReturned) });
  }
  const r = await b.record();
  return print({ tx: (await (r.unlockAt === 0n ? b.requestUnregister() : b.unregister())).transactionHash });
}

await main().catch((err) => fail(text(err)));
