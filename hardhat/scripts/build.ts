// Bundles the plugin with the client code it shares with the GitHub Action, so the package has no
// dependency beyond viem and its hardhat peer. Declarations cover what users import: the plugin and the
// config types it adds to hardhat.config.
import { copyFileSync, rmSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
rmSync(join(root, "dist"), { recursive: true, force: true });
rmSync(join(root, ".types"), { recursive: true, force: true });

const out = await Bun.build({
  entrypoints: ["src/index.ts", "src/hooks/config.ts", "src/tasks/sapper.ts"].map((f) => join(root, f)),
  root: join(root, "src"),
  outdir: join(root, "dist"),
  target: "node",
  format: "esm",
  splitting: true,
  packages: "external",
});
if (!out.success) {
  for (const log of out.logs) console.error(log);
  process.exit(1);
}

const tsc = Bun.spawnSync(["bunx", "tsc", "-p", "tsconfig.build.json"], { cwd: root, stdout: "inherit", stderr: "inherit" });
if (tsc.exitCode !== 0) process.exit(1);
for (const f of ["index.d.ts", "types.d.ts", "type-extensions.d.ts"]) copyFileSync(join(root, ".types/hardhat/src", f), join(root, "dist", f));
rmSync(join(root, ".types"), { recursive: true, force: true });
for (const o of out.outputs) console.log(`${o.path.slice(root.length + 1)}  ${(o.size / 1024).toFixed(1)} KB`);
