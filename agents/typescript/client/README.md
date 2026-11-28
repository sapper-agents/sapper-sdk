# @sapper-agents/client

Check a smart contract with Sapper before your agent touches it, and buy a one-off scan of contracts your agent controls.

Sapper attacks contracts their owners opt in, on private forks of the chains it watches. Staked Checkers replay every finding before it counts, and bounties settle on the chain Sapper settles on. This package is the TypeScript client, with ready-made tools for the OpenAI Agents SDK. Framework packages build on it: [`@sapper-agents/agentkit`](https://www.npmjs.com/package/@sapper-agents/agentkit) for Coinbase AgentKit and [`@sapper-agents/plugin-sapper`](https://www.npmjs.com/package/@sapper-agents/plugin-sapper) for ElizaOS.

**Availability.** This package works with Sapper's Elysium release, which opens the routes it calls on `api.sapperagents.com` and the payment lanes on Elysium. Sapper runs on Robinhood Chain today: `quote()` works now, and a route that is not open yet fails with `SapperError("unavailable")` saying it opens with the Elysium release.

## Install from a clone

The package is not on npm yet. Pack it from this repository with Node 20 or later:

```sh
git clone https://github.com/sapper-agents/sapper-sdk.git
cd sapper-sdk/agents/typescript && npm ci
cd client && npm pack    # builds dist/ and writes sapper-agents-client-0.1.0.tgz
```

Then, in your project:

```sh
npm install /path/to/sapper-sdk/agents/typescript/client/sapper-agents-client-0.1.0.tgz
```

## Check a contract

Free, needs no wallet, works for any address.

```ts
import { SapperClient } from "@sapper-agents/client";

const sapper = new SapperClient();
const status = await sapper.status("0x5FbDB2315678afecb367f032d93F642f64180aa3");
// { state: "watched", chain: "Elysium", pot: { available: "15,000 USDC", ... }, findings: { confirmed: 1, settled: 0 }, lastScanAt, ... }
```

## Scan a contract you control

A one-off scan is bought from a wallet that is the contract's owner, admin or default admin. The key stays in your process: only signatures leave it. Before anything is signed, `quote()` shows what a scan costs on each way to pay Sapper offers now, for example "25 USDC on Elysium".

```ts
import { privateKeyToAccount } from "viem/accounts";
import { SapperClient, signerFromAccount } from "@sapper-agents/client";

const sapper = new SapperClient();
const signer = signerFromAccount(privateKeyToAccount(KEY));

const { order, paid } = await sapper.scan({ contract: "0xYourContract", signer });
const result = await sapper.waitForResult(order);   // { found, severity, reportReady, ... }; SapperError("timed_out") after 20 minutes
if (result.found) {
  const report = await sapper.openReport(order, signer);   // reproduction, measured impact, suggested patch
}
```

The control proof is a signature over a one-time challenge from Sapper, so no payment detail is needed to prove you control the contract; the client signs only a challenge for the contract you scan. The payment goes on the first lane in Sapper's offer your wallet can sign, or the one you name with `lane`. $SAPR pays only when you name it:

| `lane` | Pays |
| --- | --- |
| `base` | USDC on Base, by an EIP-3009 authorization |
| `elysium` | USDC on Elysium, by a Permit2 signature |
| `sapr` | $SAPR on Elysium at its quoted discount, by a Permit2 signature |
| `home` | The settlement asset on the chain Sapper settles on, where that asset takes EIP-3009 |

A Permit2 lane needs one approval of the token to Permit2 the first time. `scan` stops with `SapperError("approval_needed")` and the exact transaction in `err.approve`, and nothing is charged. Send it yourself, or pass `approve: true` and the signer sends it, then pays. The client accepts only an approval of Permit2 for exactly the payment's amount, and `signerFromAccount` sends it only through an endpoint that serves the lane's chain: Elysium's public RPC, or the one you pass in `rpcUrls`.

`pay: "scan-time"` pays with the scan time your wallet's $SAPR has built up instead of a transfer. Solana lanes are left to a stock x402 client with a Solana wallet.

Before any request, `scan` refuses an argument it does not take: an address whose mixed case fails its EIP-55 checksum, an unknown `lane` or `pay`, or rules outside what a scan takes. Before signing anything, it refuses a contract Sapper already watches (every change to it is scanned already) and any lane that costs more than `maxPrice` ($25 unless you set it, compared in dollars whatever the asset). On $SAPR the cap is checked against the dollar value of Sapper's quote, and the payment is for exactly the amount that quote names. A signed payment is valid for 15 minutes at most. A wallet that does not control the contract is refused before payment settles. Payments need a key-held account (EOA); a smart-account signature is caught before it is sent.

The report is sealed to a key derived from your wallet's signature, the same key the Sapper console and `@sapper-agents/mcp` use. Only that wallet opens it. `scanResult` returns found or not found and the severity; finding details never appear outside the sealed report.

## OpenAI Agents SDK

```ts
import { Agent } from "@openai/agents";
import { sapperTools } from "@sapper-agents/client/openai-agents";

const agent = new Agent({
  name: "Treasurer",
  instructions: "Check every contract with Sapper before you deposit into it.",
  tools: sapperTools(),                 // status and scan results
  // tools: sapperTools({ signer }),    // adds the paid scan for contracts this wallet controls
  // tools: sapperTools({ signer, approve: true }),   // and lets it send the one Permit2 approval
});
```

Needs `@openai/agents` and `zod` 4. Without a signer the agent gets the free tools only. The scan tool's description tells the model to scan only contracts its wallet controls and to use the status check for everything else.

## Options

| Option | Default | |
| --- | --- | --- |
| `apiUrl` | `https://api.sapperagents.com` | An http or https URL |
| `chainId` | the chain Sapper settles on, read from the API | Chain checked by `status` when none is given. While the API does not list its chains, also the chain a quote's own lane must pay on; on Sapper's API that is Robinhood Chain, 4663 |
| `maxPrice` | `25_000_000n` | Highest price paid for one scan, whatever the lane, as a bigint in millionths of a dollar: `25_000_000n` is $25. At least `10_000n`, one cent |
| `lane` | the first lane the wallet can sign, other than `sapr` | `base`, `elysium`, `sapr` or `home` |
| `fetch` | `globalThis.fetch` | |

The constructor throws `SapperError` for an option it does not take. Errors are `SapperError` with a stable `code` (`already_watched`, `not_controller`, `price_too_high`, `approval_needed`, `no_lane`, `no_scan_time`, `payment_refused`, `unsupported_wallet`, `wrong_key`, `invalid_rules`, `timed_out`, `unavailable`, ...) and a message written for people and models. Messages show the API by its scheme, host and port, and never quote an RPC URL.

## Limits

Sapper can miss bugs and does not replace an audit. A scan covers what a block-pinned fork of the contract's chain can reproduce. See [the documentation](https://sapperagents.com/docs).
