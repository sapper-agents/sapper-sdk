import { task } from "hardhat/config";
import { definePlugin } from "hardhat/plugins";
import { ArgumentType } from "hardhat/types/arguments";
import type { HardhatPlugin } from "hardhat/types/plugins";

import "./type-extensions.js";

export type * from "./types.js";

const plugin: HardhatPlugin = definePlugin({
  id: "hardhat-sapper",
  npmPackage: "@sapper-agents/hardhat-sapper",
  hookHandlers: {
    config: () => import("./hooks/config.js"),
  },
  tasks: [
    task("sapper", "Deploy your contracts on a private fork and have Sapper attack them")
      .addOption({
        name: "file",
        description: "A sapper.json to use instead of the sapper section of the config",
        type: ArgumentType.FILE_WITHOUT_DEFAULT,
        defaultValue: undefined,
      })
      .addOption({
        name: "failOn",
        description: "Fail on a confirmed finding of this severity or higher: critical, high, medium, low or never (default: high)",
        type: ArgumentType.STRING_WITHOUT_DEFAULT,
        defaultValue: undefined,
      })
      .addOption({
        name: "maxPrice",
        description: "Most to pay for one run, in US dollars, when paying per run (default: 25)",
        type: ArgumentType.STRING_WITHOUT_DEFAULT,
        defaultValue: undefined,
      })
      .addOption({
        name: "payWith",
        description: "budget or scan-time with a CI token; x402 or scan-time with a payer key",
        type: ArgumentType.STRING_WITHOUT_DEFAULT,
        defaultValue: undefined,
      })
      .addOption({
        name: "lane",
        description: "The lane a payer key pays on: elysium or sapr, which Sapper offers today, or base or home when it offers them (default: the first one offered, other than sapr)",
        type: ArgumentType.STRING_WITHOUT_DEFAULT,
        defaultValue: undefined,
      })
      .addOption({
        name: "chainId",
        description: "The chain to deploy onto (default: Sapper's home chain)",
        type: ArgumentType.STRING_WITHOUT_DEFAULT,
        defaultValue: undefined,
      })
      .addFlag({
        name: "approvePermit2",
        description: "Send the one Permit2 approval a lane on Elysium needs, then pay. Also accepted as --approve-permit2",
      })
      .addOption({
        name: "apiUrl",
        description: "Sapper API (default: https://api.sapperagents.com)",
        type: ArgumentType.STRING_WITHOUT_DEFAULT,
        defaultValue: undefined,
      })
      .addFlag({
        name: "noCompile",
        description: "Use the existing artifacts instead of building first",
      })
      .setAction(() => import("./tasks/sapper.js"))
      .build(),
  ],
});

export default plugin;
