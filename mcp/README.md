# @sapper-agents/mcp

Check a smart contract with Sapper from any MCP client, and open your scan reports on your own machine.

Sapper attacks contracts their owners opt in, on private forks. Staked Checkers replay every finding before it counts, and bounties settle from the owner's pot on chain. Most clients connect to the hosted server directly at `https://api.sapperagents.com/mcp`. This package is for clients that only start local servers, and it carries the helpers that sign and open things with your own key.

**Availability.** The hosted server at `api.sapperagents.com/mcp` opens with Sapper's Elysium release, and this package is not on npm yet, so the commands below work from then on. Sapper runs on Robinhood Chain today.

## Add it to a client

```json
{
  "mcpServers": {
    "sapper": { "command": "npx", "args": ["-y", "@sapper-agents/mcp"] }
  }
}
```

The local server forwards every tool to the hosted one:

| Tool | What it does | Cost |
| --- | --- | --- |
| `sapper_status` | Whether Sapper watches a contract, its bounty pot, confirmed and settled findings, last scan | Free |
| `sapper_quote` | Price of a one-off scan and the ways to pay | Free |
| `sapper_scan_challenge` | The message the contract's owner signs for a one-off scan | Free |
| `sapper_scan` | Buys a one-off scan of a contract you control, paid over x402 or with scan time | The quoted price |
| `sapper_scan_status` | Progress of a one-off scan | Free |
| `sapper_report` | The report, sealed to your key | Free |

## Buy a one-off scan

A scan runs only for a contract whose owner, admin or default admin signs for it. Set `SAPPER_KEY` to that wallet's private key. It stays on your machine; only signatures leave it.

```sh
export SAPPER_KEY=0x...
npx @sapper-agents/mcp scan 0xYourContract     # pays the quoted price and prints the order id
npx @sapper-agents/mcp status <order>
npx @sapper-agents/mcp open <order> --out report.json
```

The report holds the reproduction, the measured impact and a suggested patch. Only your key opens it.

`sapper_quote` lists the ways to pay, in Sapper's order. The helper pays with the first one it can sign, or the one `--lane` names. $SAPR pays only when you name it:

| `--lane` | Pays with | Signed as |
| --- | --- | --- |
| `base` | USDC on Base | an EIP-3009 authorization |
| `elysium` | USDC on Elysium | a Permit2 signature |
| `sapr` | $SAPR on Elysium, at the quote in the offer | a Permit2 signature |
| `home` | the home chain's own asset, where it supports EIP-3009 | an EIP-3009 authorization |
| `scan-time` | scan time accrued from holding $SAPR | no payment |

`prepare` and `scan` refuse a lane that costs more than `--max-price`, $25 unless you set it, before anything is signed. On $SAPR the cap is checked against the dollar value of Sapper's quote, and the payment is for exactly the amount that quote names. A signed payment is valid for 15 minutes at most.

A Permit2 lane needs one approval of Permit2 for the token before the first payment. `scan` prints that transaction; `scan --approve` sends it from the same wallet, on the lane's chain, and then pays. The helper sends only an approval of Permit2 for exactly the payment's amount and refuses anything else. A Solana wallet pays the Solana lane with a stock x402 SVM client.

If you would rather let your assistant start the scan, run `npx @sapper-agents/mcp prepare 0xYourContract` and paste the printed arguments into the chat. The payment inside them moves to Sapper once, when the scan starts.

Payments follow the x402 MCP transport: the requirements come back from `sapper_scan` as an error result, and the signed payload goes in `_meta["x402/payment"]`. The owner's signature is over a single-use challenge from `sapper_scan_challenge`.

## Limits

Sapper can miss bugs and does not replace an audit. A scan covers what a block-pinned fork of the contract's chain can reproduce. See [the documentation](https://sapperagents.com/docs).
