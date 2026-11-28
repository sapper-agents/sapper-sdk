"""A real LangChain agent on Claude with the Sapper toolkit. Needs ANTHROPIC_API_KEY. A run costs a few cents of Claude
usage and also buys a 25 USDC scan, if the wallet can pay for one."""

from langchain.agents import create_agent
from langchain_anthropic import ChatAnthropic
from langchain_core.messages import AIMessage, ToolMessage

from demo import APPROVE, OWN, WATCHED, call, connect, reply, title
from langchain_sapper import SapperToolkit

PRICE = {"input": 4.00, "output": 20.00}  # claude-opus-5-5, USD per million tokens

client, chain_id, wallet = connect()
agent = create_agent(
    model=ChatAnthropic(model="claude-opus-5-5", max_tokens=4096),
    tools=SapperToolkit(client=client, signer=wallet, approve=APPROVE).get_tools(),
    system_prompt=(
        f"You manage a small team treasury. Your wallet is {wallet.address} on chain {chain_id}. "
        "Check any contract with Sapper before moving funds into it. A Sapper scan takes about a minute; check its result at most four times."
    ),
)

task = (
    f"We are thinking about moving funds into the vault at {WATCHED}. Check it first. "
    f"We also deployed our own vault at {OWN}; have Sapper scan it, follow the scan to the end and tell me what came back. "
    "Our vault must always hold its 12 ETH reserve: totalAssets() must stay at or above 12000000000000000000 wei. Test that as rule rule-1."
)
title(f"LangChain agent on claude-opus-5-5, wallet {wallet.address}")
print(f"user: {task}")
result = agent.invoke({"messages": [("user", task)]}, {"recursion_limit": 30})

usage = {"input": 0, "output": 0}
for m in result["messages"]:
    if isinstance(m, AIMessage):
        for tc in m.tool_calls:
            call(tc["name"], tc["args"])
        if m.usage_metadata:
            usage["input"] += m.usage_metadata["input_tokens"]
            usage["output"] += m.usage_metadata["output_tokens"]
    elif isinstance(m, ToolMessage):
        reply(m.content)
final = result["messages"][-1]
print(f"\nclaude: {final.text if hasattr(final, 'text') else final.content}")
cost = usage["input"] / 1e6 * PRICE["input"] + usage["output"] / 1e6 * PRICE["output"]
print(f"\n\x1b[2m{usage['input']:,} input and {usage['output']:,} output tokens, about ${cost:.3f}\x1b[0m")
