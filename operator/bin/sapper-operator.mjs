#!/usr/bin/env node
// The kit is TypeScript that runs on Bun. Installed with npm, this finds Bun and hands the command to it.
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

if (process.versions.bun) {
  await import(cli);
} else {
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
  const child = spawn(process.env.BUN || "bun", [cli, ...process.argv.slice(2)], { stdio: "inherit" });
  for (const signal of signals) process.on(signal, () => child.kill(signal));
  child.on("error", (err) => {
    if (err.code !== "ENOENT") throw err;
    console.error("sapper-operator runs on Bun 1.3 or later: https://bun.sh");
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
