"""Sapper tools for LangChain. Checking a contract is free; scanning needs the wallet that controls it."""

from __future__ import annotations

from typing import Any, Callable, Optional, Union

from langchain_core.callbacks import CallbackManagerForToolRun
from langchain_core.tools import BaseTool, BaseToolkit
from pydantic import BaseModel, ConfigDict, Field, field_validator
from sapper_agents import SapperClient
from sapper_agents.client import check_signer
from sapper_agents.text import (
    CHECK_CONTRACT_STATUS,
    GET_SCAN_RESULT,
    SCAN_CONTRACT,
    CheckContractArgs,
    ScanContractArgs,
    ScanResultArgs,
    input_error_text,
    order_output,
    result_output,
    status_output,
    tool_result,
)

# Arguments that do not fit the schema come back as text that starts with "Sapper: ", as every refusal does.
ValidationHandler = Union[bool, str, Callable[..., str], None]


class SapperCheckContractTool(BaseTool):
    """Public watch status of any contract: watched or not, bounty pot, confirmed findings, last scan."""

    model_config = ConfigDict(arbitrary_types_allowed=True)
    name: str = "sapper_check_contract"
    description: str = CHECK_CONTRACT_STATUS
    args_schema: type[BaseModel] = CheckContractArgs
    handle_validation_error: ValidationHandler = input_error_text
    client: SapperClient = Field(default_factory=SapperClient, exclude=True)

    def _run(self, contract: str, chain_id: Optional[int] = None, run_manager: Optional[CallbackManagerForToolRun] = None) -> str:
        return tool_result(lambda: self.client.status(contract, chain_id), status_output)


class SapperScanContractTool(BaseTool):
    """Buys a one-off scan of a contract the signer controls, at the price Sapper quotes, or with the signer's scan time."""

    model_config = ConfigDict(arbitrary_types_allowed=True)
    name: str = "sapper_scan_contract"
    description: str = SCAN_CONTRACT
    args_schema: type[BaseModel] = ScanContractArgs
    handle_validation_error: ValidationHandler = input_error_text
    client: SapperClient = Field(default_factory=SapperClient, exclude=True)
    signer: Any = Field(exclude=True, description="The wallet that controls the contracts and pays, a sapper_agents.Signer")
    approve: bool = Field(default=False, exclude=True, description="Send the one Permit2 approval a lane may need, for the exact amount")

    @field_validator("signer")
    @classmethod
    def _signer(cls, value: Any) -> Any:
        return check_signer(value)

    def _run(self, contract: str, rules: Optional[list[Any]] = None, scan_time: Optional[bool] = None, run_manager: Optional[CallbackManagerForToolRun] = None) -> str:
        return tool_result(lambda: self.client.scan(contract, self.signer, rules=rules, pay="scan-time" if scan_time else "x402", approve=self.approve), order_output)


class SapperScanResultTool(BaseTool):
    """Progress of a one-off scan; once done, found or not and the severity. No finding detail."""

    model_config = ConfigDict(arbitrary_types_allowed=True)
    name: str = "sapper_scan_result"
    description: str = GET_SCAN_RESULT
    args_schema: type[BaseModel] = ScanResultArgs
    handle_validation_error: ValidationHandler = input_error_text
    client: SapperClient = Field(default_factory=SapperClient, exclude=True)

    def _run(self, order: str, run_manager: Optional[CallbackManagerForToolRun] = None) -> str:
        return tool_result(lambda: self.client.scan_result(order), result_output)


class SapperToolkit(BaseToolkit):
    """All Sapper tools. Without a signer the agent gets the free tools only.

    Takes `client`, `signer` and `approve`. The price limit and the lane are settings of the client:
    `SapperToolkit(client=SapperClient(max_price=..., lane=...), signer=wallet)`."""

    model_config = ConfigDict(arbitrary_types_allowed=True)
    client: SapperClient = Field(default_factory=SapperClient)
    signer: Optional[Any] = Field(default=None, description="A sapper_agents.Signer; adds the paid scan tool")
    approve: bool = Field(default=False, description="Let the scan tool send the one Permit2 approval a lane may need")

    def __init__(self, **kwargs: Any) -> None:
        unknown = [repr(k) for k in kwargs if k not in type(self).model_fields]
        if unknown:
            raise TypeError(
                f"SapperToolkit() got an unexpected keyword argument{'s' if len(unknown) > 1 else ''} {', '.join(unknown)}. It takes client, signer and approve; "
                "max_price and lane are SapperClient settings: SapperToolkit(client=SapperClient(max_price=..., lane=...), signer=wallet)."
            )
        super().__init__(**kwargs)

    @field_validator("signer")
    @classmethod
    def _signer(cls, value: Any) -> Any:
        return None if value is None else check_signer(value)

    def get_tools(self) -> list[BaseTool]:
        tools: list[BaseTool] = [SapperCheckContractTool(client=self.client), SapperScanResultTool(client=self.client)]
        if self.signer is not None:
            tools.append(SapperScanContractTool(client=self.client, signer=self.signer, approve=self.approve))
        return tools
