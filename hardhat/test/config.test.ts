import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { configVariable } from "hardhat/config";
import type { ConfigurationVariable, ResolvedConfigurationVariable } from "hardhat/types/config";
import { resolveSapper, validateSapperConfig } from "../src/config.js";
import { authFor, deployment } from "../src/tasks/sapper.js";
import type { SapperUserConfig } from "../src/types.js";

const KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const resolver = (env: Record<string, string>) => (v: ConfigurationVariable | string): ResolvedConfigurationVariable => {
  const get = async () => {
    if (typeof v === "string") return v;
    if (env[v.name] === undefined) throw new Error(`Configuration Variable "${v.name}" not found.`);
    return env[v.name]!;
  };
  return { _type: "ResolvedConfigurationVariable", format: "{variable}", get, getUrl: get, getHexString: get, getBigInt: async () => BigInt(await get()) };
};
const paths = async (sapper: unknown) => (await validateSapperConfig({ sapper } as never)).map((e) => e.path.join("."));

describe("the sapper section of hardhat.config", () => {
  it("accepts no section, an empty one and the example's", async () => {
    assert.deepEqual(await validateSapperConfig({}), []);
    assert.deepEqual(await paths({}), []);
    const example: SapperUserConfig = {
      contracts: [{ name: "RewardsVault", args: ["5 ether", 3n, ["$deployer"]] }],
      setup: [{ to: "$RewardsVault", fn: "initialize(address)", args: ["$deployer"] }, { to: "$RewardsVault", value: "10 ether" }],
      rules: [{ id: "owner-fixed", description: "", lhs: { call: { target: "$RewardsVault", fn: "owner() view returns (address)" } }, op: "==", rhs: { const: "$deployer" }, severity: "Critical" }],
      failOn: "critical",
      maxPrice: 25,
      timeoutMinutes: 10,
      apiUrl: "http://127.0.0.1:8787",
      token: configVariable("SAPPER_CI_TOKEN"),
      payerKey: configVariable("SAPPER_PAYER_KEY"),
    };
    assert.deepEqual(await paths(example), []);
    assert.deepEqual(await paths({ rules: "sapper.rules.json", primary: "Vault", contracts: [{ name: "Vault", path: "contracts/Vault.sol" }] }), []);
  });

  it("points at each mistake", async () => {
    assert.deepEqual(await paths("RewardsVault"), ["sapper"]);
    assert.deepEqual(await paths({ contracts: [] }), ["sapper.contracts"]);
    assert.deepEqual(await paths({ contracts: [{ name: "Rewards Vault" }, { name: "B", path: "B.json", value: "lots" }] }), ["sapper.contracts.0.name", "sapper.contracts.1.path", "sapper.contracts.1.value"]);
    assert.deepEqual(await paths({ setup: [{ to: "RewardsVault", fn: "initialize" }] }), ["sapper.setup.0.to", "sapper.setup.0.fn"]);
    assert.deepEqual(
      await paths({ rules: [{ id: "x", description: "d", lhs: { call: { target: "$V", fn: "owner" } }, op: "=", rhs: { value: 1 }, severity: "Severe" }] }),
      ["sapper.rules.0.op", "sapper.rules.0.severity", "sapper.rules.0.lhs.call.fn", "sapper.rules.0.rhs"],
    );
    assert.deepEqual(await paths({ contracts: [{ name: "A" }], primary: "B" }), ["sapper.primary"]);
    assert.deepEqual(await paths({ failOn: "severe", maxPrice: "25 USDG", timeoutMinutes: 0, apiUrl: "api", token: 7, disclosureKey: "short" }), [
      "sapper.failOn", "sapper.maxPrice", "sapper.timeoutMinutes", "sapper.apiUrl", "sapper.token", "sapper.disclosureKey",
    ]);
    assert.deepEqual(await paths({ chainId: "99901", payWith: "card", lane: "solana", approvePermit2: "yes", rpcUrl: "rpc" }), [
      "sapper.chainId", "sapper.payWith", "sapper.lane", "sapper.approvePermit2", "sapper.rpcUrl",
    ]);
    assert.deepEqual(await paths({ apiUrl: "http://api.example.com", rpcUrl: "ws://rpc.test" }), ["sapper.rpcUrl", "sapper.apiUrl"]);
    assert.deepEqual(await paths({ apiUrl: "http://127.0.0.1:8800", rpcUrl: "http://127.0.0.1:8545" }), []);
    for (const maxPrice of [0, "0", 5000, "1000.000001"]) assert.deepEqual(await paths({ maxPrice }), ["sapper.maxPrice"]);
    for (const maxPrice of [0.01, "1000", 25]) assert.deepEqual(await paths({ maxPrice }), []);
  });

  it("names contract for contracts, and warns about keys it does not read, which a JavaScript config would let pass", async () => {
    const warned: string[] = [];
    const check = async (sapper: unknown) => (await validateSapperConfig({ sapper } as never, (w) => warned.push(w))).map((e) => `${e.path.join(".")}: ${e.message}`);
    assert.deepEqual(await check({ contract: [{ name: "Vault" }] }), ['sapper.contract: Unknown key. The contracts to deploy go in "contracts", an array such as [{ "name": "RewardsVault" }].']);
    assert.deepEqual(warned, []);
    assert.deepEqual(await check({ contracts: [{ name: "Vault" }], failon: "low", maxprice: 30, approvePermit2: true, fooBar: 1 }), []);
    assert.deepEqual(warned, ["Warning: The sapper section of the Hardhat config has keys hardhat-sapper does not read, and ignores: failon (did you mean failOn?), maxprice (did you mean maxPrice?), fooBar."]);
  });

  it("resolves defaults, and keeps the deployment only when it lists contracts", async () => {
    const plain = resolveSapper(undefined, resolver({}));
    assert.deepEqual(plain, { failOn: "high", maxPrice: "25", approvePermit2: false, timeoutMinutes: 30, apiUrl: "https://api.sapperagents.com" });
    const full = resolveSapper({ contracts: [{ name: "Vault" }], failOn: "low", maxPrice: 2.5, token: configVariable("T") }, resolver({ T: "sapper_ci_abc" }));
    assert.deepEqual(full.deployment?.contracts, [{ name: "Vault" }]);
    assert.equal(full.maxPrice, "2.5");
    assert.equal(await full.token?.get(), "sapper_ci_abc");
    const elsewhere = resolveSapper({ contracts: [{ name: "Vault" }], chainId: 4663, payWith: "scan-time", lane: "sapr" }, resolver({}));
    assert.equal(elsewhere.deployment?.chainId, 4663);
    assert.equal(elsewhere.payWith, "scan-time");
    assert.equal(elsewhere.lane, "sapr");
  });
});

describe("where the deployment comes from", () => {
  const dir = mkdtempSync(join(tmpdir(), "sapper-hh-"));
  const config = resolveSapper({}, resolver({}));

  it("asks for one when there is none", () => {
    assert.throws(() => deployment(dir, config), /add a "sapper" section to your Hardhat config, or a sapper.json beside it/);
  });

  it("reads sapper.json, the same file the GitHub Action reads", () => {
    writeFileSync(join(dir, "sapper.json"), JSON.stringify({ contracts: [{ name: "Vault", args: ["1 ether"] }], rules: "rules.json" }));
    assert.deepEqual(deployment(dir, config), { cfg: { contracts: [{ name: "Vault", args: ["1 ether"] }], rules: "rules.json" }, label: "sapper.json" });
  });

  it("prefers hardhat.config, unless --file names another file", () => {
    const inConfig = resolveSapper({ contracts: [{ name: "Other" }] }, resolver({}));
    assert.equal(deployment(dir, inConfig).cfg.contracts[0]!.name, "Other");
    writeFileSync(join(dir, "ci.json"), JSON.stringify({ contracts: [{ name: "Ci" }] }));
    assert.equal(deployment(dir, inConfig, "ci.json").cfg.contracts[0]!.name, "Ci");
    assert.throws(() => deployment(dir, inConfig, "nope.json"), /No file at nope.json/);
  });

  it("lists every problem in a file", () => {
    writeFileSync(join(dir, "bad.json"), JSON.stringify({ setup: [{ to: "Vault" }] }));
    assert.throws(() => deployment(dir, config, "bad.json"), /bad.json has problems:\n {2}contracts: List at least one contract to deploy.\n {2}setup.0.to: Expected an address/);
    writeFileSync(join(dir, "broken.json"), "{ contracts: [");
    assert.throws(() => deployment(dir, config, "broken.json"), /broken.json is not valid JSON/);
  });
});

describe("who pays", () => {
  const config = resolveSapper({ disclosureKey: "x".repeat(43) }, resolver({}));

  it("uses a CI token or a payer key, never both", async () => {
    assert.deepEqual(await authFor(config, { SAPPER_CI_TOKEN: " sapper_ci_abc\n" }, "25"), { token: "sapper_ci_abc", payWith: "budget" });
    await assert.rejects(authFor(config, { SAPPER_CI_TOKEN: "sapper_ci_abc", SAPPER_PAYER_KEY: KEY }, "25"), /^HardhatPluginError: Set SAPPER_CI_TOKEN or SAPPER_PAYER_KEY, and leave the other unset\.$/);
    const both = resolveSapper({ token: "sapper_ci_abc", payerKey: KEY }, resolver({}));
    await assert.rejects(authFor(both, {}, "25"), /Set SAPPER_CI_TOKEN or SAPPER_PAYER_KEY, and leave the other unset/);
    assert.deepEqual(await authFor(config, { SAPPER_CI_TOKEN: "sapper_ci_abc" }, { maxPrice: "25", payWith: "scan-time" }), { token: "sapper_ci_abc", payWith: "scan-time" });
    await assert.rejects(authFor(config, { SAPPER_CI_TOKEN: "sapper_ci_abc" }, { maxPrice: "25", payWith: "x402" }), /To pay per run, use SAPPER_PAYER_KEY/);
  });

  it("pays per run from the payer key, within the max price", async () => {
    assert.deepEqual(await authFor(config, { SAPPER_PAYER_KEY: KEY.slice(2) }, "2.5"), { paymentKey: KEY, payWith: "x402", maxPrice: 2_500_000n, disclosureKey: "x".repeat(43) });
  });

  it("takes the lane, scan time and the approval from the options", async () => {
    assert.deepEqual(await authFor(config, { SAPPER_PAYER_KEY: KEY, SAPPER_RPC_URL: "http://127.0.0.1:8545" }, { maxPrice: "25", lane: "elysium", approve: true }), {
      paymentKey: KEY, payWith: "x402", maxPrice: 25_000_000n, lane: "elysium", disclosureKey: "x".repeat(43), approve: { rpc: "http://127.0.0.1:8545" },
    });
    assert.equal(((await authFor(config, { SAPPER_PAYER_KEY: KEY }, { maxPrice: "25", payWith: "scan-time" })) as { payWith: string }).payWith, "scan-time");
    await assert.rejects(authFor(config, { SAPPER_PAYER_KEY: KEY }, { maxPrice: "25", lane: "solana" }), /--lane must be one of base, elysium, sapr, home/);
    await assert.rejects(authFor(config, { SAPPER_PAYER_KEY: KEY }, { maxPrice: "25", payWith: "budget" }), /The monthly budget comes with a CI token/);
  });

  it("reads both from configuration variables, so hardhat-keystore can hold them", async () => {
    const vars = resolveSapper({ token: configVariable("MISSING"), payerKey: configVariable("KEY") }, resolver({ KEY }));
    assert.equal(((await authFor(vars, {}, "25")) as { paymentKey: string }).paymentKey, KEY);
    const none = resolveSapper({ token: configVariable("MISSING") }, resolver({}));
    await assert.rejects(authFor(none, {}, "25"), /Configuration Variable "MISSING" not found/);
  });

  it("never repeats a malformed key, or one off the curve, in hex or as a number", async () => {
    const leaky = `${KEY}ff`;
    await assert.rejects(authFor(config, { SAPPER_PAYER_KEY: leaky }, "25"), (err: Error) => !err.message.includes(leaky.slice(2, 20)) && /not a private key/.test(err.message));
    for (const off of [`0x${"f".repeat(64)}`, "0".repeat(64), "fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141"]) {
      await assert.rejects(authFor(config, { SAPPER_PAYER_KEY: off }, "25"), (err: Error) => err.message.endsWith("SAPPER_PAYER_KEY is not a private key an Ethereum account can have.") && !err.message.includes(BigInt(`0x${off.replace(/^0x/, "")}`).toString()));
    }
    await assert.rejects(authFor(config, { SAPPER_PAYER_KEY: KEY }, "25 USDG"), /--max-price must be an amount in US dollars/);
  });

  it("refuses a max price out of range whatever the credential", async () => {
    for (const env of [{ SAPPER_CI_TOKEN: "sapper_ci_abc" }, { SAPPER_PAYER_KEY: KEY }]) {
      for (const maxPrice of ["abc", "0", "5000"]) {
        await assert.rejects(authFor(config, env, maxPrice), new RegExp(`^HardhatPluginError: --max-price must be an amount in US dollars above 0 and at most 1,000, such as 25, got ${maxPrice}\\.$`));
      }
    }
  });

  it("says what to set when there is nothing", async () => {
    await assert.rejects(authFor(config, {}, "25"), /Set SAPPER_CI_TOKEN to a CI token from the Sapper console, or SAPPER_PAYER_KEY/);
  });
});
