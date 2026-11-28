import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { before, describe, it } from "node:test";
import type { HardhatRuntimeEnvironment } from "hardhat/types/hre";
import { compiled } from "../src/artifacts.js";
import { repositoryName, runContext } from "../src/context.js";
import { fixtureHre } from "./helpers.js";

describe("reading what Hardhat built", () => {
  let hre: HardhatRuntimeEnvironment;
  before(async () => {
    hre = await fixtureHre();
    await hre.tasks.getTask("build").run({ noTests: true, quiet: true, defaultBuildProfile: "production" });
  });

  it("takes creation code, the ABI and the project's sources, the contract's own file first", async () => {
    const vault = await compiled(hre.artifacts, { name: "Vault" });
    assert.match(vault.bytecode, /^0x60[0-9a-f]+$/);
    assert.ok(vault.abi.some((f) => (f as { name?: string }).name === "initialize"));
    assert.deepEqual(Object.keys(vault.sources), ["contracts/Vault.sol", "contracts/Owned.sol"]);
    assert.match(vault.sources["contracts/Vault.sol"]!, /contract Vault is Owned/);
  });

  it("tells apart contracts that share a name by their path", async () => {
    await assert.rejects(compiled(hre.artifacts, { name: "Token" }), /Token is defined in more than one file \(contracts\/a\/Token.sol, contracts\/b\/Token.sol\). Add "path"/);
    const b = await compiled(hre.artifacts, { name: "Token", path: "contracts/b/Token.sol" });
    assert.deepEqual(Object.keys(b.sources), ["contracts/b/Token.sol"]);
  });

  it("refuses what a fresh deployer cannot deploy", async () => {
    await assert.rejects(compiled(hre.artifacts, { name: "Owned" }), /Owned has no creation code/);
    await assert.rejects(compiled(hre.artifacts, { name: "UsesFees" }), /UsesFees needs linked libraries \(Fees\)/);
    await assert.rejects(compiled(hre.artifacts, { name: "Missing" }), /No artifact for Missing/);
    await assert.rejects(compiled(hre.artifacts, { name: "Vault", path: "contracts/Other.sol" }), /No artifact for Vault in contracts\/Other.sol/);
  });

  it("leaves npm packages out of the sources", async () => {
    const info = { input: { sources: { "npm/@openzeppelin/contracts@5.4.0/access/Ownable.sol": { content: "library" }, "project/contracts/Vault.sol": { content: "mine" } } } };
    const dir = mkdtempSync(join(tmpdir(), "sapper-hh-"));
    writeFileSync(join(dir, "bi.json"), JSON.stringify(info));
    const artifacts = {
      getAllFullyQualifiedNames: async () => new Set(["contracts/Vault.sol:Vault"]),
      readArtifact: async () => ({ bytecode: "0x6080", abi: [], linkReferences: {}, inputSourceName: "project/contracts/Vault.sol" }),
      getBuildInfoId: async () => "bi",
      getBuildInfoPath: async () => join(dir, "bi.json"),
    };
    assert.deepEqual((await compiled(artifacts as never, { name: "Vault" })).sources, { "contracts/Vault.sol": "mine" });
  });
});

describe("labelling the run", () => {
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "ignore" });

  it("names the repository from its remote", () => {
    assert.equal(repositoryName("git@github.com:acme/rewards-contracts.git"), "acme/rewards-contracts");
    assert.equal(repositoryName("https://gitlab.com/acme/vaults"), "acme/vaults");
    assert.equal(repositoryName(""), undefined);
  });

  it("sends the commit only while the project matches it", () => {
    const dir = mkdtempSync(join(tmpdir(), "sapper-hh-git-"));
    git(dir, "init", "-q", "-b", "rewards");
    git(dir, "remote", "add", "origin", "git@github.com:acme/rewards-contracts.git");
    writeFileSync(join(dir, "Vault.sol"), "contract Vault {}");
    git(dir, "add", ".");
    git(dir, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", "vault");
    const clean = runContext(dir, {});
    assert.equal(clean.repository, "acme/rewards-contracts");
    assert.equal(clean.ref, "rewards");
    assert.match(clean.sha!, /^[0-9a-f]{40}$/);
    writeFileSync(join(dir, "Pot.sol"), "contract Pot {}");
    assert.deepEqual(runContext(dir, {}), { repository: "acme/rewards-contracts", ref: "rewards" });
    assert.deepEqual(runContext(mkdtempSync(join(tmpdir(), "sapper-hh-nogit-")), {}), {});
  });

  it("uses the workflow's pull request on GitHub Actions", () => {
    const dir = mkdtempSync(join(tmpdir(), "sapper-hh-gh-"));
    const event = join(dir, "event.json");
    writeFileSync(event, JSON.stringify({ pull_request: { number: 42, head: { sha: "8f3c2a1d9b7e4f60a5c3d2e1f0b9a8c7d6e5f4a3" } } }));
    const env = { GITHUB_ACTIONS: "true", GITHUB_REPOSITORY: "acme/rewards-contracts", GITHUB_EVENT_PATH: event, GITHUB_HEAD_REF: "rewards", GITHUB_SERVER_URL: "https://github.com", GITHUB_RUN_ID: "7" };
    assert.deepEqual(runContext(dir, env), {
      repository: "acme/rewards-contracts", ref: "rewards", sha: "8f3c2a1d9b7e4f60a5c3d2e1f0b9a8c7d6e5f4a3", pullRequest: 42, runUrl: "https://github.com/acme/rewards-contracts/actions/runs/7",
    });
  });
});
