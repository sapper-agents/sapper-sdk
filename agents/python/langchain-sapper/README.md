# langchain-sapper

Sapper tools for LangChain. Your agent checks a contract with Sapper before it touches it, and can buy a one-off scan of contracts its own wallet controls.

Sapper attacks contracts their owners opt in, on private forks of the chains it watches. Staked Checkers replay every finding before it counts.

**Availability.** This package works with Sapper's Elysium release, which opens the routes it calls on `api.sapperagents.com` and the payment lanes on Elysium. Sapper runs on Robinhood Chain today. The package is not on PyPI yet.

```sh
pip install langchain-sapper langchain langchain-anthropic
```

`langchain` and `langchain-anthropic` run the agent below on Claude; the toolkit itself needs only `langchain-sapper`.

## Tools

| Tool | What it does | Cost |
| --- | --- | --- |
| `sapper_check_contract` | Whether Sapper watches a contract, its bounty pot, confirmed and settled findings, last scan | Free |
| `sapper_scan_contract` | Buys a one-off scan of a contract the agent's wallet controls, paid over x402 or with scan time | The price Sapper quotes, $25 at most unless you raise `max_price` |
| `sapper_scan_result` | Progress of a scan; once done, whether a finding was confirmed and its severity | Free |

```python
from langchain.agents import create_agent
from langchain_sapper import SapperToolkit

agent = create_agent(
    model="anthropic:claude-opus-5-5",
    tools=SapperToolkit().get_tools(),
    system_prompt="Check every contract with Sapper before you deposit into it.",
)
```

Without a signer the toolkit holds the two free tools. To let the agent scan contracts it controls, give it the wallet that is their owner, admin or default admin:

```python
import os

from eth_account import Account
from langchain_sapper import SapperToolkit, signer_from_account

wallet = signer_from_account(Account.from_key(os.environ["AGENT_KEY"]))
toolkit = SapperToolkit(signer=wallet)
```

The key stays in your process; only signatures leave it. The scan pays on the first lane in Sapper's offer the wallet can sign (pass `SapperClient(lane=...)` to choose; $SAPR is paid only with `lane="sapr"`), and a Permit2 lane on Elysium needs one token approval the first time: the tool returns that transaction and charges nothing, or sends it with `SapperToolkit(signer=..., approve=True)`. The scan tool's description tells the model to scan only contracts its wallet controls and to use the status check for everything else. Before signing, the scan refuses a contract Sapper already watches and any lane that costs more than $25. On $SAPR that limit is checked against Sapper's quote for the token.

## Reports

Tool results carry found or not found and the severity, never finding details. The report is sealed to the wallet that paid. Your code opens it with the order id from the scan tool's answer:

```python
import json
import os

from eth_account import Account
from langchain_sapper import SapperClient, SapperToolkit, signer_from_account

client = SapperClient()
wallet = signer_from_account(Account.from_key(os.environ["AGENT_KEY"]))
check, result, scan = SapperToolkit(client=client, signer=wallet).get_tools()

# A refusal comes back as text that starts with "Sapper: ", and json.loads raises on it.
started = json.loads(scan.invoke({"contract": "0x5FbDB2315678afecb367f032d93F642f64180aa3"}))   # replace with a contract this wallet controls
order_id = started["order"]

if client.wait_for_result(order_id).found:
    report = client.open_report(order_id, wallet)   # reproduction, measured impact, suggested patch
```

## Limits

Sapper can miss bugs and does not replace an audit. A scan covers what a block-pinned fork of the contract's chain can reproduce. Payments need a key-held account (EOA). See [the documentation](https://sapperagents.com/docs).
