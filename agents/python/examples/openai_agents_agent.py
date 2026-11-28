"""OpenAI Agents SDK function tools, run through the SDK's own invoke path with no model attached."""

import asyncio
import json
import sys

from agents.tool_context import ToolContext
from eth_account import Account

from demo import API, APPROVE, CHAIN_ID, KEY, LANE, RPC, OWN, WATCHED, call, chain_of, reply, report, reserve_rule, title, until
from sapper_agents import SapperClient, signer_from_account
from sapper_agents.openai_agents import sapper_tools

client = SapperClient(api_url=API, chain_id=CHAIN_ID, lane=LANE)
chain_id = chain_of(client)
wallet = signer_from_account(Account.from_key(KEY), {chain_id: RPC} if RPC else None)
tools = {t.name: t for t in sapper_tools(client=client, signer=wallet, approve=APPROVE)}
calls = iter(range(1, 1000))


def run(name: str, args: dict) -> dict:
    call(name, args)
    raw = json.dumps(args)
    ctx = ToolContext(context=None, tool_name=name, tool_call_id=f"call_{next(calls)}", tool_arguments=raw)
    return reply(asyncio.run(tools[name].on_invoke_tool(ctx, raw)))


title(f"OpenAI Agents SDK agent {wallet.address}, tools: {', '.join(tools)}")
run("sapper_check_contract", {"contract": WATCHED, "chain_id": chain_id})
run("sapper_check_contract", {"contract": OWN, "chain_id": chain_id})
started = run("sapper_scan_contract", {"contract": OWN, "rules": [{**reserve_rule(OWN), "severity": None}]})
if "order" not in started:
    sys.exit(1)
order = started["order"]
until(lambda: run("sapper_scan_result", {"order": order}), lambda r: r.get("done") and (r.get("report_ready") or not r.get("found")))
report(client.open_report(order, wallet))
