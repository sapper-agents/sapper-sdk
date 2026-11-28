import { defineConfig } from "hardhat/config";
import sapper from "../../../src/index.js";

export default defineConfig({
  plugins: [sapper],
  solidity: "0.8.28",
  sapper: {
    contracts: [{ name: "Vault", args: ["5 ether"] }],
    setup: [
      { to: "$Vault", fn: "initialize(address)", args: ["$deployer"] },
      { to: "$Vault", fn: "fund()", value: "1.5 ether" },
    ],
    rules: [
      {
        id: "owner-fixed",
        description: "The vault stays owned by the account that deployed it",
        lhs: { call: { target: "$Vault", fn: "owner() view returns (address)" } },
        op: "==",
        rhs: { const: "$deployer" },
        severity: "Critical",
      },
      {
        id: "floor",
        description: "The vault keeps at least one ether",
        lhs: { call: { target: "$Vault", fn: "reserves() view returns (uint256)" } },
        op: ">=",
        rhs: { const: "1 ether" },
      },
    ],
  },
});
