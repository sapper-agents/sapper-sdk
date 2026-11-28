"""Tool wording and arguments shared by every Python adapter. Kept in step with @sapper-agents/client so all frameworks
read alike."""

from __future__ import annotations

import json
from dataclasses import asdict
from typing import Annotated, Any, Callable, Optional, TypeVar

from pydantic import BaseModel, BeforeValidator, ConfigDict, Field, ValidationError
from pydantic_core import PydanticCustomError

from .client import ContractStatus, SapperError, ScanOrder, ScanResult, _address, _order_id, _reading
from .rules import Rule, check_rules

T = TypeVar("T")

CHECK_CONTRACT_STATUS = (
    "Check a smart contract with Sapper before you interact with it. Returns public information only: whether Sapper watches "
    "the contract for exploitable changes, its bounty pot, how many findings were confirmed and settled, and when it was last "
    "scanned. Free, needs no wallet, and works for any contract address."
)
SCAN_CONTRACT = (
    "Buy a one-off Sapper scan of a contract this agent's wallet controls as owner, admin or default admin. Sapper attacks the "
    "contract on a private fork and seals each finding confirmed by a staked Checker's replay to this wallet's key. The wallet "
    "pays when the scan starts, at the price Sapper quotes and never above this client's limit; the answer names what was paid. "
    "If the payment needs a token approval first, the tool returns that transaction and charges nothing, unless the wallet's "
    "owner allowed the tool to send it. Only call this for contracts this wallet deployed or administers. For any other contract "
    "use the status check instead: Sapper refuses scans from wallets that do not control the target. Returns an order id to "
    "follow with the scan result tool."
)
GET_SCAN_RESULT = (
    "Follow a one-off Sapper scan by its order id. Returns its progress and, once done, whether a finding was confirmed and its "
    "severity. Finding details stay in the sealed report, which only the wallet that paid can open. Free."
)

ARG_CONTRACT = "The contract address, 0x followed by 40 hex characters."
ARG_CHAIN_ID = "Chain id of the contract. Defaults to the chain Sapper settles on."
ARG_RULES = "Optional invariants to test, for example that the vault's assets never fall below a floor. Leave out to test for any account draining value."
ARG_ORDER = "The order id returned when the scan started."
ARG_SCAN_TIME = "Pay with the scan time this wallet's $SAPR has built up, instead of a transfer. Leave out to pay on Sapper's offer."


def status_text(s: ContractStatus) -> str:
    where = f"{s.address} on {s.chain}"
    if not s.watched:
        return f"Sapper does not watch {where}. Its owner has not opted it in, so it has no Sapper bounty pot or findings record."
    since = f" since block {s.watched_since}" if s.watched_since else ""
    paused = ". Its owner has paused scanning" if s.state == "paused" else ""
    lines = [f"Sapper watches {where}{since}{paused}."]
    if s.pot:
        t = s.pot["table"]
        lines.append(f"Bounty pot: {s.pot['available']} available, {s.pot['locked']} locked, {s.pot['paid']} paid. Per confirmed finding: Critical {t['Critical']}, High {t['High']}, Medium {t['Medium']}, Low {t['Low']}.")
    else:
        lines.append("No bounty pot is funded.")
    lines.append(f"Confirmed findings: {s.findings['confirmed']}, of which {s.findings['settled']} settled.")
    lines.append("A scan is running now." if s.scanning else f"Last scan finished {s.last_scan_at}." if s.last_scan_at else "No scan has finished yet.")
    return " ".join(lines)


def order_text(o: ScanOrder) -> str:
    tx = f" in {o.payment_tx}" if o.payment_tx else ""
    return f"Scan started for {o.target}. Paid {o.paid}{tx}. Order {o.order}. Follow it with the scan result tool; scans usually finish within minutes."


def result_text(r: ScanResult) -> str:
    if not r.done:
        return f"Order {r.order}: {r.stage}."
    sealed = "The report is sealed to the buying wallet's key" if r.report_ready else "The report is being sealed"
    if r.advisory:
        return f"Order {r.order}: Sapper reported a {r.severity or 'rated'} advisory for {r.target}. It runs through HyperCore, which a fork cannot reproduce, so no replay confirmed it. {sealed}; only that wallet can open it."
    if r.found:
        return f"Order {r.order}: Sapper confirmed a {r.severity or 'rated'} finding in {r.target}. {sealed}; only that wallet can open it."
    return f"Order {r.order}: {r.stage} for {r.target}. This does not prove the contract is free of bugs."


def status_output(s: ContractStatus) -> dict[str, Any]:
    return {"summary": status_text(s), **asdict(s)}


def order_output(o: ScanOrder) -> dict[str, Any]:
    return {"summary": order_text(o), **asdict(o)}


def result_output(r: ScanResult) -> dict[str, Any]:
    """Never carries finding detail: that is in the sealed report."""
    keep = ("order", "status", "done", "found", "advisory", "severity", "report_ready", "target", "payment_tx")
    return {"summary": result_text(r), **{k: v for k, v in asdict(r).items() if k in keep}}


def error_text(err: SapperError) -> str:
    return f"Sapper: {err}"


def _checked(check: Callable[[Any], Any]) -> BeforeValidator:
    """Runs the client's own check before the schema's, so a tool refuses an argument in the client's words."""

    def run(value: Any) -> Any:
        try:
            check(value)
        except SapperError as err:
            raise PydanticCustomError("sapper", str(err)) from None
        return value

    return BeforeValidator(run)


Contract = Annotated[str, Field(description=ARG_CONTRACT, pattern=r"^0x[0-9a-fA-F]{40}$"), _checked(_address)]
ChainId = Annotated[Optional[int], Field(description=ARG_CHAIN_ID)]
Order = Annotated[str, Field(description=ARG_ORDER), _checked(_order_id)]
Rules = Annotated[Optional[list[Rule]], Field(description=ARG_RULES), _checked(check_rules)]
ScanTime = Annotated[Optional[bool], Field(description=ARG_SCAN_TIME)]


class CheckContractArgs(BaseModel):
    model_config = ConfigDict(extra="forbid")
    contract: Contract
    chain_id: ChainId = None


class ScanContractArgs(BaseModel):
    model_config = ConfigDict(extra="forbid")
    contract: Contract
    rules: Rules = None
    scan_time: ScanTime = None


class ScanResultArgs(BaseModel):
    model_config = ConfigDict(extra="forbid")
    order: Order


def _problem(error: Any) -> str:
    where = ".".join(str(part) for part in error["loc"])
    kind = error["type"]
    if kind == "sapper":
        return str(error["msg"])
    if kind == "json_invalid":
        return "The arguments are not valid JSON."
    if not where:
        return "The arguments are not a JSON object."
    if kind == "missing":
        return f"{where} is missing."
    if kind == "extra_forbidden":
        return f"{where} is not an argument of this tool."
    return f"{where}: {error['msg']}."


def input_error_text(err: ValidationError) -> str:
    """What a tool hands the model when its arguments do not fit the tool's schema."""
    said: list[str] = []
    for error in err.errors():
        if (text := _problem(error)) not in said:
            said.append(text)
    return "Sapper: " + " ".join(said)


def tool_result(call: Callable[[], T], output: Callable[[T], dict[str, Any]]) -> str:
    """What a tool hands the model: the call's output as JSON, or Sapper's refusal in words."""
    try:
        value = call()
        with _reading("answer"):
            return json.dumps(output(value))
    except SapperError as err:
        return error_text(err)
