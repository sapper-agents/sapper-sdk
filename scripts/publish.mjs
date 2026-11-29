#!/usr/bin/env node
// Publishes every npm package in this repository whose version is not on the registry yet, dependencies first.
// After each publish it waits until the registry serves the new version, so the packages that depend on it
// install. --dry-run runs `npm publish --dry-run` for each package instead, and publishes nothing.
//
//   node scripts/publish.mjs [--dry-run]
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REGISTRY = "https://registry.npmjs.org";
const POLL_MS = 15_000;
const WAIT_MS = 10 * 60_000;

// In publishing order: the client before the two packages built on it.
const PACKAGES = [
  "agents/typescript/client",
  "agents/typescript/agentkit",
  "agents/typescript/plugin-sapper",
  "mcp",
  "hardhat",
  "operator",
  "metamask-snap",
];

const args = process.argv.slice(2);
const unknown = args.filter((a) => a !== "--dry-run");
if (unknown.length) {
  console.error(`Unknown argument ${unknown[0]}. Usage: node scripts/publish.mjs [--dry-run]`);
  process.exit(1);
}
const dryRun = args.includes("--dry-run");

const run = (command, argv, cwd = ROOT) => spawnSync(command, argv, { cwd, stdio: "inherit" }).status === 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The versions the registry lists for a package, read without credentials, as anyone installing it would.
async function published(name) {
  const res = await fetch(`${REGISTRY}/${name.replace("/", "%2f")}`, { headers: { accept: "application/json" } });
  if (res.status === 404) return new Set();
  if (!res.ok) throw new Error(`${REGISTRY} answered ${res.status} for ${name}.`);
  return new Set(Object.keys((await res.json()).versions ?? {}));
}

async function waitFor(name, version) {
  const start = Date.now();
  for (;;) {
    await sleep(POLL_MS);
    const seconds = Math.round((Date.now() - start) / 1000);
    try {
      if ((await published(name)).has(version)) return console.log(`${name}@${version} is on the registry after ${seconds} s.`);
    } catch (err) {
      console.log(`${name}@${version}: ${err.message} Trying again.`);
    }
    if (Date.now() - start >= WAIT_MS) throw new Error(`${name}@${version} was published but the registry does not list it after ${seconds} s. Check npmjs.com before running this again.`);
  }
}

if (!dryRun) {
  if (spawnSync("git", ["status", "--porcelain"], { cwd: ROOT, encoding: "utf8" }).stdout.trim()) {
    console.error("The working tree has changes. Publish from a clean checkout of main.");
    process.exit(1);
  }
  if (!run("npm", ["whoami"])) {
    console.error("npm has no login for the registry. Run npm login with an account in the sapper-agents organisation.");
    process.exit(1);
  }
}

try {
  for (const dir of PACKAGES) {
    const cwd = join(ROOT, dir);
    const { name, version } = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8"));
    if ((await published(name)).has(version)) {
      console.log(`${name}@${version} is on the registry already. Skipped.`);
      continue;
    }
    // npm 11 refuses a prerelease without a tag, and latest must stay on a release.
    const tag = version.includes("-") ? ["--tag", "next"] : [];
    console.log(`\n${dryRun ? "Checking" : "Publishing"} ${name}@${version} from ${dir}.`);
    // npm publish runs the package's prepack and prepublishOnly scripts: the builds, and the agents' tests.
    if (!run("npm", ["publish", "--access", "public", ...tag, ...(dryRun ? ["--dry-run"] : [])], cwd)) {
      throw new Error(`npm publish failed for ${name}@${version}. Nothing after it was published.`);
    }
    if (!dryRun) await waitFor(name, version);
  }
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
