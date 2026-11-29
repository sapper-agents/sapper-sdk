# Sapper for Hardhat

`npx hardhat sapper` attacks the contracts in your Hardhat project before you deploy them.

The plugin builds your project and sends the compiled contracts to Sapper. Sapper deploys them from a fresh account on a private fork of its home chain (or another chain it watches, with `chainId`), and its Breaker tries to break the rules you declare or move value to an outside account. A staked Checker replays anything it finds from scratch on a fresh fork before you hear about it.

Your terminal shows the outcome and how many confirmed findings there are at each severity, with a link to the run. The details never print: the report is sealed to your disclosure key and opens in the [Sapper console](https://sapperagents.com/dashboard).

## Install

In a Hardhat 3.8 or later project, on Node 22.10 or later:

```sh
npm install --save-dev @sapper-agents/hardhat-sapper
```

### From a clone

To build the plugin yourself, pack it from this repository. Packing needs [Bun](https://bun.sh):

```sh
git clone https://github.com/sapper-agents/sapper-sdk.git
cd sapper-sdk/hardhat && npm ci
npm pack    # builds dist/ and writes sapper-agents-hardhat-sapper-*.tgz
```

Then install the tarball in your Hardhat project:

```sh
npm install --save-dev /path/to/sapper-sdk/hardhat/sapper-agents-hardhat-sapper-*.tgz
```

Install the tarball, not the folder: `npm install /path/to/sapper-sdk/hardhat` links the folder, and Hardhat then stops with `ERR_MODULE_NOT_FOUND` until its `dist/` is built.

## Quick start

With the plugin installed, add it and describe what to deploy in `hardhat.config.ts`:

```ts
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
    rules: "sapper.rules.json",
  },
});
```

Put your rules beside it in `sapper.rules.json`, a JSON array:

```json
[
  {
    "id": "owner-fixed",
    "description": "The vault stays owned by the account that deployed it",
    "lhs": { "call": { "target": "$RewardsVault", "fn": "owner() view returns (address)" } },
    "op": "==",
    "rhs": { "const": "$deployer" },
    "severity": "Critical"
  },
  {
    "id": "reserves-cover-unpaid",
    "description": "The vault holds every reward funded and not yet paid",
    "lhs": { "call": { "target": "$RewardsVault", "fn": "reserves() view returns (uint256)" } },
    "op": ">=",
    "rhs": { "call": { "target": "$RewardsVault", "fn": "unpaid() view returns (uint256)" } },
    "severity": "High"
  }
]
```

Create a CI token in the console under **Pull requests**, then run:

```sh
SAPPER_CI_TOKEN=sapper_ci_... npx hardhat sapper
```

A CI token runs on the monthly compute budget that comes with a contract Sapper watches for you. Without one, [pay per run](#paying-per-run).

## What you see

```
$ npx hardhat sapper

Compiled 1 Solidity file with solc 0.8.28 (evm target: cancun)

Sapper preflight
  Contracts  RewardsVault
  Rules      2

Started run 6b848222, on your monthly compute budget.
Queued on a private fork of Elysium at block 11,957,014.
Attacking RewardsVault against your 2 rules.

1 confirmed finding
  Critical  1
  High      0
  Medium    0
  Low       0

A staked Checker replayed each finding from scratch on a fresh fork.
The report is sealed to your disclosure key. Open it in the Sapper console:
  https://sapperagents.com/dashboard#ci/6b848222-...

This check fails on High or higher.
```

The command exits with 1 when a confirmed finding reaches the `failOn` severity (High by default) or when Sapper refuses the request, so it can gate a CI job. A pass exits with 0, and so does a check that stops before a result, or one sent to an API that does not offer preflight checks.

## Describing the deployment

The `sapper` section takes the same fields as the `sapper.json` of the Sapper GitHub Action. A `sapper.json` in the project root works too, and `--file` points at another one.

| Field | Meaning |
|---|---|
| `contracts` | Contracts to deploy, in order. `name` is the contract name; add `path` (for example `contracts/Vault.sol`) when two files define the same name. `args` are constructor arguments; `value` is ETH sent to the constructor. |
| `setup` | Calls the deployer makes after every contract exists, such as `initialize` or funding. Leave out `fn` to send plain ETH. |
| `rules` | Your rules, inline or as the path of a JSON file. Same format as registering a contract in the console. |
| `watchTokens` | Tokens whose balance Sapper also watches on the attacking account. |
| `primary` | The contract the report is about. Defaults to the first one. |
| `chainId` | The chain to deploy onto. Defaults to Sapper's home chain; another chain must be one Sapper watches. |

`$RewardsVault` stands for that contract's address on the fork, and `$deployer` for the fresh account that deployed it. Amounts may be written as `10 ether` or `5 gwei` anywhere a number goes.

A rule compares two values, each a view call or a constant. `rules` is an array of them, inline or in its file:

```json
[
  {
    "id": "owner-fixed",
    "description": "The vault stays owned by the account that deployed it",
    "lhs": { "call": { "target": "$RewardsVault", "fn": "owner() view returns (address)" } },
    "op": "==",
    "rhs": { "const": "$deployer" },
    "severity": "Critical"
  }
]
```

`op` is one of `==`, `!=`, `>=`, `<=`, `>`, `<`. Each rule reads a contract the check deploys, or `$deployer`, as its target or an argument, so a check tests your code and nothing already live. With no rules, only value moved to the attacking account counts.

Contracts are built with the `production` build profile, the one Hardhat Ignition deploys with, so the code checked is the code you ship. Pass `--build-profile` to use another.

## Options

| In `sapper` | On the command line | Default | |
|---|---|---|---|
| `failOn` | `--fail-on` | `high` | Exit with 1 on a confirmed finding at this severity or higher: `critical`, `high`, `medium`, `low` or `never`. |
| `maxPrice` | `--max-price` | `25` | Most a run may cost when paying per run, in US dollars above 0 and at most 1,000, whichever lane pays. |
| `payWith` | `--pay-with` | `budget` with a token, `x402` with a key | `scan-time` pays from the scan time of the workspace (token) or the wallet (key). |
| `lane` | `--lane` | first one offered, other than `sapr` | The lane a payer key pays on: `base`, `elysium`, `sapr` or `home`. |
| `approvePermit2` | `--approve-permit-2` | `false` | Send the Permit2 approval a run on Elysium needs, then pay. `--approve-permit2` works too. |
| `rpcUrl` | | `SAPPER_RPC_URL`, else the chain's public RPC | Endpoint for that approval. |
| `chainId` | `--chain-id` | Sapper's home chain | The chain to deploy onto. |
| `token` | | `SAPPER_CI_TOKEN` | CI token from the console. Set this or `payerKey`, not both. |
| `payerKey` | | `SAPPER_PAYER_KEY` | Key of a wallet that pays per run, 64 hex characters with or without `0x`. |
| `disclosureKey` | | | Public key to seal a paid run's report to. Defaults to the key the paying wallet opens in the console. |
| `timeoutMinutes` | | `30` | How long to wait for the result. |
| `apiUrl` | `--api-url` | `https://api.sapperagents.com` | Sapper API, an https URL; plain http only on `localhost` or `127.0.0.1`. |
| | `--file` | | A `sapper.json` to use instead of the `sapper` section. |
| | `--no-compile` | | Use the artifacts already built. |

`token` and `payerKey` accept a configuration variable, so either can live in [hardhat-keystore](https://hardhat.org/docs/plugins/hardhat-keystore):

```ts
import { configVariable, defineConfig } from "hardhat/config";

sapper: { payerKey: configVariable("SAPPER_PAYER_KEY"), /* ... */ },
```

## Paying per run

```sh
SAPPER_PAYER_KEY=0x... npx hardhat sapper --max-price 25
```

Each run pays Sapper's one-off price over [x402](https://www.x402.org), signed by that wallet on the first lane Sapper offers that it can pay, or on the one `--lane` names. $SAPR pays only when `--lane sapr` names it; its `--max-price` is checked against the dollar value of Sapper's quote, and the payment is for exactly the amount that quote names:

| Lane | Pays with | Signed as |
|---|---|---|
| `elysium` | USDC on Elysium | a Permit2 transfer, after an approval of Permit2 for the run's USDC |
| `sapr` | $SAPR on Elysium, at the quoted discount | a Permit2 transfer, after an approval of Permit2 for the run's $SAPR |
| `base` | USDC on Base | a transfer authorization |
| `home` | the home chain's own lane, where its dollar token takes transfer authorizations | a transfer authorization |

The payment settles only after your contracts deploy on the fork, and a signed payment is valid for 15 minutes at most.

A Permit2 lane needs an approval of Permit2 for exactly the run's amount of the token, and the payment uses it up. Without one, the task stops before anything is charged and prints the approval to send from the paying wallet; `--approve-permit-2` sends it for you, on the lane's chain, and no message repeats the RPC URL. The plugin never prints or sends any other approval.

The report is sealed to the paying wallet's disclosure key; sign in to the console with that wallet to open it. The key is never printed. Fund the wallet with what you expect to spend and nothing more.

## Paying with scan time

Holding $SAPR accrues scan time, and a check can spend it. With a CI token, `--pay-with scan-time` spends the workspace's scan time. With a payer key, the wallet signs a one-time message for the run and its own scan time pays; no transfer is made.

```sh
SAPPER_PAYER_KEY=0x... npx hardhat sapper --pay-with scan-time
```

## In CI

```yaml
- run: npx hardhat sapper
  env:
    SAPPER_CI_TOKEN: ${{ secrets.SAPPER_CI_TOKEN }}
```

On GitHub Actions the run is labelled with the repository, the pull request and a link to the workflow run. Elsewhere it carries the repository, the branch and, when your files match it, the commit.

## What runs where

The plugin only builds. Your contracts execute on Sapper's private fork, never on your machine and never on a live network. The source and bytecode you send are held encrypted while the scan runs and deleted when it ends; a confirmed finding keeps its sealed reproduction.

A pass means the Breaker broke none of your rules on this fork within its step and compute limits. It does not replace an audit.
