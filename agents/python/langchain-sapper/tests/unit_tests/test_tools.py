import json
import re

import httpx
import pytest
from eth_account import Account
from fake_api import FakeApi
from langchain_core.messages import AIMessage
from langgraph.graph import END, START, MessagesState, StateGraph
from langgraph.prebuilt import ToolNode

from langchain_sapper import SapperClient, SapperScanContractTool, SapperToolkit, signer_from_account
from sapper_agents import AccountSigner, SapperError

VAULT = "0x5fbdb2315678afecb367f032d93f642f64180aa3"


def test_toolkit_offers_the_scan_only_with_a_wallet(vectors):
    assert [t.name for t in SapperToolkit().get_tools()] == ["sapper_check_contract", "sapper_scan_result"]
    tools = SapperToolkit(signer=signer_from_account(Account.from_key(vectors["privateKey"]))).get_tools()
    assert [t.name for t in tools] == ["sapper_check_contract", "sapper_scan_result", "sapper_scan_contract"]
    assert "do not control the target" in tools[2].description
    schema = tools[2].tool_call_schema.model_json_schema()
    assert schema["required"] == ["contract"] and "rules" in schema["properties"] and "scan_time" in schema["properties"]


def test_tool_calls_run_through_langgraph_and_keep_finding_detail_out(vectors):
    owner = Account.from_key(vectors["privateKey"])
    api = FakeApi(controllers={VAULT: owner.address}, watched=["0x00000000000000000000000000000000000000aa"])
    client = SapperClient(api_url="https://api.test", http=api.client())
    graph = StateGraph(MessagesState)
    graph.add_node("tools", ToolNode(SapperToolkit(client=client, signer=signer_from_account(owner)).get_tools()))
    graph.add_edge(START, "tools")
    graph.add_edge("tools", END)
    runner = graph.compile()

    def call(name, args, i):
        out = runner.invoke({"messages": [AIMessage(content="", tool_calls=[{"name": name, "args": args, "id": f"call_{i}", "type": "tool_call"}])]})
        return out["messages"][-1].content

    watched = json.loads(call("sapper_check_contract", {"contract": "0x00000000000000000000000000000000000000aa"}, 1))
    assert watched["watched"] is True and "Bounty pot" in watched["summary"]

    started = json.loads(call("sapper_scan_contract", {"contract": VAULT}, 2))
    assert started["paid"] == "25 USDG on Robinhood Chain"

    api.confirm(started["order"], "Critical")
    done = call("sapper_scan_result", {"order": started["order"]}, 3)
    assert json.loads(done)["found"] is True and json.loads(done)["severity"] == "Critical"
    assert "owner check" not in done
    assert SapperClient(api_url="https://api.test", http=api.client()).open_report(started["order"], signer_from_account(owner))["severity"] == "Critical"


def test_a_contract_the_wallet_does_not_control_is_refused_in_plain_words(vectors):
    owner = Account.from_key(vectors["privateKey"])
    client = SapperClient(api_url="https://api.test", http=FakeApi(controllers={}).client())
    scan = SapperToolkit(client=client, signer=signer_from_account(owner)).get_tools()[2]
    out = scan.invoke({"contract": VAULT})
    assert out.startswith("Sapper: ") and "Nothing was charged" in out


def test_tools_answer_in_words_when_an_answer_is_unexpected_or_a_node_fails(vectors):
    owner = Account.from_key(vectors["privateKey"])
    order = "3f1c2a9e-8b7d-4c6e-9a51-2d0e7b4f6a10"
    potless = {"address": VAULT, "chainId": 4663, "chain": "Robinhood Chain", "state": "watched", "watched": True, "watchedSince": 1, "pot": {"available": "1 USDG"}, "findings": {"confirmed": 0, "settled": 0}, "lastScanAt": None, "scanning": False}
    for status in ({"address": VAULT}, potless):
        api = FakeApi(answers={r"/contracts/.*": httpx.Response(200, json=status), r"/scan/[0-9a-f-]{36}": httpx.Response(200, json={"order": order})})
        check, result = SapperToolkit(client=SapperClient(api_url="https://api.test", http=api.client())).get_tools()
        assert re.match(r"Sapper: The (contract status|answer) from Sapper is not in the form this client reads", check.invoke({"contract": VAULT}))
        assert result.invoke({"order": order}).startswith("Sapper: The scan order from Sapper is not in the form")

    api = FakeApi(chain_id=99901, controllers={VAULT: owner.address})
    down = httpx.Client(transport=httpx.MockTransport(lambda r: httpx.Response(503, text="<html>down</html>")))
    signer = AccountSigner(owner, {99901: "https://rpc.test/v2/SECRETKEY"}, http=down)
    scan = SapperToolkit(client=SapperClient(api_url="https://api.test", http=api.client(), lane="elysium"), signer=signer, approve=True).get_tools()[2]
    out = scan.invoke({"contract": VAULT})
    assert out.startswith("Sapper: eth_gasPrice failed: the RPC endpoint answered HTTP 503") and "SECRETKEY" not in out and not api.orders

    with SapperClient(api_url="https://api.test\n") as unreachable:
        assert SapperToolkit(client=unreachable).get_tools()[0].invoke({"contract": VAULT}).startswith("Sapper: Could not reach Sapper at https://api.test:")


def test_arguments_the_schema_refuses_come_back_as_text_that_starts_with_sapper(vectors):
    owner = Account.from_key(vectors["privateKey"])
    api = FakeApi(controllers={VAULT: owner.address})
    client = SapperClient(api_url="https://api.test", http=api.client())
    check, result, scan = SapperToolkit(client=client, signer=signer_from_account(owner)).get_tools()
    assert check.invoke({"contract": "0x123"}) == 'Sapper: "0x123" is not a contract address.'
    assert check.invoke({}) == "Sapper: contract is missing."
    assert result.invoke({"order": "nope"}) == 'Sapper: "nope" is not a scan order id.'
    assert scan.invoke({"contract": VAULT, "rules": [{"foo": 1}]}) == "Sapper: Rule 1 has foo, which a rule does not take. Nothing was signed."
    assert scan.invoke({"contract": VAULT, "scan_time": True, "pay": "card"}) == "Sapper: pay is not an argument of this tool."

    graph = StateGraph(MessagesState)
    graph.add_node("tools", ToolNode([check]))
    graph.add_edge(START, "tools")
    graph.add_edge("tools", END)
    message = graph.compile().invoke({"messages": [AIMessage(content="", tool_calls=[{"name": "sapper_check_contract", "args": {"contract": "0x123"}, "id": "c1", "type": "tool_call"}])]})["messages"][-1]
    assert (message.status, message.content) == ("error", 'Sapper: "0x123" is not a contract address.')
    assert not api.calls


def test_the_toolkit_refuses_settings_that_belong_on_the_client_and_a_raw_account(vectors):
    account = Account.from_key(vectors["privateKey"])
    for kwargs in ({"max_price": 10_000_000}, {"lane": "elysium", "signer": signer_from_account(account)}):
        with pytest.raises(TypeError) as e:
            SapperToolkit(**kwargs)
        assert "SapperClient(max_price=..., lane=...)" in str(e.value)
    toolkit = SapperToolkit(client=SapperClient(max_price=10_000_000, lane="elysium"), signer=signer_from_account(account), approve=True)
    assert toolkit.client.max_price == 10_000_000 and toolkit.approve
    for make in (lambda: SapperToolkit(signer=account), lambda: SapperScanContractTool(signer=account)):
        with pytest.raises(SapperError) as e:
            make()
        assert e.value.code == "invalid_signer" and "signer_from_account(account)" in str(e.value)
