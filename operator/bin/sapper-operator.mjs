#!/usr/bin/env node
// The kit is TypeScript that runs on Bun. Installed with npm, this finds Bun and hands the command to it.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const args = process.argv.slice(2);

if (process.versions.bun) {
  await import(cli);
} else if (args.length === 1 && (args[0] === "--version" || args[0] === "-v")) {
  // The version needs no Bun, so a machine without it can still say which kit it has.
  console.log(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version);
} else {
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
  const child = spawn(process.env.BUN || "bun", [cli, ...args], { stdio: "inherit" });
  for (const signal of signals) process.on(signal, () => child.kill(signal));
  child.on("error", (err) => {
    if (err.code !== "ENOENT" && err.code !== "EACCES") throw err;
    const named = process.env.BUN ? `\nBUN is set to ${process.env.BUN}, which is not a Bun executable. Point it at one, or unset it to use bun from PATH.` : "";
    console.error(`sapper-operator runs on Bun 1.3 or later: https://bun.sh${named}`);
    process.exit(1);
  });
  child.on("exit", (code, signal) => {
    if (signal === null) process.exit(code ?? 1);
    // Die of the same signal, so a supervisor sees how the runner stopped.
    for (const s of signals) process.removeAllListeners(s);
    process.kill(process.pid, signal);
    process.exit(1);
  });
}
