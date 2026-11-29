# @sapper-agents/client

Check a smart contract with Sapper before your agent touches it, and buy a one-off scan of contracts your agent controls.

Sapper attacks contracts their owners opt in, on private forks of the chains it watches. Staked Checkers replay every finding before it counts, and bounties settle from the owner's pot on chain. This package is the TypeScript client, with ready-made tools for the OpenAI Agents SDK. Framework packages build on it: [`@sapper-agents/agentkit`](https://www.npmjs.com/package/@sapper-agents/agentkit) for Coinbase AgentKit and [`@sapper-agents/plugin-sapper`](https://www.npmjs.com/package/@sapper-agents/plugin-sapper) for ElizaOS.

## Install

```sh
npm install @sapper-agents/client viem
```

Needs Node 20 or later, and viem 2.38 or a later 2.x release. The package is ESM only: from CommonJS, load it with `import()`, or with `require()` on Node 20.19+ or 22.12+.

### From a clone

To build the package yourself, pack it from this repository:

```sh
git clone https://github.com/sapper-agents/sapper-sdk.git
cd sapper-sdk/agents/typescript && npm ci
cd client && npm pack    # builds dist/ and writes sapper-agents-client-*.tgz
```

Then, in your project:

```sh
npm install viem /path/to/sapper-sdk/agents/typescript/client/sapper-agents-client-*.tgz
```

## Check a contract

Free, needs no wallet, works for any address.

```ts
import { SapperClient } from "@sapper-agents/client";

const sapper = new SapperClient();
const status = await sapper.status("0x5FbDB2315678afecb367f032d93F642f64180aa3");
// { state: "not-watched", watched: false, chain: "Elysium", pot: null, findings: { confirmed: 0, settled: 0 }, lastScanAt: null, ... }
```

For a watched contract, `pot` shows what the owner's bounty pot has available, locked and paid, with the bounty for each severity, and `lastScanAt` says when Sapper last scanned it.

`status` checks the chain Sapper settles on unless you pass `{ chainId }`. `home()` lists the chains Sapper covers, and a chain outside them throws `SapperError("unsupported_chain")` with that list.

## Scan a contract you control

A one-off scan is bought from a wallet that is the contract's owner, admin or default admin. The key stays in your process: only signatures leave it. `quote()` shows what a scan costs on each payment lane Sapper offers, for example "25 USDC on Elysium", before anything is signed.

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

The wallet proves it controls the contract by signing a one-time challenge from Sapper, and the client signs a challenge only for the contract you scan. Without a signer, `scan` throws `SapperError("no_signer")` before any request. One-off scans cover contracts on the chain Sapper settles on, Elysium; a `chainId` for any other chain throws `SapperError("unsupported_chain")`.

The payment goes on the first lane in Sapper's offer your wallet can sign, or the one you name with `lane`. Sapper offers two lanes today, both on Elysium: USDC, and $SAPR at a discount. $SAPR pays only when you name it.

| `lane` | Pays |
| --- | --- |
| `elysium` | USDC on Elysium, by a Permit2 signature |
| `sapr` | $SAPR on Elysium at its quoted discount, by a Permit2 signature |
| `base` | USDC on Base, by an EIP-3009 authorization, when Sapper's offer includes it |
| `home` | The settlement asset on the chain Sapper settles on, by EIP-3009, when Sapper's offer includes it |

A Permit2 lane needs an approval of Permit2 for exactly the payment's amount of the token, and the payment uses it up. Without one, `scan` stops with `SapperError("approval_needed")` and that transaction in `err.approve`, and nothing is charged. Send it yourself, or pass `approve: true` and the signer sends it, then pays. The client accepts no other approval, and `signerFromAccount` sends it only through an endpoint that serves the lane's chain: Elysium's public RPC, or the one you pass in `rpcUrls`.

`pay: "scan-time"` pays with the scan time your wallet's $SAPR has built up instead of a transfer. Solana lanes are left to a stock x402 client with a Solana wallet.

Before any request, `scan` refuses an argument it does not take: an address whose mixed case fails its EIP-55 checksum, an unknown `lane` or `pay`, or rules outside what a scan takes. Before signing anything, it refuses a contract Sapper already watches (every change to it is scanned already) and any lane that costs more than `maxPrice` ($25 unless you set it, compared in dollars whatever the asset). A wallet that does not control the contract is refused before payment settles.

On $SAPR the cap is checked against the dollar value of Sapper's quote, and the payment is for exactly the amount that quote names. A signed payment is valid for 15 minutes at most. Payments need a key-held account (EOA); a smart-account signature is caught before it is sent.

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

Needs `@openai/agents` 0.22, with the `zod` 4 it asks for. Without a signer the agent gets the free tools only. The scan tool's description tells the model to scan only contracts its wallet controls and to use the status check for everything else.

## Options

| Option | Default | |
| --- | --- | --- |
| `apiUrl` | `https://api.sapperagents.com` | An http or https URL |
| `chainId` | the chain Sapper settles on, read from the API | Chain `status` checks when none is given, one of the chains Sapper covers |
| `maxPrice` | `25_000_000n` | Highest price paid for one scan, whatever the lane, as a bigint in millionths of a dollar: `25_000_000n` is $25. At least `10_000n`, one cent |
| `lane` | the first lane the wallet can sign, other than `sapr` | `elysium`, `sapr`, `base` or `home` |
| `fetch` | `globalThis.fetch` | A function that works like `fetch` |

The constructor throws `SapperError("invalid_option")` for an option it does not take and for a `fetch` that is not a function. Errors are `SapperError` with a stable `code` (`already_watched`, `not_controller`, `price_too_high`, `approval_needed`, `no_lane`, `no_signer`, `no_scan_time`, `payment_refused`, `unsupported_chain`, `unsupported_wallet`, `wrong_key`, `invalid_rules`, `timed_out`, `unavailable`, ...) and a message written for people and models. Messages show the API by its scheme, host and port, and never quote an RPC URL.

## Limits

Sapper can miss bugs and does not replace an audit. A scan covers what a block-pinned fork of the contract's chain can reproduce. See [the documentation](https://sapperagents.com/docs).
