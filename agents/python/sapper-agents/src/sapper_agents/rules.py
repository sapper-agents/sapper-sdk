"""Typed invariants for tool schemas. A model fills these in; `text.clean_rules` turns them into the API's shape."""

from __future__ import annotations

from typing import Literal, Optional, Union

from pydantic import BaseModel, ConfigDict, Field


class Call(BaseModel):
    model_config = ConfigDict(extra="forbid")
    target: str = Field(description="Contract to read")
    fn: str = Field(description="View function returning one value, for example 'totalAssets() view returns (uint256)'")
    args: list[str] = Field(default_factory=list)


class CallOperand(BaseModel):
    model_config = ConfigDict(extra="forbid")
    call: Call


class ConstOperand(BaseModel):
    model_config = ConfigDict(extra="forbid")
    const: str = Field(description="Integer as a decimal string")


Operand = Union[CallOperand, ConstOperand]


class Rule(BaseModel):
    """A property that must hold, checked on the fork before and after every attempt."""

    model_config = ConfigDict(extra="forbid")
    id: str = Field(description="Lowercase id, for example assets-floor")
    description: str
    lhs: Operand
    op: Literal["==", "!=", ">=", "<=", ">", "<"]
    rhs: Operand
    severity: Optional[Literal["Critical", "High", "Medium", "Low"]] = None
