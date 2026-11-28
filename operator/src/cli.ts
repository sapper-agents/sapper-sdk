#!/usr/bin/env bun
import { parseArgs } from "node:util";
import { parseUnits, type Address, type Hex } from "viem";
import { sapperApi } from "./api";
import { breaker } from "./breaker";
import { sapperOn } from "./chain";
import { checker } from "./checker";
import { bundle as bundleSchema, rule, SEVERITIES, type Severity } from "./replay";

const usage = `sapper-operator: run a Sapper Checker, or claim findings as a Breaker operator.

Reads OPERATOR_KEY (the staked key), RPC_URL, SAPPER_API (defaults to https://api.sapperagents.com) and the
endpoints that serve past state for replays: ARCHIVE_RPC_URL_<chain id> for a bundle on that chain, else
ARCHIVE_RPC_URL, else RPC_URL. Sapper's contracts are read from its settlement gate on RPC_URL's chain; on a
chain this kit has no record of, name the gate with SAPPER_GATE or --gate.

  sapper-operator info                      network terms: stake, bonds, contracts, vault key (needs RPC_URL)
  sapper-operator scopes                    contracts open to the operator network, with their rules

  sapper-operator checker stake <amount>    stake into the Checker pool
  sapper-operator checker run [--state sapper-checker.json] [--from-block n]
  sapper-operator checker status
  sapper-operator checker collect           move payments for verified work to your address

  sapper-operator breaker agent [--uri <agent uri>]         mint an ERC-8004 agent for this key
  sapper-operator breaker register --agent <id> [--stake <amount>]
  sapper-operator breaker check --bundle b.json [--rules rules.json]
  sapper-operator breaker claim --bundle b.json --title "..." --summary "..." [--severity High] [--rules rules.json]
  sapper-operator breaker status [<findingId>]
  sapper-operator breaker close <findingId>
  sapper-operator breaker withdraw          move bounty payments and returned bonds to your address
  sapper-operator breaker leave             start the exit cooldown; run it again after the cooldown to take the stake out`;

const { values, positionals } = parseArgs({
  args: Bun.argv.slice(2),
  allowPositionals: true,
  options: {
    bundle: { type: "string" }, rules: { type: "string" }, title: { type: "string" }, summary: { type: "string" }, severity: { type: "string" },
    agent: { type: "string" }, stake: { type: "string" }, uri: { type: "string" }, state: { type: "string" }, "from-block": { type: "string" }, gate: { type: "string" }, help: { type: "boolean", short: "h" },
  },
});

const [role, command, arg] = positionals;
const print = (v: unknown) => console.log(JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x), 2));
const fail = (message: string): never => {
  console.error(message);
  process.exit(1);
};
const need = (name: string) => process.env[name] || fail(`${name} is not set`);

if (values.help || !role) {
  console.log(usage);
  process.exit(role ? 0 : 1);
}

const api = sapperApi(process.env.SAPPER_API);
const gate = (values.gate ?? process.env.SAPPER_GATE) as Address | undefined;
if (role === "info") {
  // The terms come from Sapper's API; the contracts, the stake token and the bonds the kit uses come from the chain.
  const [net, on] = await Promise.all([api.network(), sapperOn(need("RPC_URL"), gate)]);
  const { stakeToken, bonds, ...contracts } = on.contracts;
  print({ ...net, chainId: on.chainId, contracts, stakeToken, bonds });
} else if (role === "scopes") print(await api.scopes());
else {
  const archiveRpcs = Object.fromEntries(Object.entries(process.env).flatMap(([k, v]) => (/^ARCHIVE_RPC_URL_\d+$/.test(k) && v ? [[Number(k.slice(16)), v]] : [])));
  const opts = { rpc: need("RPC_URL"), archiveRpc: process.env.ARCHIVE_RPC_URL, archiveRpcs, key: need("OPERATOR_KEY") as Hex, api, gate };
  const readBundle = async () => bundleSchema.parse(await Bun.file(values.bundle ?? fail("--bundle is required")).json());
  // What the Checkers will replay with: the contract's declared rules and watch tokens, as listed.
  const inputsFor = async (target: string) => {
    const listed = (await api.scopes()).find((s) => s.target === target);
    return { rules: values.rules ? rule.array().parse(await Bun.file(values.rules).json()) : (listed?.rules ?? []), watchTokens: listed?.watchTokens ?? [] };
  };

  if (role === "checker") {
    const c = await checker({ ...opts, statePath: values.state ?? "sapper-checker.json", fromBlock: values["from-block"] ? Number(values["from-block"]) : undefined });
    if (command === "run") await c.run();
    else if (command === "status") print(await c.status());
    else if (command === "collect") print({ collected: await c.collect() });
    else if (command === "stake") print({ tx: (await c.stake(parseUnits(arg ?? fail("give an amount"), c.contracts.stakeToken.decimals))).transactionHash });
    else fail(usage);
  } else if (role === "breaker") {
    const b = await breaker(opts);
    const units = (v: string) => parseUnits(v, b.contracts.stakeToken.decimals);
    if (command === "agent") print({ agentId: await b.createAgent(values.uri) });
    else if (command === "register") print({ tx: (await b.register(BigInt(values.agent ?? fail("--agent is required")), values.stake ? units(values.stake) : undefined)).transactionHash });
    else if (command === "check") {
      const bundle = await readBundle();
      const { rules, watchTokens } = await inputsFor(bundle.target);
      print(await b.preflight(bundle, rules, watchTokens));
    }
    else if (command === "claim") {
      const bundle = await readBundle();
      const { rules, watchTokens } = await inputsFor(bundle.target);
      const check = await b.preflight(bundle, rules, watchTokens);
      if (!check.confirmed) fail(`The bundle does not reproduce here: ${check.reason}. Claiming it would cost the bond and part of the stake.`);
      const severity = (values.severity ?? check.severity) as Severity;
      if (!SEVERITIES.includes(severity)) fail(`--severity is one of ${SEVERITIES.join(", ")}`);
      print(await b.claim(bundle, { title: values.title ?? fail("--title is required"), summary: values.summary ?? fail("--summary is required"), severity }));
    } else if (command === "status") print(arg ? await b.track(arg as Hex) : await b.record());
    else if (command === "close") print({ tx: (await b.close((arg ?? fail("give a finding id")) as Hex)).transactionHash });
    else if (command === "withdraw") print(await b.withdraw());
    else if (command === "leave") {
      const r = await b.record();
      print({ tx: (await (r.unlockAt === 0n ? b.requestUnregister() : b.unregister())).transactionHash });
    } else fail(usage);
  } else fail(usage);
}
