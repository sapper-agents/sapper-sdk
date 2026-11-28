from __future__ import annotations

import base64
import json
import os
import re
import time
from contextlib import contextmanager
from dataclasses import dataclass, field
from typing import Any, Callable, Iterator, Literal, Protocol, Union, cast
from urllib.parse import urlsplit

import httpx
from eth_account import Account
from eth_account.messages import encode_defunct, encode_typed_data
from eth_account.signers.base import BaseAccount
from eth_keys.exceptions import BadSignature
from eth_utils import ValidationError, keccak, to_checksum_address
from nacl.exceptions import CryptoError
from nacl.public import PrivateKey, SealedBox

from .errors import SapperError
from .pay import LANE_CHAINS, LANE_KINDS, LaneKind, approval, chain_id_of, cost_of, kind_of, lane_text, payment_headers, payment_typed_data, pick_lane, read_offer
from .rules import Rule, check_rules

DEFAULT_API_URL = "https://api.sapperagents.com"
#: $25 in micro-dollars, the one-off scan price. A lane that costs more is refused before anything is signed.
DEFAULT_MAX_PRICE = 25_000_000
# Public endpoints for the one approval a Permit2 lane may need first. Other chains need `rpc_urls`.
PUBLIC_RPC = {99901: "https://rpc.elysium.kinetiq.xyz"}
_KNOWN = {8453: "Base", 99901: "Elysium", 4663: "Robinhood Chain"}
# The chain Sapper's own API settles on while it does not list its chains, which it does from the Elysium release.
_SETTLES_ON = {DEFAULT_API_URL: 4663}
# Must match the message the Sapper console and @sapper-agents/client sign: a different message derives a different key.
DISCLOSURE_MESSAGE = "Sapper disclosure key\n\nSigning this message creates the key that opens your private Sapper findings. It does not authorize any transaction."

Severity = Literal["Critical", "High", "Medium", "Low"]
PayMode = Literal["x402", "scan-time"]
PAY_MODES: tuple[str, ...] = ("x402", "scan-time")

_ADDRESS = re.compile(r"0x[0-9a-fA-F]{40}")
_ORDER = re.compile(r"[0-9a-fA-F-]{36}")
_KEY = re.compile(r"(?:0[xX])?([0-9a-fA-F]{64})")
# secp256k1's group order: a private key is a number from 1 to this, exclusive.
_CURVE_ORDER = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141

STAGES = {
    "paid": "Payment settled, waiting for a scanner",
    "queued": "Waiting for a scanner",
    "running": "Scanning on a private fork",
    "replaying": "Replaying a candidate finding independently",
    "finding": "Finding confirmed by an independent replay. Report sealed to the buyer's key",
    "advisory": "Advisory finding: it runs through HyperCore, which a fork cannot reproduce, so no replay confirmed it. Report sealed to the buyer's key",
    "clear": "No finding in this scan",
    "ended": "Scan ended without a finding",
}


@contextmanager
def _reading(answer: str) -> Iterator[None]:
    """An answer that lacks a field this client reads, or has one of another type, is a failed request."""
    try:
        yield
    except (KeyError, IndexError, TypeError, ValueError, AttributeError) as err:
        raise SapperError("request_failed", f"The {answer} from Sapper is not in the form this client reads ({type(err).__name__}: {err}).") from err


def _origin(url: str) -> str:
    """Scheme, host and port only: an API URL can carry credentials in its user info or path."""
    parts = urlsplit(url)
    host = parts.hostname or ""
    try:
        port = f":{parts.port}" if parts.port else ""
    except ValueError:
        port = ""
    if not parts.scheme or not host:
        return "the API URL given"
    return f"{parts.scheme}://{f'[{host}]' if ':' in host else host}{port}"


class Signer(Protocol):
    """The wallet that pays for a scan, proves control of the target and opens the report.

    A signer may also have `send_transaction(tx) -> hash`, which sends one transaction and returns once it is mined. It
    is used only for a Permit2 approval, and only when `scan(..., approve=True)`.
    """

    address: str

    def sign_message(self, message: str) -> str: ...

    def sign_typed_data(self, domain: dict[str, Any], types: dict[str, Any], primary_type: str, message: dict[str, Any]) -> str: ...


def _hex(signature: bytes) -> str:
    return "0x" + bytes(signature).hex()


class AccountSigner:
    """Wraps an eth-account `LocalAccount`, for example `Account.from_key(key)`.

    With an RPC endpoint for the payment's chain (Elysium's public one is built in) it also sends the Permit2 approval a
    payment on Elysium needs once.
    """

    def __init__(self, account: Any, rpc_urls: dict[int, str] | None = None, http: httpx.Client | None = None):
        self._account = account
        self.address = to_checksum_address(account.address)
        self._rpcs = {**PUBLIC_RPC, **(rpc_urls or {})}
        self._owns_http = http is None
        self._http = http or httpx.Client(timeout=30.0)

    def close(self) -> None:
        """Closes the HTTP client this signer created. One passed in as `http` is left open."""
        if self._owns_http:
            self._http.close()

    def __enter__(self) -> AccountSigner:
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()

    def sign_message(self, message: str) -> str:
        return _hex(self._account.sign_message(encode_defunct(text=message)).signature)

    def sign_typed_data(self, domain: dict[str, Any], types: dict[str, Any], primary_type: str, message: dict[str, Any]) -> str:
        full = {"types": {"EIP712Domain": _domain_types(domain), **types}, "primaryType": primary_type, "domain": domain, "message": message}
        return _hex(self._account.sign_typed_data(full_message=full).signature)

    def _rpc(self, url: str, method: str, params: list[Any]) -> Any:
        # RPC URLs often carry an API key, so no message here names the endpoint.
        try:
            res = self._http.post(url, json={"jsonrpc": "2.0", "id": 1, "method": method, "params": params})
        except (httpx.HTTPError, httpx.InvalidURL) as err:
            raise SapperError("unavailable", f"{method} failed: the RPC endpoint could not be reached ({type(err).__name__}). Nothing was charged.") from err
        if res.status_code != 200:
            raise SapperError("unavailable", f"{method} failed: the RPC endpoint answered HTTP {res.status_code}. Nothing was charged.", res.status_code)
        try:
            body = res.json()
        except ValueError as err:
            raise SapperError("request_failed", f"{method} failed: the RPC endpoint answered with a body that is not JSON. Nothing was charged.") from err
        if not isinstance(body, dict) or ("result" not in body and "error" not in body):
            raise SapperError("request_failed", f"{method} failed: the RPC endpoint's answer is not a JSON-RPC response. Nothing was charged.")
        if "error" in body:
            error = body["error"]
            said = error.get("message", error) if isinstance(error, dict) else error
            raise SapperError("request_failed", f"{method} failed: {said}. Nothing was charged.")
        return body["result"]

    def _quantity(self, url: str, method: str, params: list[Any]) -> int:
        value = self._rpc(url, method, params)
        try:
            return int(value, 16)
        except (TypeError, ValueError) as err:
            raise SapperError("request_failed", f"{method} failed: the RPC endpoint answered {value!r}, which is not a quantity. Nothing was charged.") from err

    def send_transaction(self, tx: dict[str, Any]) -> str:
        url = self._rpcs.get(tx["chainId"])
        if not url:
            raise SapperError("approval_needed", f"Give AccountSigner an RPC endpoint for chain {tx['chainId']} (rpc_urls) to send the Permit2 approval. Nothing was charged.")
        call = {"from": self.address, "to": to_checksum_address(tx["to"]), "data": tx["data"]}
        gas_price = self._quantity(url, "eth_gasPrice", [])
        signed = self._account.sign_transaction({
            "chainId": tx["chainId"],
            "nonce": self._quantity(url, "eth_getTransactionCount", [self.address, "pending"]),
            "to": call["to"],
            "data": tx["data"],
            "value": 0,
            "gas": self._quantity(url, "eth_estimateGas", [call]) * 6 // 5,
            "maxFeePerGas": gas_price * 2,
            "maxPriorityFeePerGas": min(gas_price, self._quantity(url, "eth_maxPriorityFeePerGas", [])),
        })
        raw = getattr(signed, "raw_transaction", None) or signed.rawTransaction
        tx_hash = self._rpc(url, "eth_sendRawTransaction", [_hex(raw)])
        deadline = time.monotonic() + 120
        while time.monotonic() < deadline:
            receipt = self._rpc(url, "eth_getTransactionReceipt", [tx_hash])
            if receipt:
                try:
                    status = int(receipt["status"], 16)
                except (KeyError, TypeError, ValueError) as err:
                    raise SapperError("request_failed", f"The RPC endpoint's receipt for the Permit2 approval {tx_hash} has no status. Nothing was charged.") from err
                if status != 1:
                    raise SapperError("payment_refused", f"The Permit2 approval {tx_hash} reverted. Nothing was charged.")
                return tx_hash
            time.sleep(0.5)
        raise SapperError("unavailable", f"The Permit2 approval {tx_hash} was not mined within two minutes. Nothing was charged.")


def _domain_types(domain: dict[str, Any]) -> list[dict[str, str]]:
    order = [("name", "string"), ("version", "string"), ("chainId", "uint256"), ("verifyingContract", "address")]
    return [{"name": k, "type": t} for k, t in order if k in domain]


def signer_from_account(account: Any, rpc_urls: dict[int, str] | None = None) -> AccountSigner:
    """A Sapper signer for an eth-account `LocalAccount`, for example `Account.from_key(key)`."""
    if not isinstance(account, BaseAccount):
        raise SapperError("invalid_signer", f"signer_from_account takes an eth-account account, not a {type(account).__name__}. For a key, use signer_from_key(key).")
    return AccountSigner(account, rpc_urls)


def _account(key: Any, what: str) -> Any:
    # No message here quotes the key: it is a secret.
    match = _KEY.fullmatch(key.strip()) if isinstance(key, str) else None
    if not match:
        raise SapperError("invalid_key", f"{what} is not a private key: it needs 64 hex characters, with or without 0x.")
    if not 0 < int(match[1], 16) < _CURVE_ORDER:
        raise SapperError("invalid_key", f"{what} is not a private key an Ethereum account can have.")
    return Account.from_key("0x" + match[1])


def signer_from_key(key: str, rpc_urls: dict[int, str] | None = None) -> AccountSigner:
    """A signer for a private key: 64 hex characters, with or without 0x. Spaces and newlines around it are ignored."""
    return AccountSigner(_account(key, "The key"), rpc_urls)


def signer_from_env(name: str = "SAPPER_PRIVATE_KEY") -> AccountSigner:
    """The key in `name`, with `SAPPER_RPC_URL` (for chain `SAPPER_RPC_CHAIN_ID`, default Elysium) for the approval.

    Raises SapperError when the variable is unset or empty, or does not hold a private key."""
    key = os.environ.get(name, "").strip()
    if not key:
        raise SapperError("no_key", f"{name} is not set. Set it to the private key of the wallet that pays, 64 hex characters.")
    rpc = os.environ.get("SAPPER_RPC_URL", "").strip()
    chain = os.environ.get("SAPPER_RPC_CHAIN_ID", "99901").strip()
    if rpc and not chain.isdigit():
        raise SapperError("invalid_rpc", f"SAPPER_RPC_CHAIN_ID is {chain!r}, which is not a chain id.")
    return AccountSigner(_account(key, name), {int(chain): rpc} if rpc else None)


def check_signer(value: Any) -> Signer:
    """The signer as given, or SapperError naming the constructor that makes one."""
    if isinstance(value, BaseAccount):
        raise SapperError("invalid_signer", "This is an eth-account account, which signs in another form. Wrap it with signer_from_account(account).")
    if value is None:
        raise SapperError("invalid_signer", "No signer was given. Pass the wallet that controls the contract, made with signer_from_key(key), signer_from_env() or signer_from_account(account).")
    if isinstance(value, (str, bytes)):
        raise SapperError("invalid_signer", "A key is not a signer. Make one with signer_from_key(key).")
    if not isinstance(getattr(value, "address", None), str) or not all(callable(getattr(value, m, None)) for m in ("sign_message", "sign_typed_data")):
        raise SapperError("invalid_signer", f"A {type(value).__name__} is not a signer: it needs address, sign_message and sign_typed_data. Make one with signer_from_key(key) or signer_from_account(account).")
    return cast(Signer, value)


@dataclass(frozen=True)
class DisclosureKey:
    public_key: str
    private_key: PrivateKey = field(repr=False)


def _b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def _unb64url(data: str) -> bytes:
    return base64.urlsafe_b64decode(data + "=" * (-len(data) % 4))


def keypair_from_signature(signature: str) -> DisclosureKey:
    """Same derivation as the Sapper console: libsodium's seed keypair from keccak256 of the signature bytes."""
    private = PrivateKey.from_seed(keccak(hexstr=signature))
    return DisclosureKey(public_key=_b64url(bytes(private.public_key)), private_key=private)


def open_sealed(ciphertext: str, key: DisclosureKey) -> str:
    try:
        return SealedBox(key.private_key).decrypt(_unb64url(ciphertext)).decode()
    except CryptoError as err:
        raise SapperError("wrong_key", "This key does not open the report.") from err


def dollars(micro: int) -> str:
    """Micro-dollars as '$25' or '$24.999999'."""
    if isinstance(micro, bool) or not isinstance(micro, int) or micro < 0:
        raise ValueError(f"dollars() takes a whole, non-negative number of micro-dollars, not {micro!r}.")
    whole, rest = divmod(micro, 1_000_000)
    frac = str(rest).rjust(6, "0").rstrip("0")
    return f"${whole:,}{f'.{frac}' if frac else ''}"


def _lane(value: str | None) -> LaneKind | None:
    if value is not None and value not in LANE_KINDS:
        raise SapperError("no_lane", f"Unknown lane {value!r}. Use one of {', '.join(LANE_KINDS)}, or leave it out for the first lane Sapper offers. Nothing was signed.")
    return cast("LaneKind | None", value)


def _max_price(value: Any) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        raise SapperError("invalid_max_price", f"max_price is a whole number of micro-dollars, for example 25_000_000 for $25, not {value!r}.")
    return value


def _address(value: Any) -> str:
    """The address checksummed. All-lowercase and all-uppercase are taken as written; mixed case must pass EIP-55."""
    if not isinstance(value, str) or not _ADDRESS.fullmatch(value):
        raise SapperError("invalid_address", f'"{value}" is not a contract address.')
    checksummed = to_checksum_address(value)
    digits = value[2:]
    if digits not in (digits.lower(), digits.upper()) and value != checksummed:
        raise SapperError("invalid_address", f"{value} fails its EIP-55 checksum: the case of its letters does not match, so a character may be mistyped. Check it, or write it in lowercase.")
    return checksummed


def _order_id(value: Any) -> str:
    if not isinstance(value, str) or not _ORDER.fullmatch(value):
        raise SapperError("not_found", f'"{value}" is not a scan order id.')
    return value.lower()


@dataclass
class ContractStatus:
    address: str
    chain_id: int
    chain: str
    state: Literal["watched", "paused", "not-watched"]
    watched: bool
    watched_since: int | None
    pot: dict[str, Any] | None
    findings: dict[str, int]
    last_scan_at: str | None
    scanning: bool


@dataclass
class PaymentLane:
    """One way to pay that a local EVM wallet can sign, as Sapper offers it now. `cost` is in micro-dollars."""

    kind: str
    network: str
    chain_id: int
    label: str
    cost: int
    lane: dict[str, Any] = field(repr=False)


@dataclass
class ScanQuote:
    #: One-off scans cover contracts on this chain.
    chain_id: int
    chain: str
    #: The price in micro-dollars on the lane a scan pays by default, and its label, for example "25 USDC on Elysium".
    price: int
    price_label: str
    lanes: list[PaymentLane]
    offer: dict[str, Any] = field(repr=False)


@dataclass
class ScanOrder:
    order: str
    status: str
    target: str
    chain_id: int
    paid: str
    payment_tx: str | None
    fork_block: int | None


@dataclass
class ScanResult:
    order: str
    status: str
    stage: str
    done: bool
    #: True once a finding is confirmed by an independent replay or reported as an advisory, False when the scan ended without one, None while it runs.
    found: bool | None
    #: The finding runs through HyperCore, which a fork cannot reproduce, so no replay confirmed it.
    advisory: bool
    severity: Severity | None
    report_ready: bool
    target: str
    payment_tx: str | None
    fork_block: int | None
    finished_at: str | None
    sealed_to: str | None


class SapperClient:
    """Sapper's public API: watch status of any contract, and one-off scans of contracts you control, paid over x402."""

    def __init__(
        self,
        api_url: str = DEFAULT_API_URL,
        chain_id: int | None = None,
        max_price: int = DEFAULT_MAX_PRICE,
        lane: LaneKind | None = None,
        http: httpx.Client | None = None,
        timeout: float = 30.0,
    ):
        """`chain_id` is the chain `status` checks by default (the chain Sapper settles on, read from the API, when
        unset); while the API does not list its chains, it is also the chain a quote's own lane must pay on.
        `max_price` caps one scan in micro-dollars whatever the lane. `lane` is base, elysium, sapr or home; unset,
        the first lane in Sapper's offer the wallet can sign."""
        self.lane = _lane(lane)
        self.api_url = api_url.rstrip("/")
        self.chain_id = chain_id
        self.max_price = _max_price(max_price)
        self._owns_http = http is None
        self._http = http or httpx.Client(timeout=timeout)
        self._keys: dict[str, DisclosureKey] = {}
        self._home: dict[str, Any] | None = None

    def close(self) -> None:
        """Closes the HTTP client this client created. One passed in as `http` is left open."""
        if self._owns_http:
            self._http.close()

    def __enter__(self) -> SapperClient:
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()

    def _request(self, method: str, path: str, **kwargs: Any) -> tuple[int, Any, httpx.Headers]:
        try:
            res = self._http.request(method, f"{self.api_url}{path}", **kwargs)
        except (httpx.HTTPError, httpx.InvalidURL) as err:
            raise SapperError("unavailable", f"Could not reach Sapper at {_origin(self.api_url)}: {err}") from err
        code = res.status_code
        try:
            body = res.json() if res.content else None
        except ValueError as err:
            if code == 404:
                raise self._not_open() from err
            raise SapperError("request_failed", f"The answer from Sapper (HTTP {code}) is not JSON.", code) from err
        if code == 404 and not isinstance(body, dict):
            raise self._not_open()
        if body is not None and not isinstance(body, dict):
            raise SapperError("request_failed", f"The answer from Sapper (HTTP {code}) is JSON but not an object.", code)
        return code, body, res.headers

    def _not_open(self) -> SapperError:
        # A route the API does not have yet answers with its router's plain 404, not with a JSON error.
        return SapperError("unavailable", f"This part of Sapper's API opens with the Elysium release. {_origin(self.api_url)} does not offer it yet.", 404)

    def home(self) -> dict[str, Any]:
        """The chain Sapper settles on and the chains it watches, read once: {chain_id, chain, chains}."""
        if self._home is None:
            code, body, _ = self._request("GET", "/chains")
            if code != 200:
                raise SapperError("unavailable", str((body or {}).get("error") or f"The chain list failed with HTTP {code}."), code)
            if not isinstance((body or {}).get("settlement"), int):
                raise SapperError("request_failed", "The chain list from Sapper does not name the chain it settles on.", code)
            with _reading("chain list"):
                chains = [{"id": int(c["id"]), "name": str(c["name"])} for c in body.get("chains") or []]
            settlement = body["settlement"]
            name = next((c["name"] for c in chains if c["id"] == settlement), _KNOWN.get(settlement, f"Chain {settlement}"))
            self._home = {"chain_id": settlement, "chain": name, "chains": chains}
        return self._home

    def _chain_name(self) -> Callable[[int], str]:
        names = {**_KNOWN, **{c["id"]: c["name"] for c in self.home()["chains"]}}
        return lambda chain_id: names.get(chain_id, f"chain {chain_id}")

    def status(self, contract: str, chain_id: int | None = None) -> ContractStatus:
        """Public watch status of any contract. Free, and needs no wallet."""
        target = _address(contract)
        chain = chain_id or self.chain_id or self.home()["chain_id"]
        code, body, _ = self._request("GET", f"/contracts/{chain}/{target.lower()}")
        if code != 200:
            raise SapperError("not_found" if code == 404 else "request_failed", str((body or {}).get("error") or f"Status lookup failed with HTTP {code}."), code)
        with _reading("contract status"):
            return ContractStatus(
                address=to_checksum_address(body["address"]), chain_id=body["chainId"], chain=body["chain"], state=body["state"], watched=body["watched"],
                watched_since=body["watchedSince"], pot=body["pot"], findings=body["findings"], last_scan_at=body["lastScanAt"], scanning=body["scanning"],
            )

    def quote(self) -> ScanQuote:
        """What a one-off scan costs now, on each lane a local EVM wallet can pay, in Sapper's order."""
        code, body, _ = self._request("GET", "/scan/quote")
        if code == 503:
            raise SapperError("unavailable", str((body or {}).get("error") or "One-off scans are not available right now."), code)
        if code != 200:
            raise SapperError("request_failed", str((body or {}).get("error") or f"Quote failed with HTTP {code}."), code)
        with _reading("quote"):
            offer = body.get("paymentRequired") or read_offer(None, body)
        return self._priced(offer)

    def _settlement(self) -> tuple[int, str, Callable[[int], str]]:
        """The chain the offer's own lane must pay on: the one Sapper's chain list names, or, while the API lists none,
        the chain this client was given, or the one its API is known to settle on."""
        try:
            home = self.home()
            return home["chain_id"], home["chain"], self._chain_name()
        except SapperError as err:
            if err.code != "unavailable":
                raise
        pinned = self.chain_id if self.chain_id is not None else _SETTLES_ON.get(self.api_url)
        if pinned is None:
            raise SapperError("unavailable", f"{_origin(self.api_url)} does not list the chain Sapper settles on yet, so this client cannot tell which chain the offer's own lane pays on. Pass it to SapperClient, for example SapperClient(chain_id=4663) for Robinhood Chain. Nothing was signed.")

        def name(chain_id: int) -> str:
            return _KNOWN.get(chain_id, f"chain {chain_id}")

        return pinned, _KNOWN.get(pinned, f"Chain {pinned}"), name

    def _priced(self, offer: dict[str, Any]) -> ScanQuote:
        settlement, chain, name = self._settlement()
        # A lane on any other chain than its own is not one this client signs for.
        chains = {**LANE_CHAINS, "home": settlement}
        with _reading("payment offer"):
            offered = [(kind, lane) for lane in offer.get("accepts") or [] if (kind := kind_of(lane))]
            signable = [(kind, lane) for kind, lane in offered if chain_id_of(lane) == chains[kind]]
            lanes = [PaymentLane(kind=kind, network=lane["network"], chain_id=chain_id_of(lane), label=lane_text(lane, name), cost=cost_of(lane), lane=lane) for kind, lane in signable]
            elsewhere = [chain_id_of(lane) for kind, lane in offered if kind == "home" and chain_id_of(lane) != settlement]
        if not lanes and elsewhere:
            raise SapperError("no_lane", f"Sapper's offer asks for a payment on {name(elsewhere[0])}, and this client pays Sapper on {chain}. Nothing was signed.")
        if not lanes:
            solana = " (a Solana wallet pays with a stock x402 client)" if offer.get("accepts") else ""
            raise SapperError("no_lane", f"No lane in Sapper's offer is one a local EVM wallet can pay right now{solana}. Nothing was signed.")
        default = next((lane for lane in lanes if lane.kind != "sapr"), lanes[0])
        return ScanQuote(chain_id=settlement, chain=chain, price=default.cost, price_label=default.label, lanes=lanes, offer=offer)

    def _pick(self, quote: ScanQuote, wanted: str | None) -> PaymentLane:
        try:
            lane = pick_lane({"accepts": [option.lane for option in quote.lanes]}, wanted)
        except ValueError as err:
            raise SapperError("no_lane", f"{err} Nothing was signed.") from err
        picked = next(option for option in quote.lanes if option.lane is lane)
        # The cap is checked against the quote's dollar value, so the quote has to be for the amount the wallet signs.
        if picked.kind == "sapr" and str(lane["extra"]["quote"].get("amount")) != str(lane["amount"]):
            raise SapperError("quote_mismatch", "The $SAPR quote is for a different amount from the one Sapper's offer asks this wallet to sign, so its price cannot be held to this client's limit. Nothing was signed.")
        if picked.cost > self.max_price:
            raise SapperError("price_too_high", f"A scan costs {dollars(picked.cost)} ({picked.label}), above this client's limit of {dollars(self.max_price)}. Nothing was signed.")
        return picked

    def disclosure_key(self, signer: Signer) -> DisclosureKey:
        """The key reports are sealed to. The wallet signs twice: one whose signatures change could never reopen its report."""
        signer = check_signer(signer)
        cached = self._keys.get(signer.address.lower())
        if cached:
            return cached
        first, second = signer.sign_message(DISCLOSURE_MESSAGE), signer.sign_message(DISCLOSURE_MESSAGE)
        if first.lower() != second.lower():
            raise SapperError("unstable_signature", "This wallet signs the same message differently each time, so it cannot hold a report key. Pass disclosure_key to scan() and keep the matching private key yourself.")
        key = self._keys[signer.address.lower()] = keypair_from_signature(first)
        return key

    def _pay(self, signer: Signer, lane: PaymentLane, resource: dict[str, Any] | None) -> dict[str, str]:
        # The EIP-3009 lanes take v, r, s and the Permit2 lanes have only been run with key-held accounts, so a smart
        # account is caught here, not on chain.
        domain, types, primary, message, payload = payment_typed_data(signer.address, lane.lane)
        signature = signer.sign_typed_data(domain, types, primary, message)
        full = {"types": {"EIP712Domain": _domain_types(domain), **types}, "primaryType": primary, "domain": domain, "message": message}
        try:
            recovered = Account.recover_message(encode_typed_data(full_message=full), signature=signature)
        except (ValueError, TypeError, BadSignature, ValidationError):
            recovered = None
        if not recovered or recovered.lower() != signer.address.lower():
            raise SapperError("unsupported_wallet", f"This wallet signs as a smart account. Paying {lane.label} needs a key-held account (EOA). Nothing was sent.")
        return payment_headers(lane.lane, resource, {"signature": signature, **payload})

    def scan(
        self,
        contract: str,
        signer: Signer,
        rules: list[dict[str, Any] | Rule] | None = None,
        watch_tokens: list[str] | None = None,
        disclosure_key: str | None = None,
        lane: LaneKind | None = None,
        pay: PayMode = "x402",
        approve: bool = False,
    ) -> ScanOrder:
        """Buys a one-off scan of a contract the signer controls (owner, admin or default admin).

        Paid on a lane of Sapper's x402 offer (`pay="x402"`, on `lane`, or the client's, or the first the wallet can
        sign), or with the wallet's scan time (`pay="scan-time"`). With `approve=True` the signer sends the one Permit2
        approval a lane may need, then pays. `rules` are dicts or `Rule` objects. Refuses before signing anything if
        an argument is not one it takes, Sapper already watches the contract or the lane costs more than `max_price`.
        """
        target = _address(contract)
        signer = check_signer(signer)
        lane = _lane(lane)
        if pay not in PAY_MODES:
            raise SapperError("invalid_pay", f'Unknown pay {pay!r}. Use pay="x402" to pay on Sapper\'s offer, or pay="scan-time" to pay with the wallet\'s scan time. Nothing was signed.')
        tested = check_rules(rules)
        home = self.home()
        quote = None if pay == "scan-time" else self.quote()
        picked = self._pick(quote, lane or self.lane) if quote else None
        if self.status(target, home["chain_id"]).watched:
            raise SapperError("already_watched", f"{target} is already watched by Sapper, which scans every change to it, so a one-off scan is not needed. Nothing was charged.")

        sealed_to = disclosure_key or self.disclosure_key(signer).public_key
        code, issued, _ = self._request("GET", "/scan/challenge", params={"target": target.lower(), "chain": home["chain_id"]})
        if code != 200:
            raise SapperError("unavailable" if code == 503 else "request_failed", str((issued or {}).get("error") or f"No scan challenge was issued (HTTP {code})."), code)
        with _reading("challenge"):
            message, challenge = str(issued["message"]), str(issued["challenge"])
        body = {"target": target.lower(), "rules": tested, "watchTokens": watch_tokens or [], "disclosureKey": sealed_to, "controller": signer.address, "controlSignature": signer.sign_message(message), "challenge": challenge}

        if not picked:
            code, res, _ = self._request("POST", "/scan", json=body, headers={"sapper-payment": "scan-time"})
            if code == 402:
                raise SapperError("no_scan_time", str((res or {}).get("error") or "Not enough scan time for a one-off scan."), code)
            return self._started(code, res, target, home["chain_id"], "one scan of scan time")

        offer = quote.offer
        headers = self._pay(signer, picked, offer.get("resource"))
        refreshed = False
        approved: str | None = None
        while True:
            code, res, res_headers = self._send_payment(body, headers, signer, picked)
            if code == 412 and (res or {}).get("approve"):
                tx = self._approval(picked, res["approve"])
                if approved is not None:
                    raise SapperError("approval_needed", f"The Permit2 approval was sent{approved} and Sapper does not see it yet. Nothing was charged. Scan again once it confirms.", 412, tx)
                send = getattr(signer, "send_transaction", None)
                if not approve or not send:
                    said = str(res.get("error") or "This lane needs a Permit2 approval first.")
                    charged = "" if "Nothing was charged" in said else " Nothing was charged."
                    how = " Or scan again with approve=True to send it from this wallet." if send else ""
                    raise SapperError("approval_needed", f"{said}{charged} Send one transaction on {self._chain_name()(tx['chainId'])} from {signer.address} to {tx['to']} with data {tx['data']}, which lets Permit2 move the exact payment, then scan again.{how}", 412, tx)
                sent = send(tx)
                approved = f" in {sent}" if sent else ""
                continue
            # A $SAPR quote can expire between the offer and the payment: the door answers with a fresh offer.
            fresh = res_headers.get("payment-required")
            if code == 402 and fresh and not refreshed:
                refreshed = True
                with _reading("new payment offer"):
                    fresh_offer = read_offer(fresh, res)
                repriced = self._priced(fresh_offer)
                offer = repriced.offer
                picked = self._pick(repriced, picked.kind)
                headers = self._pay(signer, picked, offer.get("resource"))
                continue
            return self._started(code, res, target, home["chain_id"], picked.label, _may_have_settled(picked, signer))

    def _send_payment(self, body: dict[str, Any], headers: dict[str, str], signer: Signer, lane: PaymentLane) -> tuple[int, Any, httpx.Headers]:
        try:
            return self._request("POST", "/scan", json=body, headers=headers)
        except SapperError as err:
            # Once the request is out, Sapper may have settled the payment before the answer was lost.
            if isinstance(err.__cause__, (httpx.ConnectError, httpx.ConnectTimeout, httpx.UnsupportedProtocol, httpx.InvalidURL)):
                raise
            raise SapperError(err.code, f"{err}{_may_have_settled(lane, signer)}", err.status) from err

    def _approval(self, picked: PaymentLane, asked: Any) -> dict[str, Any]:
        """The approval Sapper asks for, once it is exactly the Permit2 allowance this payment needs and nothing else."""
        tx = approval(picked.lane)
        exact = (
            picked.kind in ("elysium", "sapr")
            and isinstance(asked, dict)
            and str(asked.get("to", "")).lower() == tx["to"].lower()
            and str(asked.get("data", "")).lower() == tx["data"]
            and asked.get("value") in (None, 0, "0", "0x0")
            and asked.get("chainId", tx["chainId"]) == tx["chainId"]
        )
        if not exact:
            raise SapperError("approval_mismatch", f"The approval Sapper asked for is not the one paying {picked.label} needs, which lets Permit2 move exactly that amount of {tx['to']} and sends no value. Nothing was sent and nothing was charged.", 412)
        return tx

    def _started(self, code: int, res: Any, target: str, chain_id: int, paid: str, settled: str = "") -> ScanOrder:
        """`settled` is said with any answer that does not show the payment was refused before it settled."""
        if code == 202:
            order = (res or {}).get("order")
            if not isinstance(order, str) or not _ORDER.fullmatch(order):
                raise SapperError("request_failed", f"A scan started, paid with {paid}, but the answer has no order id. Write to hello@sapperagents.com before you pay again.", code)
            # The scan has started and is paid for, so a failed lookup of its payment transaction only leaves it out.
            try:
                payment_tx = self.scan_result(order).payment_tx
            except SapperError:
                payment_tx = None
            return ScanOrder(order=order, status=str(res.get("status", "queued")), target=target, chain_id=chain_id, paid=paid, payment_tx=payment_tx, fork_block=res.get("forkBlock"))
        reason = str((res or {}).get("error") or f"HTTP {code}, with no order id").rstrip(".") + "."
        if code == 403 or (code == 400 and "control" in reason.lower()):
            raise SapperError("not_controller", f"{reason} Only the contract's owner, admin or default admin can buy a scan of it. Nothing was charged.", code)
        if code == 402:
            raise SapperError("payment_refused", f"The payment was refused: {reason}", code)
        if code == 409:
            raise SapperError("already_watched" if "registered" in reason else "already_used", reason, code)
        if code in (502, 503):
            raise SapperError("unavailable", reason, code)
        if code == 400:
            raise SapperError("request_failed", f"The scan request was refused: {reason}", code)
        raise SapperError("request_failed", f"The scan request failed: {reason}{settled}", code)

    def _order(self, order: str) -> dict[str, Any]:
        order = _order_id(order)
        code, body, _ = self._request("GET", f"/scan/{order}")
        if code == 404:
            raise SapperError("not_found", f"No scan order {order}.", code)
        if code != 200:
            raise SapperError("request_failed", str((body or {}).get("error") or f"Scan lookup failed with HTTP {code}."), code)
        return body

    def scan_result(self, order: str) -> ScanResult:
        """Progress of a one-off scan; once done, whether a finding was confirmed and its severity. No finding detail."""
        body = self._order(order)
        with _reading("scan order"):
            scan = body.get("scan") or {}
            status = "running" if body["status"] == "queued" and scan.get("status") == "running" else str(body["status"])
            found = status in ("finding", "advisory")
            done = found or status in ("clear", "ended")
            return ScanResult(
                order=body["order"], status=status, stage=STAGES.get(status, status), done=done,
                found=True if found else (False if done else None), advisory=status == "advisory",
                severity=(body.get("finding") or {}).get("severity") if found else None,
                report_ready=bool(body.get("disclosure")), target=to_checksum_address(body["target"]), payment_tx=body.get("paymentTx"),
                fork_block=scan.get("forkBlock"), finished_at=scan.get("finishedAt"), sealed_to=body.get("sealedTo"),
            )

    def wait_for_result(self, order: str, timeout: float = 1200, interval: float = 5, on_update: Callable[[ScanResult], None] | None = None) -> ScanResult:
        """Polls until the scan is done and any report is sealed. Scans usually finish within minutes.

        After `timeout` seconds (20 minutes unless set) raises SapperError with code `timed_out`. The scan keeps
        running, and calling this again keeps waiting."""
        deadline = time.monotonic() + timeout
        last = None
        while True:
            r = self.scan_result(order)
            if r.status != last and on_update:
                on_update(r)
            last = r.status
            if r.done and (r.report_ready or not r.found):
                return r
            if time.monotonic() > deadline:
                now = "its report is still being sealed" if r.done else r.stage[:1].lower() + r.stage[1:]
                raise SapperError("timed_out", f'Scan {r.order} is not done after {timeout:g} seconds: {now}. It keeps running. Call wait_for_result("{r.order}") to keep waiting, or scan_result("{r.order}") to check it once.')
            time.sleep(interval)

    def open_report(self, order: str, key: Union[Signer, DisclosureKey]) -> dict[str, Any]:
        """Opens the sealed report on this machine. Only the wallet (or key) the scan was bought with can open it."""
        wallet = None if isinstance(key, DisclosureKey) else check_signer(key)
        body = self._order(order)
        with _reading("scan order"):
            status = str(body["status"])
        if not body.get("disclosure"):
            pending = status in ("finding", "advisory", "replaying")
            raise SapperError("not_ready", "The report is still being sealed. Try again shortly." if pending else f"This scan has no report ({STAGES.get(status, status)}).")
        own = self.disclosure_key(wallet) if wallet else cast(DisclosureKey, key)
        if body.get("sealedTo") and body["sealedTo"] != own.public_key:
            raise SapperError("wrong_key", f"This report is sealed to {body['sealedTo']}, and this key is {own.public_key}. Use the wallet the scan was bought with.")
        with _reading("sealed report"):
            return json.loads(open_sealed(body["disclosure"], own))


def _may_have_settled(lane: PaymentLane, signer: Signer) -> str:
    return f" The payment of {lane.label} may have settled. Before you pay again, look for it in the transfers of {signer.address}; if it is there, write to hello@sapperagents.com."
