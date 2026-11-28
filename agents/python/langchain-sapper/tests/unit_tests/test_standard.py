"""LangChain's standard tool tests, which every integration package runs."""

from langchain_tests.unit_tests import ToolsUnitTests

from langchain_sapper import SapperCheckContractTool, SapperScanResultTool

VAULT = "0x5FbDB2315678afecb367f032d93F642f64180aa3"


class TestCheckContractStandard(ToolsUnitTests):
    @property
    def tool_constructor(self):
        return SapperCheckContractTool

    @property
    def tool_constructor_params(self):
        return {}

    @property
    def tool_invoke_params_example(self):
        return {"contract": VAULT, "chain_id": 4663}


class TestScanResultStandard(ToolsUnitTests):
    @property
    def tool_constructor(self):
        return SapperScanResultTool

    @property
    def tool_constructor_params(self):
        return {}

    @property
    def tool_invoke_params_example(self):
        return {"order": "3f1c2a9e-8b7d-4c6e-9a51-2d0e7b4f6a10"}
