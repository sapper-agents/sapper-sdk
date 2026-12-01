"""Sapper as OpenAI Agents SDK function tools; install the openai-agents extra documented in the package README."""

from __future__ import annotations

import asyncio
from typing import Any, Callable, Optional

from agents import FunctionTool, ModelBehaviorError, RunContextWrapper, default_tool_error_function, function_tool
from pydantic import BaseModel, ValidationError

from .client import SapperClient, Signer, check_signer
from .text import (
    CHECK_CONTRACT_STATUS,
    GET_SCAN_RESULT,
    SCAN_CONTRACT,
    ChainId,
    CheckContractArgs,
    Contract,
    Order,
    Rules,
    ScanContractArgs,
    ScanResultArgs,
    ScanTime,
    input_error_text,
    order_output,
    result_output,
    status_output,
    tool_result,
)


async def _run(call: Callable[[], Any], output: Callable[[Any], dict[str, Any]]) -> str:
    return await asyncio.to_thread(tool_result, call, output)


def _explain(args: type[BaseModel]) -> Callable[[RunContextWrapper[Any], Exception], str]:
    """The SDK refuses arguments that do not fit a tool's schema before the tool runs, and by default keeps the reason
    from the model. This reads the arguments again with the same checks, so the model learns what to fix."""

    def explain(ctx: RunContextWrapper[Any], error: Exception) -> str:
        raw = getattr(ctx, "tool_arguments", None)
        if isinstance(error, ModelBehaviorError) and isinstance(raw, str):
            try:
                args.model_validate_json(raw or "{}")
            except ValidationError as err:
                return input_error_text(err)
        return default_tool_error_function(ctx, error)

    return explain


def sapper_tools(client: Optional[SapperClient] = None, signer: Optional[Signer] = None, approve: bool = False) -> list[FunctionTool]:
    """Without a signer the agent gets the free tools only; pass the wallet that controls your contracts to add the paid scan.

    `approve=True` lets the scan tool send the one Permit2 approval a lane may need, for the exact amount."""
    sapper = client or SapperClient()
    wallet = None if signer is None else check_signer(signer)

    @function_tool(name_override="sapper_check_contract", description_override=CHECK_CONTRACT_STATUS, use_docstring_info=False, failure_error_function=_explain(CheckContractArgs))
    async def check_contract(contract: Contract, chain_id: ChainId = None) -> str:
        return await _run(lambda: sapper.status(contract, chain_id), status_output)

    @function_tool(name_override="sapper_scan_result", description_override=GET_SCAN_RESULT, use_docstring_info=False, failure_error_function=_explain(ScanResultArgs))
    async def scan_result(order: Order) -> str:
        return await _run(lambda: sapper.scan_result(order), result_output)

    tools = [check_contract, scan_result]
    if wallet is None:
        return tools

    @function_tool(name_override="sapper_scan_contract", description_override=SCAN_CONTRACT, use_docstring_info=False, failure_error_function=_explain(ScanContractArgs))
    async def scan_contract(contract: Contract, rules: Rules = None, scan_time: ScanTime = None) -> str:
        return await _run(lambda: sapper.scan(contract, wallet, rules=rules, pay="scan-time" if scan_time else "x402", approve=approve), order_output)

    return [*tools, scan_contract]
