import asyncio
import json

from agents.tool_context import ToolContext
from eth_account import Account
from fake_api import FakeApi

from sapper_agents import SapperClient, signer_from_account
from sapper_agents.openai_agents import sapper_tools

VAULT = "0x5fbdb2315678afecb367f032d93f642f64180aa3"


def invoke(tool, args):
    ctx = ToolContext(context=None, tool_name=tool.name, tool_call_id="call_1", tool_arguments=json.dumps(args))
    return asyncio.run(tool.on_invoke_tool(ctx, json.dumps(args)))


def test_without_a_wallet_the_agent_gets_the_free_tools_only(vectors):
    assert [t.name for t in sapper_tools()] == ["sapper_check_contract", "sapper_scan_result"]
    tools = sapper_tools(signer=signer_from_account(Account.from_key(vectors["privateKey"])))
    assert [t.name for t in tools] == ["sapper_check_contract", "sapper_scan_result", "sapper_scan_contract"]
    assert all(t.strict_json_schema for t in tools)
    assert "do not control the target" in tools[2].description


def test_tools_run_through_the_sdk_invoke_path_and_keep_finding_detail_out(vectors):
    owner = Account.from_key(vectors["privateKey"])
    api = FakeApi(controllers={VAULT: owner.address})
    client = SapperClient(api_url="https://api.test", http=api.client())
    check, result, scan = sapper_tools(client=client, signer=signer_from_account(owner))

    assert "does not watch" in json.loads(invoke(check, {"contract": VAULT, "chain_id": None}))["summary"]

    rule = {"id": "assets-floor", "description": "Assets stay above 12 ETH", "lhs": {"call": {"target": VAULT, "fn": "totalAssets() view returns (uint256)", "args": []}}, "op": ">=", "rhs": {"const": "12000000000000000000"}, "severity": None}
    started = json.loads(invoke(scan, {"contract": VAULT, "rules": [rule]}))
    assert started["summary"].startswith("Scan started") and started["paid"] == "25 USDG on Robinhood Chain"
    sent = next(c for c in api.calls if c["method"] == "POST")["body"]
    assert sent["rules"][0]["rhs"] == {"const": "12000000000000000000"} and "severity" not in sent["rules"][0]

    api.confirm(started["order"], "High")
    done = invoke(result, {"order": started["order"]})
    assert json.loads(done)["found"] is True and json.loads(done)["severity"] == "High"
    assert "owner check" not in done

    refused = invoke(scan, {"contract": "0x00000000000000000000000000000000000000aa", "rules": None})
    assert "Only the contract's owner, admin or default admin" in refused


def test_the_scan_tool_pays_with_scan_time_when_the_model_asks(vectors):
    owner = Account.from_key(vectors["privateKey"])
    api = FakeApi(controllers={VAULT: owner.address}, scan_time={owner.address: 1})
    client = SapperClient(api_url="https://api.test", http=api.client())
    scan = sapper_tools(client=client, signer=signer_from_account(owner))[2]
    assert "scan_time" in scan.params_json_schema["properties"]
    started = json.loads(invoke(scan, {"contract": VAULT, "rules": None, "scan_time": True}))
    assert started["paid"] == "one scan of scan time"
    assert next(c for c in api.calls if c["method"] == "POST")["headers"]["sapper-payment"] == "scan-time"


def test_on_elysium_the_scan_tool_returns_the_approval_with_nothing_charged(vectors):
    owner = Account.from_key(vectors["privateKey"])
    api = FakeApi(chain_id=99901, controllers={VAULT: owner.address})
    client = SapperClient(api_url="https://api.test", http=api.client(), lane="elysium")
    out = invoke(sapper_tools(client=client, signer=signer_from_account(owner))[2], {"contract": VAULT, "rules": None, "scan_time": None})
    assert out.startswith("Sapper: ") and "Nothing was charged. Send one transaction on Elysium" in out and not api.orders
