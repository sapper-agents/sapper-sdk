# @sapper-agents/plugin-sapper

Sapper for [ElizaOS](https://github.com/elizaOS/eliza) agents. Before your agent touches a contract it knows whether Sapper watches it, and it can buy a one-off scan of contracts its own wallet controls.

Sapper attacks contracts their owners opt in, on private forks of the chains it watches. Staked Checkers replay every finding before it counts.

**Availability.** This package works with Sapper's Elysium release, which opens the routes it calls on `api.sapperagents.com` and the payment lanes on Elysium. Sapper runs on Robinhood Chain today, and an action that needs a route not open yet answers that it opens with the Elysium release.

## Install from a clone

The plugin and the client it builds on are not on npm yet. Pack both from this repository with Node 24:

```sh
git clone https://github.com/sapper-agents/sapper-sdk.git
cd sapper-sdk/agents/typescript && npm ci
(cd client && npm pack) && (cd plugin-sapper && npm pack)
```

Then install the two tarballs together in your agent's project:

```sh
npm install /path/to/sapper-sdk/agents/typescript/client/sapper-agents-client-0.1.0.tgz /path/to/sapper-sdk/agents/typescript/plugin-sapper/sapper-agents-plugin-sapper-0.1.0.tgz
```

Add it to the character:

```json
{
  "name": "Treasurer",
  "plugins": ["@sapper-agents/plugin-sapper"]
}
```

## What it adds

**Provider `SAPPER_WATCH_STATUS`.** For every contract address in a message (up to three), the agent's context gets Sapper's public status: watched or not, bounty pot, confirmed and settled findings, last scan.

| Action | What it does | Cost |
| --- | --- | --- |
| `SAPPER_CHECK_CONTRACT` | Public watch status of any contract | Free |
| `SAPPER_SCAN_CONTRACT` | Buys a one-off scan of a contract the agent's wallet controls, paid over x402 or with scan time | The price Sapper quotes, $25 at most unless you raise `SAPPER_MAX_PRICE` |
| `SAPPER_SCAN_RESULT` | Progress of a scan; once done, whether a finding was confirmed and its severity | Free |

## Settings

| Setting | Default | |
| --- | --- | --- |
| `SAPPER_PRIVATE_KEY` | unset | Key of the wallet that controls your contracts and pays for scans, 64 hex characters with or without `0x`. Without it the scan action is not offered. |
| `SAPPER_API_URL` | `https://api.sapperagents.com` | An https URL; plain http only on `localhost` or `127.0.0.1` |
| `SAPPER_CHAIN_ID` | the chain Sapper settles on | Chain checked by default |
| `SAPPER_MAX_PRICE` | `25` | Highest price paid for one scan, whatever the lane, in US dollars from 0.01 to 1,000 |
| `SAPPER_LANE` | the first lane the wallet can sign, other than `sapr` | `base`, `elysium`, `sapr` or `home` |
| `SAPPER_APPROVE_PERMIT2` | `false` | `true` or `false`. With `true` the agent sends the one Permit2 approval a lane on Elysium needs the first time, for the exact amount. With `false` the agent reports the transaction and charges nothing |
| `SAPPER_RPC_URL`, `SAPPER_RPC_CHAIN_ID` | Elysium's public RPC, `99901` | Where that approval is sent: an http or https URL, and the chain it serves |

The plugin checks these when the agent starts, and a bad value stops it there with the setting's name; no message repeats the key or an RPC URL. Put the key in the character's `secrets`. It stays in the agent's process; only signatures leave it. The plugin reads `SAPPER_PRIVATE_KEY` only, never another plugin's key, so paying is something you turn on.

The scan action's description tells the model to scan only contracts its wallet controls and to use the status check for everything else. Before signing, it refuses a contract Sapper already watches and any price above the limit. An action never throws: any failure comes back as text that starts with "Sapper:".

## Reports

Action results carry found or not found and the severity, never finding details. The report is sealed to the wallet that paid; open it in code:

```ts
import { sapperClient, sapperSigner } from "@sapper-agents/plugin-sapper";

const report = await sapperClient(runtime).openReport(orderId, sapperSigner(runtime));
```

Requires `@elizaos/core` 2.x and Node 24. Sapper can miss bugs and does not replace an audit. See [the documentation](https://sapperagents.com/docs).
