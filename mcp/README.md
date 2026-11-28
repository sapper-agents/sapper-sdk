# @sapper-agents/mcp

Check a smart contract with Sapper from any MCP client, and open your scan reports on your own machine.

Sapper attacks contracts their owners opt in, on private forks. Staked Checkers replay every finding before it counts, and bounties settle from the owner's pot on chain. Most clients connect to the hosted server directly at `https://api.sapperagents.com/mcp`. This package is for clients that only start local servers. It also carries helpers that sign payments and open reports with your own key.

**Availability.** The hosted server at `api.sapperagents.com/mcp` opens with Sapper's Elysium release. Until then every command that needs it stops with one line saying it is not open yet. Sapper runs on Robinhood Chain today.

## Install from a clone

The package is not on npm yet. Run it from this repository with Node 20 or later:

```sh
git clone https://github.com/sapper-agents/sapper-sdk.git
cd sapper-sdk/mcp && npm ci
npx /path/to/sapper-sdk/mcp --help
```

Or pack it and run the tarball from anywhere:

```sh
cd sapper-sdk/mcp && npm pack    # writes sapper-agents-mcp-0.2.0.tgz
npx --package /path/to/sapper-agents-mcp-0.2.0.tgz sapper-mcp --help
```

## Add it to a client

From a clone:

```json
{
  "mcpServers": {
    "sapper": { "command": "npx", "args": ["-y", "/path/to/sapper-sdk/mcp"] }
  }
}
```

Once it is on npm, the args are `["-y", "@sapper-agents/mcp"]`. The commands below use the npm name; from a clone, use `npx /path/to/sapper-sdk/mcp` in its place.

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

A scan runs only for a contract whose owner, admin or default admin signs for it. Set `SAPPER_KEY` to that wallet's private key, 64 hex characters with or without `0x`. It stays on your machine; only signatures leave it. The helper checks the command, its arguments and `SAPPER_KEY` before it connects to anything.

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

`prepare` and `scan` refuse a lane that costs more than `--max-price`, before anything is signed. It is in US dollars, above 0 and at most 1,000, and $25 unless you set it. On $SAPR the cap is checked against the dollar value of Sapper's quote, and the payment is for exactly the amount that quote names. A signed payment is valid for 15 minutes at most.

A Permit2 lane needs an approval of Permit2 for exactly the payment's amount of the token, and the payment uses it up. `scan` prints that transaction; `scan --approve` sends it from the same wallet, on the lane's chain, and then pays. The helper refuses any other approval. Its messages name the chain and never repeat the `--rpc` URL, which often carries a provider key. A Solana wallet pays the Solana lane with a stock x402 SVM client.

If you would rather let your assistant start the scan, run `npx @sapper-agents/mcp prepare 0xYourContract` and paste the printed arguments into the chat. The helper says what the payment authorizes in the token's units, for example "25 USDC on Elysium", and checks `--rules` as the client does. The payment inside them moves to Sapper once, when the scan starts.

The printed control signature and payment authorization are single-use. The signature's challenge expires ten minutes after it was issued and the payment within 15, and the payment can only go to Sapper.

Payments follow the x402 MCP transport: the requirements come back from `sapper_scan` as an error result, and the signed payload goes in `_meta["x402/payment"]`. The owner's signature is over a single-use challenge from `sapper_scan_challenge`.

## Limits

Sapper can miss bugs and does not replace an audit. A scan covers what a block-pinned fork of the contract's chain can reproduce. See [the documentation](https://sapperagents.com/docs).
