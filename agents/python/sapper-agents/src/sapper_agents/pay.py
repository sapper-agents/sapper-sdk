"""Paying for a one-off scan from Sapper's x402 offer with a local EVM key.

A port of the TypeScript client's payment code (the GitHub Action's ``src/pay.ts``): an EIP-3009 authorization on Base
or on the settlement chain's own lane, or a Permit2 witness transfer to the x402 proxy for USDC and $SAPR on Elysium.
Solana lanes need a Solana wallet and are skipped.
"""

from __future__ import annotations

import base64
import json
import os
import time
from typing import Any, Callable, Literal

from eth_utils import to_checksum_address

PERMIT2 = "0x000000000022D473030F116dDEE9F6B43aC78BA3"
X402_PERMIT2_PROXY = "0x402085c248EeA27D92E8b30b2C58ed07f9E20001"
BASE = "eip155:8453"

LaneKind = Literal["base", "elysium", "sapr", "home"]
LANE_KINDS: tuple[str, ...] = ("base", "elysium", "sapr", "home")
#: The chain each lane pays on. The home lane pays on the chain Sapper settles on, read from the API.
LANE_CHAINS = {"base": 8453, "elysium": 99901, "sapr": 99901}
#: The longest a signed payment stays valid, whatever the offer asks for.
MAX_VALIDITY_SECONDS = 900
APPROVE_SELECTOR = "0x095ea7b3"

EIP3009_TYPES = {
    "TransferWithAuthorization": [
        {"name": "from", "type": "address"},
        {"name": "to", "type": "address"},
        {"name": "value", "type": "uint256"},
        {"name": "validAfter", "type": "uint256"},
        {"name": "validBefore", "type": "uint256"},
        {"name": "nonce", "type": "bytes32"},
    ]
}

PERMIT2_TYPES = {
    "PermitWitnessTransferFrom": [
        {"name": "permitted", "type": "TokenPermissions"},
        {"name": "spender", "type": "address"},
        {"name": "nonce", "type": "uint256"},
        {"name": "deadline", "type": "uint256"},
        {"name": "witness", "type": "Witness"},
    ],
    "TokenPermissions": [
        {"name": "token", "type": "address"},
        {"name": "amount", "type": "uint256"},
    ],
    "Witness": [
        {"name": "to", "type": "address"},
        {"name": "validAfter", "type": "uint256"},
    ],
}

_SYMBOLS = {"Global Dollar": "USDG", "USD Coin": "USDC", "USDC": "USDC"}


def _quote(lane: dict[str, Any]) -> dict[str, Any] | None:
    return (lane.get("extra") or {}).get("quote")


def kind_of(lane: dict[str, Any]) -> str | None:
    if lane.get("scheme") != "exact" or not str(lane.get("network", "")).startswith("eip155:"):
        return None
    if (lane.get("extra") or {}).get("assetTransferMethod") == "permit2":
        return "sapr" if _quote(lane) else "elysium"
    return "base" if lane["network"] == BASE else "home"


def chain_id_of(lane: dict[str, Any]) -> int:
    return int(lane["network"].split(":")[1])


def read_offer(header: str | None, body: dict[str, Any] | None) -> dict[str, Any]:
    """The offer as PAYMENT-REQUIRED carries it, or the v1 body's list when Sapper sends no v2 offer."""
    if header:
        return json.loads(base64.b64decode(header).decode("utf-8"))
    body = body or {}
    accepts = []
    for lane in body.get("accepts") or []:
        lane = {k: v for k, v in lane.items() if k != "resource"}
        lane["amount"] = lane.pop("maxAmountRequired", lane.get("amount"))
        accepts.append(lane)
    offer: dict[str, Any] = {"x402Version": 1, "accepts": accepts}
    if body.get("error"):
        offer["error"] = str(body["error"])
    return offer


def pick_lane(offer: dict[str, Any], wanted: str | None = None) -> dict[str, Any]:
    """The lane asked for, or else the first of the offer a key can pay, in the offer's order. $SAPR is paid only when
    asked for by name, because its dollar value comes from Sapper's own quote."""
    signable = [lane for lane in offer.get("accepts") or [] if kind_of(lane)]
    if wanted:
        lane = next((option for option in signable if kind_of(option) == wanted), None)
    else:
        lane = next((option for option in signable if kind_of(option) != "sapr"), None)
    if lane:
        return lane
    have = ", ".join(kind_of(option) or "" for option in signable) or "none"
    if wanted:
        raise ValueError(f"The {wanted} lane is not in Sapper's offer right now. Lanes a payment key can pay: {have}.")
    if signable:
        raise ValueError('Only $SAPR is on offer right now, and it is paid only when asked for: pass lane="sapr".')
    raise ValueError("No lane in Sapper's offer is one a payment key can pay.")


def cost_of(lane: dict[str, Any]) -> int:
    """A lane's price in micro-dollars: its amount for USDC and USDG (six decimals), the quote's value for $SAPR."""
    quote = _quote(lane)
    return int(quote["charged"] if quote else lane["amount"])


def _units(amount: int, decimals: int) -> str:
    whole, rest = divmod(amount, 10**decimals)
    frac = str(rest).rjust(decimals, "0")[:6].rstrip("0")
    return f"{whole:,}{f'.{frac}' if frac else ''}"


def lane_text(lane: dict[str, Any], chain_name: Callable[[int], str]) -> str:
    """'25 USDC on Elysium', '5,387,566.98 $SAPR on Elysium (20 USDC of value)', in the chain names the API gave."""
    where = chain_name(chain_id_of(lane))
    quote = _quote(lane)
    if quote:
        return f"{_units(int(lane['amount']), int(quote.get('decimals', 18)))} $SAPR on {where} ({_units(int(quote['charged']), 6)} USDC of value)"
    extra = lane.get("extra") or {}
    symbol = _SYMBOLS.get(str(extra.get("name", "")), "USDC" if extra.get("assetTransferMethod") == "permit2" else str(extra.get("name", "USDC")))
    return f"{_units(int(lane['amount']), 6)} {symbol} on {where}"


def approval(lane: dict[str, Any]) -> dict[str, Any]:
    """The one transaction a Permit2 lane may need first: approve(Permit2, the lane's amount) on the lane's token."""
    data = APPROVE_SELECTOR + PERMIT2[2:].lower().rjust(64, "0") + format(int(lane["amount"]), "064x")
    return {"chainId": chain_id_of(lane), "to": to_checksum_address(lane["asset"]), "data": data}


def _validity(lane: dict[str, Any], default: int) -> int:
    return min(int(lane.get("maxTimeoutSeconds") or default), MAX_VALIDITY_SECONDS)


def payment_typed_data(account: str, lane: dict[str, Any], now: int | None = None) -> tuple[dict[str, Any], dict[str, Any], str, dict[str, Any], dict[str, Any]]:
    """The EIP-712 domain, types, primary type and message a lane's payment signs, plus its payload without the signature."""
    now = int(time.time()) if now is None else now
    chain_id = chain_id_of(lane)
    kind = kind_of(lane)
    if kind in ("base", "home"):
        extra = lane.get("extra") or {}
        nonce = "0x" + os.urandom(32).hex()
        valid_before = now + _validity(lane, 600)
        authorization = {"from": account.lower(), "to": lane["payTo"].lower(), "value": str(lane["amount"]), "validAfter": str(now - 60), "validBefore": str(valid_before), "nonce": nonce}
        domain = {"name": str(extra.get("name")), "version": str(extra.get("version")), "chainId": chain_id, "verifyingContract": to_checksum_address(lane["asset"])}
        message = {"from": to_checksum_address(account), "to": to_checksum_address(lane["payTo"]), "value": int(lane["amount"]), "validAfter": now - 60, "validBefore": valid_before, "nonce": bytes.fromhex(nonce[2:])}
        return domain, EIP3009_TYPES, "TransferWithAuthorization", message, {"authorization": authorization}
    nonce = str(int.from_bytes(os.urandom(32), "big"))
    deadline = now + _validity(lane, 300)
    permit2_authorization = {
        "from": to_checksum_address(account),
        "permitted": {"token": to_checksum_address(lane["asset"]), "amount": str(lane["amount"])},
        "spender": X402_PERMIT2_PROXY,
        "nonce": nonce,
        "deadline": str(deadline),
        # As the stock x402 client signs it: valid from the start, until the lane's timeout or 15 minutes, if sooner.
        "witness": {"to": to_checksum_address(lane["payTo"]), "validAfter": "0"},
    }
    domain = {"name": "Permit2", "chainId": chain_id, "verifyingContract": PERMIT2}
    message = {
        "permitted": {"token": to_checksum_address(lane["asset"]), "amount": int(lane["amount"])},
        "spender": X402_PERMIT2_PROXY,
        "nonce": int(nonce),
        "deadline": deadline,
        "witness": {"to": to_checksum_address(lane["payTo"]), "validAfter": 0},
    }
    return domain, PERMIT2_TYPES, "PermitWitnessTransferFrom", message, {"permit2Authorization": permit2_authorization}


def _b64(value: Any) -> str:
    return base64.b64encode(json.dumps(value).encode()).decode()


def payment_headers(lane: dict[str, Any], resource: dict[str, Any] | None, payload: dict[str, Any]) -> dict[str, str]:
    """Sapper reads a v2 payment from PAYMENT-SIGNATURE, and one on its settlement chain's own lane in the v1 form from X-PAYMENT."""
    if kind_of(lane) == "home":
        return {"x-payment": _b64({"x402Version": 1, "scheme": "exact", "network": lane["network"], "payload": payload})}
    return {"payment-signature": _b64({"x402Version": 2, **({"resource": resource} if resource else {}), "accepted": lane, "payload": payload})}
