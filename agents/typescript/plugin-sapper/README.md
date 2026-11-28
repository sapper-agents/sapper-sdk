# @sapper-agents/plugin-sapper

Sapper for [ElizaOS](https://github.com/elizaOS/eliza) agents. Before your agent touches a contract it knows whether Sapper watches it, and it can buy a one-off scan of contracts its own wallet controls.

Sapper attacks contracts their owners opt in, on private forks of the chains it watches. Staked Checkers replay every finding before it counts.

**Availability.** This package works with Sapper's Elysium release, which opens the routes it calls on `api.sapperagents.com` and the payment lanes on Elysium. Sapper runs on Robinhood Chain today. The package is not on npm yet.

```sh
bun add @sapper-agents/plugin-sapper
```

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
| `SAPPER_PRIVATE_KEY` | unset | Key of the wallet that controls your contracts and pays for scans. Without it the scan action is not offered. |
| `SAPPER_API_URL` | `https://api.sapperagents.com` | |
| `SAPPER_CHAIN_ID` | the chain Sapper settles on | Chain checked by default |
| `SAPPER_MAX_PRICE` | `25` | Highest price paid for one scan, in US dollars, whatever the lane |
| `SAPPER_LANE` | the first lane the wallet can sign, other than `sapr` | `base`, `elysium`, `sapr` or `home` |
| `SAPPER_APPROVE_PERMIT2` | `false` | Let the agent send the one Permit2 approval a lane on Elysium needs the first time, for the exact amount. Off: the agent reports the transaction and charges nothing |
| `SAPPER_RPC_URL`, `SAPPER_RPC_CHAIN_ID` | Elysium's public RPC, `99901` | Where that approval is sent |

The plugin checks these when the agent starts, and a bad value stops it there with the setting's name. Put the key in the character's `secrets`. It stays in the agent's process; only signatures leave it. The plugin reads `SAPPER_PRIVATE_KEY` only, never another plugin's key, so paying is something you turn on.

The scan action's description tells the model to scan only contracts its wallet controls and to use the status check for everything else. Before signing, it refuses a contract Sapper already watches and any price above the limit.

## Reports

Action results carry found or not found and the severity, never finding details. The report is sealed to the wallet that paid; open it in code:

```ts
import { sapperClient, sapperSigner } from "@sapper-agents/plugin-sapper";

const report = await sapperClient(runtime).openReport(orderId, sapperSigner(runtime));
```

Requires `@elizaos/core` 2.x and Node 24. Sapper can miss bugs and does not replace an audit. See [the documentation](https://sapperagents.com/docs).
