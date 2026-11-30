# Sapper for MetaMask

Before you confirm a transaction on {{network}}, this Snap shows whether the contract is watched by
[Sapper](https://sapperagents.com) and what its owner's bounty pot holds. Before you sign a Hyperliquid request, it
says in plain words what the signature lets someone do.

It runs in the MetaMask browser extension, version 13.54 or later. A dapp installs it from npm: find MetaMask among
the wallets the page announces ([EIP-6963](https://eips.ethereum.org/EIPS/eip-6963)), then request the Snap. The code
runs in the page, and uses `await`, so load it as a module (`<script type="module">`) or put it inside an async
function.

```js
const metamask = await new Promise((resolve) => {
  const announced = (event) => {
    if (!['io.metamask', 'io.metamask.flask'].includes(event.detail.info.rdns)) return;
    window.removeEventListener('eip6963:announceProvider', announced);
    resolve(event.detail.provider);
  };
  window.addEventListener('eip6963:announceProvider', announced);
  window.dispatchEvent(new Event('eip6963:requestProvider'));
  // No announcement: fall back to window.ethereum, if it is MetaMask.
  setTimeout(() => {
    window.removeEventListener('eip6963:announceProvider', announced);
    resolve(window.ethereum?.isMetaMask ? window.ethereum : null);
  }, 400);
});
if (!metamask) throw new Error('Install MetaMask to add the Sapper Snap.');

await metamask.request({
  method: 'wallet_requestSnaps',
  params: { 'npm:@sapper-agents/snap': { version: '>=0.1.1' } },
});
```

The Snap reads {{network}} through the user's MetaMask, so MetaMask needs {{network}} among its networks. The page can
add it; MetaMask asks the user to approve:

```js
await metamask.request({
  method: 'wallet_addEthereumChain',
  params: [{
    chainId: '{{chainIdHex}}',
    chainName: '{{network}}',
    nativeCurrency: { name: '{{native}}', symbol: '{{native}}', decimals: 18 },
    rpcUrls: ['{{rpc}}'],
    blockExplorerUrls: ['{{explorer}}'],
  }],
});
```

Users can also add it themselves in MetaMask as a custom network: chain ID {{chainId}},
RPC URL `{{rpc}}`, currency symbol {{native}}. Without it, the panel says it could not read {{network}}.

## What the panel shows

- **Watched or not.** Whether the owner opted the contract in, since when, and which account did. A contract whose
  owner later opted out says so.
- **The bounty pot.** The {{asset}} in the owner's pot, as one figure, and the bounty for each severity. An empty pot
  is flagged: Sapper holds new scans until the owner adds funds. So is a pot whose settlement contract has paused new
  findings.
- **The record.** Bounties paid. For an upgradeable contract, when its code last changed, highlighted if that was in
  the past seven days.

Watched means an owner opted the contract in and funds a pot that pays for confirmed bugs. It is not a safety
rating or an audit.

The Snap reads Sapper's contracts on {{network}}. On any other network the panel says so in one line and reads
nothing, except for the Hyperliquid requests below.

## Permissions

| Permission | Used for |
| --- | --- |
| `endowment:transaction-insight` | Reading the transaction you are about to confirm. |
| `endowment:signature-insight` | Reading the typed data of a signature request you are about to sign. |
| `endowment:ethereum-provider` | Read-only calls through your own MetaMask network connection: to {{network}} for the pot, and to HyperEVM for a token's name. |

The Snap has no network access and never asks for accounts or signatures. MetaMask gives each Snap its own network
selection, so the Snap's reads do not switch yours.

## Where the figures come from

All reads go to Sapper's contracts on {{network}} (chain {{chainId}}), whose addresses are compiled in from
Sapper's deployment record:

| Line | Read |
| --- | --- |
| Watched since, opted in by | `SapperScope.entry(target, {{chainId}})` |
| Bounty pot | `SapperBountyPot.unlockedBalance(client)` plus `lockedBalance(client)`, shown as one total |
| Bounty per finding | `SapperBountyPot.table(client)` |
| Bounties paid | `FindingClaimed` logs for the target on every settlement contract the pot has used (`SapperBountyPot.gate()` and its `GateSet` logs), then `status(findingId)` on each, counting settled findings |
| New findings paused | `claimsPaused()` on the pot's current settlement contract |
| Implementation | EIP-1967 slots, then the newest `Upgraded` or `BeaconUpgraded` log |

Log queries are split to fit the RPC's limits. If the RPC refuses them, the panel still shows the pot and marks the
bounties paid as unavailable. It never shows a partial count.

## Hyperliquid

Everything here is decoded on your device from the request itself. Statements about what an action allows are
Hyperliquid's own, from its docs, and the panel says so.

**Signature requests.** For typed data under Hyperliquid's signing domains, the panel names the action and its
fields:

| Request | What the panel shows |
| --- | --- |
| Approve an API wallet | The wallet's address, its name, the expiry the name carries, and what Hyperliquid's docs say an API wallet can and cannot sign |
| Approve a builder fee | The builder and the maximum rate |
| Send USDC, send a spot token, send asset, withdraw | Destination, amount, token, and the balances it moves between |
| Spot and perps transfer, staking deposit and withdrawal, delegation | Amount, direction, validator |
| Account mode, multi-sig conversion, multi-sig approval | The mode, the signers and threshold, the multi-sig account |
| Staking account link and lock | The other account, with the docs' statement that a link is permanent |
| Exchange actions (orders, cancels and others) | That the contents are a hash the Snap cannot read |

A request that uses Hyperliquid's type names under any other domain is not treated as Hyperliquid's. A request with
a missing or malformed field shows one line and nothing more.

**CoreWriter transactions.** For a transaction on HyperEVM to Hyperliquid's CoreWriter contract
(`0x3333333333333333333333333333333333333333`), the panel decodes the HyperCore action from its data per
Hyperliquid's published encoding, such as a spot send to an address. Token names and decimals are read from
HyperCore's token info precompile through your wallet. The panel never says what HyperCore will do with the action.

## Run a build of your own

Use [MetaMask Flask](https://docs.metamask.io/snaps/get-started/install-flask/). The build reads Sapper's deployment
record from the `contracts` submodule of [sapper-sdk](https://github.com/sapper-agents/sapper-sdk), so clone it with
its submodules, then build and serve the Snap from its
[`metamask-snap`](https://github.com/sapper-agents/sapper-sdk/tree/main/metamask-snap) folder:

```sh
git clone --recurse-submodules https://github.com/sapper-agents/sapper-sdk.git
cd sapper-sdk/metamask-snap
npm ci && npm run build && npm run serve
```

A dapp requests it as `local:http://localhost:8080`, with the same `wallet_requestSnaps` call.

## See what the Snap shows for a contract

From a clone of [sapper-sdk](https://github.com/sapper-agents/sapper-sdk), after `npm ci` in `metamask-snap`,
`npm run inspect -- <address> [rpc-url]` prints the panel this build shows for a contract on {{network}}, read live
through the chain's public RPC, or through the RPC you give. It needs [Bun](https://bun.sh), and not the submodule.
An RPC that serves another chain is refused with the chain it serves.
