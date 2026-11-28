import { defineConfig } from "hardhat/config";
import sapper from "@sapper-agents/hardhat-sapper";

export default defineConfig({
  plugins: [sapper],
  solidity: "0.8.28",
  sapper: {
    contracts: [{ name: "RewardsVault", args: ["5 ether"] }],
    setup: [
      { to: "$RewardsVault", fn: "initialize(address)", args: ["$deployer"] },
      { to: "$RewardsVault", fn: "fund()", value: "10 ether" },
    ],
    rules: [
      {
        id: "owner-fixed",
        description: "The vault stays owned by the account that deployed it",
        lhs: { call: { target: "$RewardsVault", fn: "owner() view returns (address)" } },
        op: "==",
        rhs: { const: "$deployer" },
        severity: "Critical",
      },
      {
        id: "reserves-cover-unpaid",
        description: "The vault holds every reward funded and not yet paid",
        lhs: { call: { target: "$RewardsVault", fn: "reserves() view returns (uint256)" } },
        op: ">=",
        rhs: { call: { target: "$RewardsVault", fn: "unpaid() view returns (uint256)" } },
        severity: "High",
      },
    ],
  },
});
