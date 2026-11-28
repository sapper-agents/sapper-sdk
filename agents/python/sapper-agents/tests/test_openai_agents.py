import asyncio
import json

import httpx
import pytest
from agents.tool_context import ToolContext
from eth_account import Account
from fake_api import FakeApi

from sapper_agents import AccountSigner, SapperClient, SapperError, signer_from_account
from sapper_agents.openai_agents import sapper_tools

VAULT = "0x5fbdb2315678afecb367f032d93f642f64180aa3"


def invoke(tool, args):
    raw = args if isinstance(args, str) else json.dumps(args)
    ctx = ToolContext(context=None, tool_name=tool.name, tool_call_id="call_1", tool_arguments=raw)
    return asyncio.run(tool.on_invoke_tool(ctx, raw))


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


def test_tools_answer_in_words_when_an_answer_is_unexpected_or_a_node_fails(vectors):
    owner = Account.from_key(vectors["privateKey"])
    order = "3f1c2a9e-8b7d-4c6e-9a51-2d0e7b4f6a10"
    api = FakeApi(answers={r"/contracts/.*": httpx.Response(200, json={"address": VAULT}), r"/scan/[0-9a-f-]{36}": httpx.Response(200, json=[order])})
    check, result = sapper_tools(client=SapperClient(api_url="https://api.test", http=api.client()))
    assert invoke(check, {"contract": VAULT, "chain_id": None}).startswith("Sapper: The contract status from Sapper is not in the form")
    assert invoke(result, {"order": order}) == "Sapper: The answer from Sapper (HTTP 200) is JSON but not an object."

    def refuse(request):
        raise httpx.ConnectError("connection refused")

    api = FakeApi(chain_id=99901, controllers={VAULT: owner.address})
    signer = AccountSigner(owner, {99901: "https://rpc.test/v2/SECRETKEY"}, http=httpx.Client(transport=httpx.MockTransport(refuse)))
    scan = sapper_tools(client=SapperClient(api_url="https://api.test", http=api.client(), lane="elysium"), signer=signer, approve=True)[2]
    out = invoke(scan, {"contract": VAULT, "rules": None, "scan_time": None})
    assert out.startswith("Sapper: eth_gasPrice failed: the RPC endpoint could not be reached") and "SECRETKEY" not in out and not api.orders


def test_arguments_the_schema_refuses_reach_the_model_in_the_clients_words(vectors):
    owner = Account.from_key(vectors["privateKey"])
    api = FakeApi(controllers={VAULT: owner.address})
    check, result, scan = sapper_tools(client=SapperClient(api_url="https://api.test", http=api.client()), signer=signer_from_account(owner))
    flipped = "0x5Fbdb2315678afecb367f032d93f642f64180aa3"
    cases = [
        (check, {"contract": "0x123", "chain_id": None}, 'Sapper: "0x123" is not a contract address.'),
        (check, {"contract": VAULT + "\n", "chain_id": None}, f'Sapper: "{VAULT}\n" is not a contract address.'),
        (check, {"contract": flipped, "chain_id": None}, f"Sapper: {flipped} fails its EIP-55 checksum"),
        (check, {"chain_id": None}, "Sapper: contract is missing."),
        (check, {"contract": VAULT, "chain_id": "abc"}, "Sapper: chain_id: Input should be a valid integer"),
        (check, "not json", "Sapper: The arguments are not valid JSON."),
        (result, {"order": "nope"}, 'Sapper: "nope" is not a scan order id.'),
        (scan, {"contract": VAULT, "rules": [{"foo": 1}], "scan_time": None}, "Sapper: Rule 1 has foo, which a rule does not take. Nothing was signed."),
        (scan, {"contract": VAULT, "rules": [{"id": "Bad Id", "description": "x", "lhs": {"const": "1"}, "op": ">=", "rhs": {"const": "abc"}, "severity": None}], "scan_time": None}, "Sapper: Rule 1: id is 2 to 64 lowercase letters"),
    ]
    for tool, args, said in cases:
        out = invoke(tool, args)
        assert out.startswith(said), out
        assert "An error occurred" not in out and not out.startswith("Sapper: Sapper")
    assert not api.calls


def test_a_raw_account_is_refused_as_the_signer(vectors):
    with pytest.raises(SapperError) as e:
        sapper_tools(signer=Account.from_key(vectors["privateKey"]))
    assert e.value.code == "invalid_signer" and "signer_from_account(account)" in str(e.value)
