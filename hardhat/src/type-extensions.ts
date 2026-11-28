import type { SapperConfig, SapperUserConfig } from "./types.js";

import "hardhat/types/config";
declare module "hardhat/types/config" {
  interface HardhatUserConfig {
    sapper?: SapperUserConfig;
  }

  interface HardhatConfig {
    sapper: SapperConfig;
  }
}
