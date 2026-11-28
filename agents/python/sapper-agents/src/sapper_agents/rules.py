"""Rules a scan tests, in the shape Sapper's API takes. Tool schemas use the models; `check_rules` checks what a scan sends."""

from __future__ import annotations

import re
from typing import Any, Literal, Optional, Union

from pydantic import BaseModel, ConfigDict, Field

from .errors import SapperError

MAX_RULES = 32
_ID = re.compile(r"[a-z0-9][a-z0-9-]{1,63}")
_INTEGER = re.compile(r"-?[0-9]+")
_ADDRESS = re.compile(r"0x[0-9a-fA-F]{40}")
_OPS = ("==", "!=", ">=", "<=", ">", "<")
_SEVERITIES = ("Critical", "High", "Medium", "Low")
_FIELDS = {"id", "description", "lhs", "op", "rhs", "severity"}
_OPERAND = 'a call ({"call": {"target", "fn", "args"}}) or a constant ({"const": "<integer>"})'


class Call(BaseModel):
    model_config = ConfigDict(extra="forbid")
    target: str = Field(description="Contract to read, 0x followed by 40 hex characters")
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
    id: str = Field(description="2 to 64 lowercase letters, digits or hyphens, for example assets-floor")
    description: str = Field(description="What must hold, 4 to 240 characters")
    lhs: Operand
    op: Literal["==", "!=", ">=", "<=", ">", "<"]
    rhs: Operand
    severity: Optional[Literal["Critical", "High", "Medium", "Low"]] = None


def _refuse(problem: str) -> SapperError:
    return SapperError("invalid_rules", f"{problem} Nothing was signed.")


def _operand(value: Any, where: str) -> dict[str, Any]:
    if isinstance(value, BaseModel):
        value = value.model_dump()
    if isinstance(value, dict) and set(value) == {"const"}:
        if isinstance(value["const"], str) and _INTEGER.fullmatch(value["const"]):
            return {"const": value["const"]}
        raise _refuse(f'{where}: const is an integer written as a decimal string, for example "12000000000000000000".')
    call = value.get("call") if isinstance(value, dict) and set(value) == {"call"} else None
    if not isinstance(call, dict) or not {"target", "fn"} <= set(call) <= {"target", "fn", "args"}:
        raise _refuse(f"{where} is neither {_OPERAND}.")
    if not isinstance(call["target"], str) or not _ADDRESS.fullmatch(call["target"]):
        raise _refuse(f"{where}: the call's target is not a contract address.")
    if not isinstance(call["fn"], str) or len(call["fn"]) < 10:
        raise _refuse(f"{where}: fn is the view function to call, for example 'totalAssets() view returns (uint256)'.")
    args = call.get("args") or []
    if not isinstance(args, list) or not all(isinstance(a, str) for a in args):
        raise _refuse(f"{where}: args is a list of strings.")
    return {"call": {"target": call["target"], "fn": call["fn"], "args": args}}


def _rule(value: Any, where: str) -> dict[str, Any]:
    if isinstance(value, BaseModel):
        value = value.model_dump()
    if not isinstance(value, dict):
        raise _refuse(f"{where} is a {type(value).__name__}. A rule has id, description, lhs, op, rhs and optionally severity.")
    if extra := sorted(set(value) - _FIELDS):
        raise _refuse(f"{where} has {', '.join(map(str, extra))}, which a rule does not take.")
    if missing := sorted(_FIELDS - {"severity"} - set(value)):
        raise _refuse(f"{where} has no {', '.join(missing)}.")
    if not isinstance(value["id"], str) or not _ID.fullmatch(value["id"]):
        raise _refuse(f"{where}: id is 2 to 64 lowercase letters, digits or hyphens, for example assets-floor.")
    if not isinstance(value["description"], str) or not 4 <= len(value["description"]) <= 240:
        raise _refuse(f"{where}: description is 4 to 240 characters.")
    if value["op"] not in _OPS:
        raise _refuse(f"{where}: op is one of {' '.join(_OPS)}.")
    severity = value.get("severity")
    if severity is not None and severity not in _SEVERITIES:
        raise _refuse(f"{where}: severity is Critical, High, Medium or Low, or left out.")
    rule = {"id": value["id"], "description": value["description"], "lhs": _operand(value["lhs"], f"{where}, lhs"), "op": value["op"], "rhs": _operand(value["rhs"], f"{where}, rhs")}
    return {**rule, "severity": severity} if severity else rule


def check_rules(rules: Any) -> list[dict[str, Any]]:
    """The rules as Sapper's API takes them, or SapperError naming the first problem. `Rule` objects are serialized."""
    if rules is None:
        return []
    if not isinstance(rules, (list, tuple)):
        raise _refuse(f"rules is a {type(rules).__name__}; pass a list of rules.")
    if len(rules) > MAX_RULES:
        raise _refuse(f"A scan tests at most {MAX_RULES} rules, and these are {len(rules)}.")
    return [_rule(rule, f"Rule {i}") for i, rule in enumerate(rules, 1)]
