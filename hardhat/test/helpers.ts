import path from "node:path";
import { createHardhatRuntimeEnvironment, importUserConfig, resolveHardhatConfigPath } from "hardhat/hre";

export const FIXTURE = path.resolve(import.meta.dirname, "fixture-projects/vaults");

export async function fixtureHre() {
  const config = await resolveHardhatConfigPath(path.join(FIXTURE, "hardhat.config.ts"));
  return createHardhatRuntimeEnvironment(await importUserConfig(config), { config }, FIXTURE);
}
