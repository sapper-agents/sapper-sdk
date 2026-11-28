# Sapper for MetaMask

Before you confirm a transaction on {{network}}, this Snap shows whether the contract is watched by
[Sapper](https://sapperagents.com) and what its owner's bounty pot holds.

The Snap is not on npm yet. Once it is, a dapp installs it with:

```js
await window.ethereum.request({
  method: 'wallet_requestSnaps',
  params: { 'npm:@sapper-agents/snap': {} },
});
```

Until then, run it in [MetaMask Flask](https://docs.metamask.io/snaps/get-started/install-flask/). The build reads
Sapper's deployment record from the `contracts` submodule, so run `git submodule update --init` at the repository root
first, then `npm ci && npm run build && npm run serve` here. A dapp requests `local:http://localhost:8080` the same way.

## What the panel shows

- **Watched or not.** Whether the owner opted the contract in, since when, and which account did. A contract whose
  owner later opted out says so.
- **The bounty pot.** {{asset}} available for new findings, {{asset}} held for open ones, and the bounty for each severity.
  An empty pot is flagged: Sapper holds new scans until the owner adds funds. So is a pot whose settlement contract
  has paused new findings.
- **The record.** Confirmed findings and bounties paid. For an upgradeable contract, when its code last changed,
  highlighted if that was in the past seven days.

Watched means an owner opted the contract in and funds a pot that pays for confirmed bugs. It is not a safety
rating or an audit.

On any other network the panel shows one line and reads nothing.

## Permissions

| Permission | Used for |
| --- | --- |
| `endowment:transaction-insight` | Reading the address of the transaction you are about to confirm. |
| `endowment:ethereum-provider` | Read-only calls to {{network}} through your own MetaMask network connection. |

The Snap has no network access and never asks for accounts or signatures. MetaMask gives each Snap its own network
selection, so reading {{network}} does not switch yours.

## Where the figures come from

All reads go to Sapper's contracts on {{network}} (chain {{chainId}}), whose addresses are compiled in from
Sapper's deployment record:

| Line | Read |
| --- | --- |
| Watched since, opted in by | `SapperScope.entry(target, {{chainId}})` |
| Available, held | `SapperBountyPot.unlockedBalance(client)`, `lockedBalance(client)` |
| Bounty per finding | `SapperBountyPot.table(client)` |
| Confirmed findings, bounties paid | `FindingClaimed` logs for the target on every settlement contract the pot has used (`SapperBountyPot.gate()` and its `GateSet` logs), then `status(findingId)` on each |
| New findings paused | `claimsPaused()` on the pot's current settlement contract |
| Implementation | EIP-1967 slots, then the newest `Upgraded` or `BeaconUpgraded` log |

Log queries are split to fit the RPC's limits. If the RPC refuses them, the panel still shows the pot and marks the
finding record as unavailable. It never shows a partial count.

## See what the Snap shows for a contract

`npm run inspect -- <address> [rpc-url]` prints the panel this build shows for a contract on {{network}}, read live
through the chain's public RPC, or through the RPC you give. It needs [Bun](https://bun.sh).

## Generated files

`src/deployment.ts`, and the chain's name in `snap.manifest.json`, `package.json` and this README, come from Sapper's
deployment record in `contracts/deployments`, and `npm run build` writes them first. To check them without writing,
run `node scripts/sync-deployment.mjs --check`: it prints one line saying they are up to date, or exits with 1 and
names the stale ones. `--help` lists the other options. Edit `scripts/readme.template.md`, not this README.

## Tests

`npm test` builds the Snap, runs the unit tests and runs the Snap against a local chain with Sapper's contracts deployed
by their own scripts. It needs [Foundry](https://getfoundry.sh) v1.8.1, and the `contracts` submodule with its
dependencies installed. From a clone:

```sh
git submodule update --init                  # at the repository root
(cd ../contracts && forge soldeer install)   # from metamask-snap
npm ci && npm test
```

<!-- Generated from scripts/readme.template.md by scripts/sync-deployment.mjs. Edit the template. -->
