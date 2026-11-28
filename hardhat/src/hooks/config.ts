import type { ConfigHooks } from "hardhat/types/hooks";
import { resolveSapperConfig, validateSapperConfig } from "../config.js";

export default async (): Promise<Partial<ConfigHooks>> => ({
  validateUserConfig: (userConfig) => validateSapperConfig(userConfig),
  async resolveUserConfig(userConfig, resolveVariable, next) {
    return resolveSapperConfig(userConfig, await next(userConfig, resolveVariable), resolveVariable);
  },
});
