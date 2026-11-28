"""A stand-in for Sapper's public API that checks payments and signatures the way the real door does.

Sapper's own API tests run the TypeScript client against the real door; this fake follows the same answers: /chains, /scan/challenge, a 402 with PAYMENT-REQUIRED on an Elysium home, a 412 with the Permit2
approval, a 202, and /scan/:id with no finding detail.
"""

from __future__ import annotations

import base64
import json
import os
import re
import uuid
from typing import Any

import httpx
from eth_account import Account
from eth_account.messages import encode_defunct, encode_typed_data
from eth_utils import to_checksum_address
from nacl.public import PublicKey, SealedBox

from sapper_agents.pay import EIP3009_TYPES, PERMIT2, PERMIT2_TYPES, X402_PERMIT2_PROXY

PRICE = 25_000_000
TREASURY = "0x000000000000000000000000000000000000bEEF"
BASE_PAYEE = "0x000000000000000000000000000000000000ba5e"
ASSET = "0x00000000000000000000000000000000000Ca5A0"
USDC_BASE = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913"
SAPR = "0x00000000000000000000000000000000000005a9"
SAPR_AMOUNT = "5000000000000000000000000"


def _b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def _b64(value: Any) -> str:
    return base64.b64encode(json.dumps(value).encode()).decode()


def _message(target: str, chain_id: int, challenge: str) -> str:
    return f"Sapper one-off scan\nTarget: {target.lower()}\nChain: {chain_id}\nChallenge: {challenge}"


def approval(token: str, amount: int) -> dict[str, Any]:
    """The approval the door asks for: approve(Permit2, amount) on the token, encoded as viem encodes it."""
    data = "0x095ea7b3" + PERMIT2[2:].lower().rjust(64, "0") + format(amount, "064x")
    return {"to": to_checksum_address(token), "data": data, "spender": PERMIT2}


def _recover(domain: dict[str, Any], types: dict[str, Any], primary: str, message: dict[str, Any], signature: str) -> str:
    fields = [("name", "string"), ("version", "string"), ("chainId", "uint256"), ("verifyingContract", "address")]
    full = {"types": {"EIP712Domain": [{"name": k, "type": t} for k, t in fields if k in domain], **types}, "primaryType": primary, "domain": domain, "message": message}
    return Account.recover_message(encode_typed_data(full_message=full), signature=signature)


class FakeApi:
    def __init__(
        self,
        chain_id: int = 4663,
        price: int = PRICE,
        controllers: dict[str, str] | None = None,
        watched: list[str] | None = None,
        approved: list[str] | None = None,
        scan_time: dict[str, int] | None = None,
        expire_first_quote: bool = False,
        answers: dict[str, httpx.Response] | None = None,
    ):
        """`answers` replaces the answer to every path that fully matches one of its patterns."""
        self.chain_id, self.price = chain_id, price
        self.elysium = chain_id == 99901
        self.controllers = {k.lower(): v.lower() for k, v in (controllers or {}).items()}
        self.watched = [w.lower() for w in watched or []]
        self.approved = {a.lower() for a in approved or []}
        self.scan_time = {k.lower(): v for k, v in (scan_time or {}).items()}
        self.expire = expire_first_quote
        self.answers = answers or {}
        self.orders: dict[str, dict[str, Any]] = {}
        self.challenges: dict[str, dict[str, Any]] = {}
        self.calls: list[dict[str, Any]] = []
        self.quotes = 0
        self.home_lane = {"scheme": "exact", "network": "eip155:4663", "maxAmountRequired": str(price), "resource": "/scan", "description": "One-off Sapper scan", "mimeType": "application/json", "payTo": TREASURY.lower(), "maxTimeoutSeconds": 600, "asset": ASSET.lower(), "extra": {"name": "Global Dollar", "version": "1"}}

    def client(self) -> httpx.Client:
        return httpx.Client(transport=httpx.MockTransport(self.handle))

    def v2(self) -> dict[str, Any]:
        self.quotes += 1
        quote = {"id": f"q-{self.quotes}", "charged": "20000000", "amount": SAPR_AMOUNT, "decimals": 18, "discountBps": 2000}
        return {
            "x402Version": 2,
            "resource": {"url": "https://api.test/scan", "description": "One-off Sapper scan", "mimeType": "application/json"},
            "accepts": [
                {"scheme": "exact", "network": "eip155:8453", "amount": str(self.price), "asset": to_checksum_address(USDC_BASE), "payTo": to_checksum_address(BASE_PAYEE), "maxTimeoutSeconds": 600, "extra": {"name": "USD Coin", "version": "2"}},
                {"scheme": "exact", "network": "eip155:99901", "amount": str(self.price), "asset": to_checksum_address(ASSET), "payTo": to_checksum_address(TREASURY), "maxTimeoutSeconds": 300, "extra": {"assetTransferMethod": "permit2", "name": "USDC", "version": "1"}},
                {"scheme": "exact", "network": "eip155:99901", "amount": SAPR_AMOUNT, "asset": to_checksum_address(SAPR), "payTo": to_checksum_address(TREASURY), "maxTimeoutSeconds": 300, "extra": {"assetTransferMethod": "permit2", "quote": quote}},
                {"scheme": "exact", "network": "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", "amount": str(self.price), "asset": "EPjFWdd5AufqSSqeM2qJxwqv9ZTLVpbjq9uNnTXu9WBQ", "payTo": "F9s4v4sCurY7QbMNkqC26TmSQ1D6cCVbwsmkJoB68kgM", "maxTimeoutSeconds": 600, "extra": {"feePayer": "F9s4v4sCurY7QbMNkqC26TmSQ1D6cCVbwsmkJoB68kgM"}},
            ],
        }

    def unpaid(self, error: str | None = None) -> dict[str, Any]:
        return {"x402Version": 1, "error": error or "Payment required for a one-off scan.", "accepts": [] if self.elysium else [self.home_lane]}

    def refuse(self, error: str | None = None) -> httpx.Response:
        headers = {"PAYMENT-REQUIRED": _b64({**self.v2(), **({"error": error} if error else {})})} if self.elysium else {}
        return httpx.Response(402, json=self.unpaid(error), headers=headers)

    def paid(self, headers: httpx.Headers) -> str | httpx.Response:
        v1, signed = headers.get("x-payment"), headers.get("payment-signature")
        if not v1 and not signed:
            return self.refuse()
        if v1:
            if self.elysium:
                return self.refuse("The X-PAYMENT header is not a valid x402 exact payment.")
            p = json.loads(base64.b64decode(v1))
            a = p["payload"]["authorization"]
            if a["to"].lower() != TREASURY.lower() or int(a["value"]) < self.price:
                return self.refuse("The payment is addressed to the wrong account.")
            message = {"from": a["from"], "to": a["to"], "value": int(a["value"]), "validAfter": int(a["validAfter"]), "validBefore": int(a["validBefore"]), "nonce": bytes.fromhex(a["nonce"][2:])}
            domain = {"name": "Global Dollar", "version": "1", "chainId": self.chain_id, "verifyingContract": ASSET}
            ok = _recover(domain, EIP3009_TYPES, "TransferWithAuthorization", message, p["payload"]["signature"]).lower() == a["from"].lower()
            return a["from"] if ok else self.refuse("The payment signature does not match the payer.")
        p = json.loads(base64.b64decode(signed))
        lane = p["accepted"]
        if lane["network"] == "eip155:8453":
            a = p["payload"]["authorization"]
            message = {"from": a["from"], "to": a["to"], "value": int(a["value"]), "validAfter": int(a["validAfter"]), "validBefore": int(a["validBefore"]), "nonce": bytes.fromhex(a["nonce"][2:])}
            domain = {"name": "USD Coin", "version": "2", "chainId": 8453, "verifyingContract": to_checksum_address(USDC_BASE)}
            ok = _recover(domain, EIP3009_TYPES, "TransferWithAuthorization", message, p["payload"]["signature"]).lower() == a["from"].lower()
            return a["from"] if ok and a["to"].lower() == BASE_PAYEE.lower() else self.refuse("The payment signature does not match the payer.")
        a = p["payload"]["permit2Authorization"]
        message = {
            "permitted": {"token": a["permitted"]["token"], "amount": int(a["permitted"]["amount"])},
            "spender": X402_PERMIT2_PROXY,
            "nonce": int(a["nonce"]),
            "deadline": int(a["deadline"]),
            "witness": {"to": a["witness"]["to"], "validAfter": int(a["witness"]["validAfter"])},
        }
        ok = _recover({"name": "Permit2", "chainId": 99901, "verifyingContract": PERMIT2}, PERMIT2_TYPES, "PermitWitnessTransferFrom", message, p["payload"]["signature"]).lower() == a["from"].lower()
        if not ok or a["spender"] != X402_PERMIT2_PROXY or a["witness"]["to"].lower() != TREASURY.lower():
            return self.refuse("The Permit2 signature does not match the payer.")
        if (lane.get("extra") or {}).get("quote") and self.expire:
            self.expire = False
            return self.refuse("This $SAPR quote has expired. Nothing was charged. Pay again from this offer.")
        if a["from"].lower() not in self.approved:
            return httpx.Response(412, json={"error": "Approve Permit2 to move your USDC, then pay again.", "code": "permit2_allowance_required", "approve": approval(a["permitted"]["token"], int(a["permitted"]["amount"]))})
        return a["from"]

    def handle(self, request: httpx.Request) -> httpx.Response:
        path, method = request.url.path, request.method
        body = json.loads(request.content) if request.content else None
        self.calls.append({"method": method, "path": path, "headers": dict(request.headers), "body": body})
        fixed = next((answer for pattern, answer in self.answers.items() if re.fullmatch(pattern, path)), None)
        if fixed is not None:
            return fixed
        if method == "GET" and path == "/chains":
            return httpx.Response(200, json={"settlement": self.chain_id, "chains": [{"id": self.chain_id, "name": "Elysium" if self.elysium else "Robinhood Chain", "settlement": True}]})
        if method == "GET" and (m := re.fullmatch(r"/contracts/(\d+)/(0x[0-9a-fA-F]{40})", path)):
            address = m[2].lower()
            asset = "USDC" if self.elysium else "USDG"
            base = {"address": address, "chainId": int(m[1]), "chain": "Elysium" if int(m[1]) == 99901 else "Robinhood Chain"}
            if address not in self.watched:
                return httpx.Response(200, json={**base, "state": "not-watched", "watched": False, "watchedSince": None, "pot": None, "findings": {"confirmed": 0, "settled": 0}, "lastScanAt": None, "scanning": False})
            pot = {"available": f"15,000 {asset}", "locked": f"10,000 {asset}", "paid": f"0 {asset}", "table": {"Critical": f"10,000 {asset}", "High": f"2,500 {asset}", "Medium": f"500 {asset}", "Low": f"0 {asset}"}}
            return httpx.Response(200, json={**base, "state": "watched", "watched": True, "watchedSince": 117_900_000, "pot": pot, "findings": {"confirmed": 1, "settled": 0}, "lastScanAt": "2026-11-27T10:00:00.000Z", "scanning": False})
        if method == "GET" and path == "/scan/quote":
            return httpx.Response(200, json={**self.unpaid(), "chainId": self.chain_id, **({"paymentRequired": self.v2()} if self.elysium else {})})
        if method == "GET" and path == "/scan/challenge":
            target = request.url.params.get("target", "").lower()
            if int(request.url.params.get("chain", 0)) != self.chain_id:
                return httpx.Response(400, json={"error": f"One-off scans cover contracts on chain {self.chain_id}."})
            challenge = "0x" + os.urandom(32).hex()
            self.challenges[challenge] = {"target": target, "used": False}
            return httpx.Response(200, json={"challenge": challenge, "target": target, "chainId": self.chain_id, "message": _message(target, self.chain_id, challenge)})
        if method == "POST" and path == "/scan":
            issued = self.challenges.get(body.get("challenge"))
            if not issued or issued["target"] != body["target"]:
                return httpx.Response(400, json={"error": "This challenge was not issued for this contract. Get one from /scan/challenge."})
            if issued["used"]:
                return httpx.Response(409, json={"error": "This challenge was already used. Get a new one from /scan/challenge."})
            signer = Account.recover_message(encode_defunct(text=_message(body["target"], self.chain_id, body["challenge"])), signature=body["controlSignature"])
            if signer.lower() != body["controller"].lower():
                return httpx.Response(400, json={"error": "The control signature does not match the controller."})
            if self.controllers.get(body["target"].lower()) != body["controller"].lower():
                return httpx.Response(403, json={"error": "The controller is not the owner, admin or default admin of the target."})
            tx = None
            if request.headers.get("sapper-payment") == "scan-time":
                left = self.scan_time.get(body["controller"].lower(), 0)
                if left < 1:
                    return httpx.Response(402, json={"error": f"{to_checksum_address(body['controller'])} has {left} scans of scan time; a one-off scan takes 1.", "scans": left})
                self.scan_time[body["controller"].lower()] = left - 1
            else:
                payment = self.paid(request.headers)
                if isinstance(payment, httpx.Response):
                    return payment
                tx = "0x" + "ab" * 32
            issued["used"] = True
            oid = str(uuid.uuid4())
            self.orders[oid] = {"id": oid, "target": body["target"], "status": "queued", "severity": None, "sealedTo": body["disclosureKey"], "disclosure": None, "paymentTx": tx}
            return httpx.Response(202, json={"order": oid, "status": "queued", "forkBlock": 120, "poll": f"/scan/{oid}"})
        if method == "GET" and (m := re.fullmatch(r"/scan/([0-9a-f-]{36})", path)):
            o = self.orders.get(m[1])
            if not o:
                return httpx.Response(404, json={"error": "Scan order not found."})
            finding = {"id": "0xf1", "severity": o["severity"], "status": "confirmed"} if o["severity"] else None
            return httpx.Response(200, json={"order": o["id"], "status": o["status"], "target": o["target"], "paymentTx": o["paymentTx"], "scan": {"status": "queued", "forkBlock": 120, "finishedAt": None}, "finding": finding, "sealedTo": o["sealedTo"], "disclosure": o["disclosure"]})
        return httpx.Response(404, json={"error": "Not found"})

    def confirm(self, order: str, severity: str = "Critical", status: str = "finding") -> None:
        """Moves an order to a confirmed finding (or an advisory) and seals a report to the buyer's key, as the Payer does."""
        o = self.orders[order]
        report = {"order": order, "findingId": "0xf1", "title": "Withdraw lost its owner check", "summary": "Any account can drain the vault.", "severity": severity, "target": o["target"], "chainId": self.chain_id, "reproduction": "forge test"}
        key = PublicKey(base64.urlsafe_b64decode(o["sealedTo"] + "=" * (-len(o["sealedTo"]) % 4)))
        o.update(status=status, severity=severity, disclosure=_b64url(SealedBox(key).encrypt(json.dumps(report).encode())))
