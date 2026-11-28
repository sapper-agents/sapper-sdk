#!/usr/bin/env bun
import { parseArgs } from "node:util";
import { BaseError, parseUnits, type Address, type Hex } from "viem";
import { z } from "zod";
import { sapperApi } from "./api";
import { breaker } from "./breaker";
import { sapperOn } from "./chain";
import { checker } from "./checker";
import { bundle as bundleSchema, SEVERITIES, type Severity } from "./replay";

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
  sapper-operator checker leave             start the exit cooldown on your stake; run it again after the cooldown to take it out

  sapper-operator breaker agent [--uri <agent uri>]         mint an ERC-8004 agent for this key
  sapper-operator breaker register --agent <id> [--stake <amount>]
  sapper-operator breaker check --bundle b.json  replay it as the Checkers will, with the contract's listed rules
  sapper-operator breaker claim --bundle b.json --title "..." --summary "..." [--severity High]
  sapper-operator breaker status [<findingId>]
  sapper-operator breaker close <findingId>
  sapper-operator breaker withdraw          move bounty payments and returned bonds to your address
  sapper-operator breaker leave             start the exit cooldown; run it again after the cooldown to take the stake out`;

const print = (v: unknown) => console.log(JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x), 2));
const fail = (message: string): never => {
  console.error(message);
  process.exit(1);
};
const need = (name: string) => process.env[name] || fail(`${name} is not set`);
const text = (err: unknown) => {
  if (err instanceof z.ZodError) return z.prettifyError(err);
  if (err instanceof BaseError) return [err.shortMessage, err.details].filter(Boolean).join(" ");
  return err instanceof Error ? err.message : String(err);
};

async function main() {
  const { values, positionals } = parseArgs({
    args: Bun.argv.slice(2),
    allowPositionals: true,
    options: {
      bundle: { type: "string" }, title: { type: "string" }, summary: { type: "string" }, severity: { type: "string" },
      agent: { type: "string" }, stake: { type: "string" }, uri: { type: "string" }, state: { type: "string" }, "from-block": { type: "string" }, gate: { type: "string" }, help: { type: "boolean", short: "h" },
    },
  });
  const [role, command, arg] = positionals;
  if (values.help) return console.log(usage);
  if (!role) return fail(usage);

  const api = sapperApi(process.env.SAPPER_API);
  const gate = (values.gate ?? process.env.SAPPER_GATE) as Address | undefined;
  if (role === "info") {
    // The terms come from Sapper's API; the contracts, the stake token and the bonds the kit uses come from the chain.
    const [net, on] = await Promise.all([api.network(), sapperOn(need("RPC_URL"), gate)]);
    const { stakeToken, bonds, ...contracts } = on.contracts;
    return print({ ...net, chainId: on.chainId, contracts, stakeToken, bonds });
  }
  if (role === "scopes") return print(await api.scopes());

  const archiveRpcs = Object.fromEntries(Object.entries(process.env).flatMap(([k, v]) => (/^ARCHIVE_RPC_URL_\d+$/.test(k) && v ? [[Number(k.slice(16)), v]] : [])));
  const opts = { rpc: need("RPC_URL"), archiveRpc: process.env.ARCHIVE_RPC_URL, archiveRpcs, key: need("OPERATOR_KEY") as Hex, api, gate };
  const readBundle = async () => bundleSchema.parse(await Bun.file(values.bundle ?? fail("--bundle is required")).json());

  if (role === "checker") {
    const c = await checker({ ...opts, statePath: values.state ?? "sapper-checker.json", fromBlock: values["from-block"] ? Number(values["from-block"]) : undefined });
    if (command === "run") return c.run();
    if (command === "status") return print(await c.status());
    if (command === "collect") return print({ collected: await c.collect() });
    if (command === "stake") return print({ tx: (await c.stake(parseUnits(arg ?? fail("give an amount"), c.contracts.stakeToken.decimals))).transactionHash });
    if (command === "leave") return print(await c.leave());
    return fail(usage);
  }
  if (role !== "breaker") return fail(usage);
  const b = await breaker(opts);
  const units = (v: string) => parseUnits(v, b.contracts.stakeToken.decimals);
  if (command === "agent") return print({ agentId: await b.createAgent(values.uri) });
  if (command === "register") return print({ tx: (await b.register(BigInt(values.agent ?? fail("--agent is required")), values.stake ? units(values.stake) : undefined)).transactionHash });
  if (command === "check") return print(await b.preflight(await readBundle()));
  if (command === "claim") {
    const bundle = await readBundle();
    const check = await b.preflight(bundle);
    if (!check.confirmed) fail(`The bundle does not reproduce here: ${check.reason}. Claiming it would cost the bond and part of the stake.`);
    const severity = (values.severity ?? check.severity) as Severity;
    if (!SEVERITIES.includes(severity)) fail(`--severity is one of ${SEVERITIES.join(", ")}`);
    return print(await b.claim(bundle, { title: values.title ?? fail("--title is required"), summary: values.summary ?? fail("--summary is required"), severity }));
  }
  if (command === "status") return print(arg ? await b.track(arg as Hex) : await b.record());
  if (command === "close") return print({ tx: (await b.close((arg ?? fail("give a finding id")) as Hex)).transactionHash });
  if (command === "withdraw") return print(await b.withdraw());
  if (command === "leave") {
    const r = await b.record();
    return print({ tx: (await (r.unlockAt === 0n ? b.requestUnregister() : b.unregister())).transactionHash });
  }
  return fail(usage);
}

await main().catch((err) => fail(text(err)));
