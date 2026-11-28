"""Sapper as OpenAI Agents SDK function tools. Install with `pip install "sapper-agents[openai-agents]"`."""

from __future__ import annotations

import asyncio
from typing import Annotated, Any, Callable, Optional

from agents import FunctionTool, function_tool
from pydantic import Field

from .client import SapperClient, Signer
from .rules import Rule
from .text import (
    ARG_CHAIN_ID,
    ARG_CONTRACT,
    ARG_ORDER,
    ARG_RULES,
    ARG_SCAN_TIME,
    CHECK_CONTRACT_STATUS,
    GET_SCAN_RESULT,
    SCAN_CONTRACT,
    clean_rules,
    order_output,
    result_output,
    status_output,
    tool_result,
)

Contract = Annotated[str, Field(description=ARG_CONTRACT, pattern=r"^0x[0-9a-fA-F]{40}$")]


async def _run(call: Callable[[], Any], output: Callable[[Any], dict[str, Any]]) -> str:
    return await asyncio.to_thread(tool_result, call, output)


def sapper_tools(client: Optional[SapperClient] = None, signer: Optional[Signer] = None, approve: bool = False) -> list[FunctionTool]:
    """Without a signer the agent gets the free tools only; pass the wallet that controls your contracts to add the paid scan.

    `approve=True` lets the scan tool send the one Permit2 approval a lane may need, for the exact amount."""
    sapper = client or SapperClient()

    @function_tool(name_override="sapper_check_contract", description_override=CHECK_CONTRACT_STATUS, use_docstring_info=False)
    async def check_contract(contract: Contract, chain_id: Annotated[Optional[int], Field(description=ARG_CHAIN_ID)] = None) -> str:
        return await _run(lambda: sapper.status(contract, chain_id), status_output)

    @function_tool(name_override="sapper_scan_result", description_override=GET_SCAN_RESULT, use_docstring_info=False)
    async def scan_result(order: Annotated[str, Field(description=ARG_ORDER)]) -> str:
        return await _run(lambda: sapper.scan_result(order), result_output)

    tools = [check_contract, scan_result]
    if signer is None:
        return tools

    @function_tool(name_override="sapper_scan_contract", description_override=SCAN_CONTRACT, use_docstring_info=False)
    async def scan_contract(
        contract: Contract,
        rules: Annotated[Optional[list[Rule]], Field(description=ARG_RULES)] = None,
        scan_time: Annotated[Optional[bool], Field(description=ARG_SCAN_TIME)] = None,
    ) -> str:
        return await _run(lambda: sapper.scan(contract, signer, rules=clean_rules(rules), pay="scan-time" if scan_time else "x402", approve=approve), order_output)

    return [*tools, scan_contract]
