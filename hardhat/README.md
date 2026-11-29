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

This walks through a check of one contract in a new Hardhat 3 project. Save this one as `contracts/RewardsVault.sol`. It holds staking rewards for its owner to pay out, and it has a bug for Sapper to find:

```solidity
// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// Holds the ETH a staking program pays out as rewards. The owner pays rewards, capped per payment.
contract RewardsVault {
    error NotOwner();
    error AboveMaxPayout();

    event Funded(address indexed from, uint256 amount);
    event Paid(address indexed to, uint256 amount);

    uint256 public immutable MAX_PAYOUT;
    address public owner;
    uint256 public totalFunded;
    uint256 public totalPaid;

    constructor(uint256 maxPayout) {
        MAX_PAYOUT = maxPayout;
    }

    // The bug for Sapper to find: nothing stops a second call, so anyone can make themselves the owner.
    function initialize(address owner_) external {
        owner = owner_;
    }

    function fund() external payable {
        totalFunded += msg.value;
        emit Funded(msg.sender, msg.value);
    }

    function pay(address to, uint256 amount) external {
        if (msg.sender != owner) revert NotOwner();
        if (amount > MAX_PAYOUT) revert AboveMaxPayout();
        totalPaid += amount;
        emit Paid(to, amount);
        payable(to).transfer(amount);
    }

    function reserves() external view returns (uint256) {
        return address(this).balance;
    }

    function unpaid() external view returns (uint256) {
        return totalFunded - totalPaid;
    }
}
```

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

## Exit codes

The exit code can gate a CI job. It is 1 only for a finding that should stop the change, or for a run your own settings stopped:

| Exit | When |
|---|---|
| 1 | A confirmed finding at the `failOn` severity or higher, High unless you set it. |
| 1 | Sapper refused the run because of your input or limits: a price above `--max-price`, an option or config value it cannot use, a chain Sapper does not cover, a CI token or payer key it does not accept, or a Permit2 approval still to send. |
| 1 | Sapper could not be reached, or failed, before the run started. |
| 0 | No confirmed finding at `failOn` or higher, or an advisory. |
| 0 | The run started and stopped before a result: it ran out of time, or contact was lost. It keeps running, and its result appears in the Sapper console. |
| 0 | Nothing ran, because the API does not offer preflight checks. The task says so and links the status page. |

## Describing the deployment

The `sapper` section takes the same fields as the `sapper.json` of the Sapper GitHub Action. A `sapper.json` in the project root works too, and `--file` points at another one; it may also set `failOn`. A key the plugin does not read prints a warning naming it, in a JavaScript config too, and `contract` in place of `contracts` is an error.

| Field | Meaning |
|---|---|
| `contracts` | Contracts to deploy, in order. `name` is the contract name; add `path` (for example `contracts/Vault.sol`) when two files define the same name. `args` are constructor arguments; `value` is ETH sent to the constructor. |
| `setup` | Calls the deployer makes after every contract exists, such as `initialize` or funding. Leave out `fn` to send plain ETH. |
| `rules` | Your rules, inline or as the path of a JSON file. Same format as registering a contract in the console. |
| `watchTokens` | Tokens whose balance Sapper also watches on the attacking account. |
| `primary` | The contract the report is about. Defaults to the first one. |
| `chainId` | The chain to deploy onto. Defaults to Sapper's home chain; another chain must be one Sapper covers, and any other is refused before anything is built or paid. |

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
| `lane` | `--lane` | first one offered, other than `sapr` | The lane a payer key pays on: `elysium` or `sapr` today, `base` or `home` when Sapper offers them. |
| `approvePermit2` | `--approve-permit-2` | `false` | Send the Permit2 approval a run on Elysium needs, then pay. `--approve-permit2` works too, as `--help` says. |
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

Each run pays Sapper's one-off price over [x402](https://www.x402.org), signed by that wallet on the first lane Sapper offers that it can pay, or on the one `--lane` names. Sapper offers two lanes today, both on Elysium: USDC, and $SAPR at a discount. $SAPR pays only when `--lane sapr` names it; its `--max-price` is checked against the dollar value of Sapper's quote, and the payment is for exactly the amount that quote names. The plugin also pays on Base, or on the home chain's own lane, when Sapper's offer includes them:

| Lane | Pays with | Signed as |
|---|---|---|
| `elysium` | USDC on Elysium | a Permit2 transfer, after an approval of Permit2 for the run's USDC |
| `sapr` | $SAPR on Elysium, at the quoted discount | a Permit2 transfer, after an approval of Permit2 for the run's $SAPR |
| `base` | USDC on Base, when Sapper offers it | a transfer authorization |
| `home` | the home chain's own lane, when Sapper offers it and its dollar token takes transfer authorizations | a transfer authorization |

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

On GitHub Actions the run is labelled with the repository, the pull request and a link to the workflow run. Elsewhere it carries the repository, the branch and, when your files match it, the commit, and the task's messages call it a preflight check.

## What runs where

The plugin only builds. Your contracts execute on Sapper's private fork, never on your machine and never on a live network. The source and bytecode you send are held encrypted while the scan runs and deleted when it ends; a confirmed finding keeps its sealed reproduction.

A pass means the Breaker broke none of your rules on this fork within its step and compute limits. It does not replace an audit.
