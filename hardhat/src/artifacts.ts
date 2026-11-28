import { readFile } from "node:fs/promises";
import type { ArtifactManager } from "hardhat/types/artifacts";
import { ConfigError, type Compiled, type Contract } from "./action/config.js";

// Hardhat 3 names project files "project/<path>" in the compiler input and npm packages "npm/<pkg>@<version>/<path>".
const PROJECT = "project/";

export async function compiled(artifacts: ArtifactManager, c: Contract): Promise<Compiled> {
  const names = [...(await artifacts.getAllFullyQualifiedNames())].sort();
  const fqn = c.path ? `${c.path.replace(/^\.\//, "")}:${c.name}` : undefined;
  const matches = fqn ? names.filter((n) => n === fqn) : names.filter((n) => n.endsWith(`:${c.name}`));
  if (matches.length === 0) throw new ConfigError(`No artifact for ${c.name}${c.path ? ` in ${c.path}` : ""}. Check the name, or that the file is in your sources folder.`);
  if (matches.length > 1) throw new ConfigError(`${c.name} is defined in more than one file (${matches.map((m) => m.split(":")[0]).join(", ")}). Add "path" to its entry.`);

  const artifact = await artifacts.readArtifact(matches[0]!);
  if (!artifact.bytecode || artifact.bytecode === "0x") throw new ConfigError(`${c.name} has no creation code. Abstract contracts and interfaces cannot be deployed.`);
  const libraries = Object.values(artifact.linkReferences ?? {}).flatMap((l) => Object.keys(l));
  if (libraries.length) throw new ConfigError(`${c.name} needs linked libraries (${libraries.join(", ")}), and a preflight deploys contracts without linking.`);

  return { bytecode: artifact.bytecode, abi: [...artifact.abi], sources: await sources(artifacts, matches[0]!, artifact.inputSourceName) };
}

// The project's own files from the compilation that built the contract, its own file first. Dependencies
// stay out: the Breaker reads your code, not a library it already knows.
async function sources(artifacts: ArtifactManager, fqn: string, own: string | undefined) {
  const id = await artifacts.getBuildInfoId(fqn);
  const path = id && (await artifacts.getBuildInfoPath(id));
  if (!path) return {};
  const info = JSON.parse(await readFile(path, "utf8")) as { input?: { sources?: Record<string, { content?: string }> } };
  const input = info.input?.sources ?? {};
  const names = Object.keys(input).filter((n) => n.startsWith(PROJECT));
  if (own && names.includes(own)) names.sort((a, b) => Number(b === own) - Number(a === own));
  const out: Record<string, string> = {};
  for (const name of names) {
    const text = input[name]?.content;
    if (typeof text === "string") out[name.slice(PROJECT.length)] = text;
  }
  return out;
}
