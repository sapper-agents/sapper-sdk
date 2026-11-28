# sapper-agents

Check a smart contract with Sapper before your agent touches it, and buy a one-off scan of contracts your agent controls.

Sapper attacks contracts their owners opt in, on private forks of the chains it watches. Staked Checkers replay every finding before it counts. This package is the Python client, with ready-made tools for the OpenAI Agents SDK. For LangChain, use [`langchain-sapper`](https://github.com/sapper-agents/sapper-sdk/tree/main/agents/python/langchain-sapper).

**Availability.** This package works with Sapper's Elysium release, which opens the routes it calls on `api.sapperagents.com` and the payment lanes on Elysium. Sapper runs on Robinhood Chain today: `quote()` shows today's price there, and calls that need the new routes raise `SapperError` with code `unavailable`.

Sapper publishes the package on PyPI with the Elysium release. Until then, install it from a clone of this repository:

```sh
git clone https://github.com/sapper-agents/sapper-sdk.git && cd sapper-sdk
pip install ./agents/python/sapper-agents                    # client only
pip install "./agents/python/sapper-agents[openai-agents]"   # plus OpenAI Agents SDK tools
```

## Check a contract

Free, needs no wallet, works for any address.

```python
from sapper_agents import SapperClient

sapper = SapperClient()
status = sapper.status("0x5FbDB2315678afecb367f032d93F642f64180aa3")
print(status.watched, status.pot, status.findings)
```

## Scan a contract you control

A one-off scan is bought from a wallet that is the contract's owner, admin or default admin. The key stays in your process: only signatures leave it. `quote()` shows what a scan costs on each payment lane Sapper offers, for example "25 USDC on Elysium".

```python
import os

from sapper_agents import SapperClient, signer_from_key

sapper = SapperClient()
wallet = signer_from_key(os.environ["AGENT_KEY"])
contract = "0x5FbDB2315678afecb367f032d93F642f64180aa3"   # replace with a contract this wallet owns or administers

order = sapper.scan(contract, wallet)
result = sapper.wait_for_result(order.order)   # SapperError "timed_out" after 20 minutes; the scan keeps running
print(result.found, result.severity)

if result.found:
    report = sapper.open_report(order.order, wallet)   # reproduction, measured impact, suggested patch
```

`signer_from_key` takes a private key of 64 hex characters, with or without `0x`. `signer_from_env()` reads it from `SAPPER_PRIVATE_KEY` and raises `SapperError` with code `no_key` when that is unset. `signer_from_account(account)` wraps an eth-account `LocalAccount`, which `scan` does not take as it is. No error repeats the key.

The wallet proves it controls the contract by signing a one-time challenge from Sapper. The payment goes on the first lane in Sapper's offer the wallet can sign, or the one named by `lane`. $SAPR pays only when you name it:

| `lane` | Pays |
| --- | --- |
| `base` | USDC on Base, by an EIP-3009 authorization |
| `elysium` | USDC on Elysium, by a Permit2 signature |
| `sapr` | $SAPR on Elysium at its quoted discount, by a Permit2 signature |
| `home` | The settlement asset on the chain Sapper settles on, where that asset takes EIP-3009 |

A Permit2 lane needs an approval of Permit2 for exactly the payment's amount of the token, and the payment uses it up. Without one, `scan` raises `SapperError` with code `approval_needed` and that transaction in `err.approve`, and nothing is charged. Send it yourself, or pass `approve=True` and the wallet sends it over Elysium's public RPC, then pays; `signer_from_key(key, {chain_id: rpc_url})` names another endpoint.

`pay="scan-time"` pays with the scan time the wallet's $SAPR has built up. Solana lanes are left to a stock x402 client with a Solana wallet.

`rules` are invariants to test, as `Rule` objects or dicts of the same shape; `scan` refuses any other shape before it signs. Addresses may be all lowercase, all uppercase or checksummed (EIP-55), and come back checksummed.

Before signing anything, `scan` refuses a contract Sapper already watches (every change to it is scanned already) and any lane that costs more than `max_price` (25,000,000 micro-dollars, $25, unless you set it, compared in dollars whatever the asset). On $SAPR the dollar value is the one in Sapper's quote, so the limit is checked against Sapper's own price for the token. A wallet that does not control the contract is refused before payment settles.

An RPC URL often carries an API key, so keep it in the environment. httpx, which this package uses, logs the full URL of every request at INFO; if your application logs at that level, raise httpx's with `logging.getLogger("httpx").setLevel(logging.WARNING)`.

The report is sealed to a key derived from your wallet's signature, the same key the Sapper console uses. Only that wallet opens it. `scan_result` returns found or not found and the severity; finding details never appear outside the sealed report.

## OpenAI Agents SDK

```python
import os

from agents import Agent
from sapper_agents import signer_from_key
from sapper_agents.openai_agents import sapper_tools

wallet = signer_from_key(os.environ["AGENT_KEY"])

agent = Agent(
    name="Treasurer",
    instructions="Check every contract with Sapper before you deposit into it.",
    tools=sapper_tools(signer=wallet),   # status, scan results, and the paid scan for contracts this wallet controls
)
```

Without a signer, `sapper_tools()` gives the agent the free tools only. `sapper_tools(signer=wallet, approve=True)` also lets the scan tool send the one Permit2 approval a lane may need. The scan tool's description tells the model to scan only contracts its wallet controls and to use the status check for everything else. A refusal, and arguments that do not fit a tool's schema, reach the model as text that starts with `Sapper: `, for example `Sapper: "0x123" is not a contract address.`

## Limits

Sapper can miss bugs and does not replace an audit. A scan covers what a block-pinned fork of the contract's chain can reproduce. Payments need a key-held account (EOA); smart accounts can check status but not pay. See [the documentation](https://sapperagents.com/docs).
