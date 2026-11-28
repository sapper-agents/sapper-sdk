"""LangChain tools run by LangGraph's ToolNode, the same runner a model-driven agent uses, with no model attached."""

from eth_account import Account
from langchain_core.messages import AIMessage
from langgraph.graph import END, START, MessagesState, StateGraph
from langgraph.prebuilt import ToolNode

from demo import API, APPROVE, CHAIN_ID, KEY, LANE, RPC, OWN, WATCHED, call, reply, report, reserve_rule, title, until
from langchain_sapper import SapperClient, SapperToolkit, signer_from_account

wallet = signer_from_account(Account.from_key(KEY), {CHAIN_ID: RPC})
client = SapperClient(api_url=API, chain_id=CHAIN_ID, lane=LANE)
tools = SapperToolkit(client=client, signer=wallet, approve=APPROVE).get_tools()

graph = StateGraph(MessagesState)
graph.add_node("tools", ToolNode(tools))
graph.add_edge(START, "tools")
graph.add_edge("tools", END)
runner = graph.compile()
calls = iter(range(1, 1000))


def run(name: str, args: dict) -> dict:
    call(name, args)
    out = runner.invoke({"messages": [AIMessage(content="", tool_calls=[{"name": name, "args": args, "id": f"call_{next(calls)}", "type": "tool_call"}])]})
    return reply(out["messages"][-1].content)


title(f"LangChain agent {wallet.address}, tools: {', '.join(t.name for t in tools)}")
run("sapper_check_contract", {"contract": WATCHED, "chain_id": CHAIN_ID})
run("sapper_check_contract", {"contract": OWN, "chain_id": CHAIN_ID})
order = run("sapper_scan_contract", {"contract": OWN, "rules": [reserve_rule(OWN)]})["order"]
until(lambda: run("sapper_scan_result", {"order": order}), lambda r: r.get("done") and (r.get("report_ready") or not r.get("found")))
report(client.open_report(order, wallet))
