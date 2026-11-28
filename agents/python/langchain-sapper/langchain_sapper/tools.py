"""Sapper tools for LangChain. Checking a contract is free; scanning needs the wallet that controls it."""

from __future__ import annotations

import json
from typing import Any, Callable, Optional

from langchain_core.callbacks import CallbackManagerForToolRun
from langchain_core.tools import BaseTool, BaseToolkit
from pydantic import BaseModel, ConfigDict, Field
from sapper_agents import Rule, SapperClient, SapperError
from sapper_agents.text import (
    ARG_CHAIN_ID,
    ARG_CONTRACT,
    ARG_ORDER,
    ARG_RULES,
    ARG_SCAN_TIME,
    CHECK_CONTRACT_STATUS,
    GET_SCAN_RESULT,
    SCAN_CONTRACT,
    clean_rules,
    error_text,
    order_output,
    result_output,
    status_output,
)

_ADDRESS = r"^0x[0-9a-fA-F]{40}$"


def _run(fn: Callable[[], dict[str, Any]]) -> str:
    try:
        return json.dumps(fn())
    except SapperError as err:
        return error_text(err)


class CheckContractInput(BaseModel):
    contract: str = Field(description=ARG_CONTRACT, pattern=_ADDRESS)
    chain_id: Optional[int] = Field(default=None, description=ARG_CHAIN_ID)


class ScanContractInput(BaseModel):
    contract: str = Field(description=ARG_CONTRACT, pattern=_ADDRESS)
    rules: Optional[list[Rule]] = Field(default=None, description=ARG_RULES)
    scan_time: Optional[bool] = Field(default=None, description=ARG_SCAN_TIME)


class ScanResultInput(BaseModel):
    order: str = Field(description=ARG_ORDER)


class SapperCheckContractTool(BaseTool):
    """Public watch status of any contract: watched or not, bounty pot, confirmed findings, last scan."""

    model_config = ConfigDict(arbitrary_types_allowed=True)
    name: str = "sapper_check_contract"
    description: str = CHECK_CONTRACT_STATUS
    args_schema: type[BaseModel] = CheckContractInput
    client: SapperClient = Field(default_factory=SapperClient, exclude=True)

    def _run(self, contract: str, chain_id: Optional[int] = None, run_manager: Optional[CallbackManagerForToolRun] = None) -> str:
        return _run(lambda: status_output(self.client.status(contract, chain_id)))


class SapperScanContractTool(BaseTool):
    """Buys a one-off scan of a contract the signer controls, at the price Sapper quotes, or with the signer's scan time."""

    model_config = ConfigDict(arbitrary_types_allowed=True)
    name: str = "sapper_scan_contract"
    description: str = SCAN_CONTRACT
    args_schema: type[BaseModel] = ScanContractInput
    client: SapperClient = Field(default_factory=SapperClient, exclude=True)
    signer: Any = Field(exclude=True, description="The wallet that controls the contracts and pays, a sapper_agents.Signer")
    approve: bool = Field(default=False, exclude=True, description="Send the one Permit2 approval a lane may need, for the exact amount")

    def _run(self, contract: str, rules: Optional[list[Any]] = None, scan_time: Optional[bool] = None, run_manager: Optional[CallbackManagerForToolRun] = None) -> str:
        return _run(lambda: order_output(self.client.scan(contract, self.signer, rules=clean_rules(rules), pay="scan-time" if scan_time else "x402", approve=self.approve)))


class SapperScanResultTool(BaseTool):
    """Progress of a one-off scan; once done, found or not and the severity. No finding detail."""

    model_config = ConfigDict(arbitrary_types_allowed=True)
    name: str = "sapper_scan_result"
    description: str = GET_SCAN_RESULT
    args_schema: type[BaseModel] = ScanResultInput
    client: SapperClient = Field(default_factory=SapperClient, exclude=True)

    def _run(self, order: str, run_manager: Optional[CallbackManagerForToolRun] = None) -> str:
        return _run(lambda: result_output(self.client.scan_result(order)))


class SapperToolkit(BaseToolkit):
    """All Sapper tools. Without a signer the agent gets the free tools only."""

    model_config = ConfigDict(arbitrary_types_allowed=True)
    client: SapperClient = Field(default_factory=SapperClient)
    signer: Optional[Any] = Field(default=None, description="A sapper_agents.Signer; adds the paid scan tool")
    approve: bool = Field(default=False, description="Let the scan tool send the one Permit2 approval a lane may need")

    def get_tools(self) -> list[BaseTool]:
        tools: list[BaseTool] = [SapperCheckContractTool(client=self.client), SapperScanResultTool(client=self.client)]
        if self.signer is not None:
            tools.append(SapperScanContractTool(client=self.client, signer=self.signer, approve=self.approve))
        return tools
