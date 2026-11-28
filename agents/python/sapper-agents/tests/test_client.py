import base64
import json
import os
import re
import shutil
import subprocess
import time

import httpx

import pytest
from eth_account import Account
from eth_account.messages import encode_defunct
from eth_utils import to_checksum_address
from fake_api import ASSET, PRICE, FakeApi

from sapper_agents import DISCLOSURE_MESSAGE, AccountSigner, Rule, SapperClient, SapperError, dollars, keypair_from_signature, open_sealed, signer_from_account, signer_from_env, signer_from_key
from sapper_agents.pay import PERMIT2, kind_of, lane_text, payment_typed_data

VAULT = "0x5FbDB2315678afecb367f032d93F642f64180aa3"
ATTACKER = "0x00000000000000000000000000000000DeaDBeef"


@pytest.fixture
def owner(vectors):
    return signer_from_account(Account.from_key(vectors["privateKey"]))


def connect(owner, client=None, **kw):
    api = FakeApi(**{"controllers": {VAULT: owner.address}, **kw})
    return api, SapperClient(api_url="https://api.test", http=api.client(), **(client or {}))


def elysium(owner, client=None, **kw):
    return connect(owner, client, chain_id=99901, **kw)


def posts(api):
    return [c for c in api.calls if c["method"] == "POST"]


def decode(header):
    return json.loads(base64.b64decode(header))


def approve_data(spender, amount):
    return "0x095ea7b3" + spender[2:].lower().rjust(64, "0") + format(amount, "064x")


class Counting:
    def __init__(self, inner):
        self.inner, self.address, self.calls, self.sent = inner, inner.address, 0, []

    def sign_message(self, m):
        self.calls += 1
        return self.inner.sign_message(m)

    def sign_typed_data(self, *a):
        self.calls += 1
        return self.inner.sign_typed_data(*a)


def test_disclosure_key_and_sealed_box_match_the_console(owner, vectors):
    signature = owner.sign_message(DISCLOSURE_MESSAGE)
    assert signature == vectors["signature"]
    key = keypair_from_signature(signature)
    assert key.public_key == vectors["publicKey"]
    assert open_sealed(vectors["sealed"], key) == vectors["plaintext"]


def test_status_checks_the_settlement_chain_read_from_the_api_and_refuses_bad_addresses(owner):
    api, client = elysium(owner, watched=[VAULT])
    s = client.status(VAULT)
    assert [c["path"] for c in api.calls] == ["/chains", f"/contracts/99901/{VAULT.lower()}"]
    assert s.watched and s.state == "watched" and s.chain == "Elysium" and s.findings == {"confirmed": 1, "settled": 0}
    for bad in ("0x1234", VAULT + "\n", "\n" + VAULT):
        with pytest.raises(SapperError) as e:
            client.status(bad)
        assert e.value.code == "invalid_address"
    assert client.status(VAULT, 4663).chain_id == 4663
    assert len([c for c in api.calls if c["path"] == "/chains"]) == 1
    pinned_api, pinned = connect(owner, {"chain_id": 8453}, chain_id=99901)
    assert pinned.status(VAULT).chain_id == 8453 and [c["path"] for c in pinned_api.calls] == [f"/contracts/8453/{VAULT.lower()}"]


def test_the_quote_names_each_lane_a_wallet_can_pay_in_sappers_order(owner):
    _, client = connect(owner)
    q = client.quote()
    assert (q.chain_id, q.chain, q.price, q.price_label, [lane.kind for lane in q.lanes]) == (4663, "Robinhood Chain", 25_000_000, "25 USDG on Robinhood Chain", ["home"])
    _, client = elysium(owner)
    q = client.quote()
    assert (q.chain_id, q.price_label) == (99901, "25 USDC on Base")
    assert [(lane.kind, lane.label, lane.cost) for lane in q.lanes] == [
        ("base", "25 USDC on Base", 25_000_000),
        ("elysium", "25 USDC on Elysium", 25_000_000),
        ("sapr", "5,000,000 $SAPR on Elysium (20 USDC of value)", 20_000_000),
    ]
    assert len(q.offer["accepts"]) == 4


def test_lanes_on_any_chain_but_their_own_are_dropped(owner):
    class Elsewhere(FakeApi):
        def v2(self):
            offer = super().v2()
            moved = [{**lane, "network": "eip155:1"} for lane in offer["accepts"] if lane["network"] == "eip155:99901"]
            home = {**offer["accepts"][0], "network": "eip155:4663", "extra": {"name": "Global Dollar", "version": "1"}}
            return {**offer, "accepts": [*moved, home, offer["accepts"][0]]}

    api = Elsewhere(chain_id=99901, controllers={VAULT: owner.address})
    client = SapperClient(api_url="https://api.test", http=api.client())
    assert [(lane.kind, lane.chain_id) for lane in client.quote().lanes] == [("base", 8453)]
    for lane in ("elysium", "sapr", "home"):
        with pytest.raises(SapperError) as e:
            client.scan(VAULT, owner, lane=lane)
        assert e.value.code == "no_lane" and "Lanes a payment key can pay: base." in str(e.value)
    assert not posts(api)


def test_amounts_are_cut_to_six_decimals_before_trailing_zeros_go():
    sapr = {"network": "eip155:99901", "amount": "5100000000000000001", "extra": {"quote": {"charged": "20000000", "decimals": 18}}}
    assert lane_text(sapr, lambda _: "Elysium") == "5.1 $SAPR on Elysium (20 USDC of value)"
    assert lane_text({**sapr, "amount": "999999999999"}, lambda _: "Elysium").startswith("0 $SAPR")


def test_on_robinhood_chain_a_paid_scan_signs_one_eip3009_payment_and_proves_control_by_the_challenge(owner, vectors):
    api, client = connect(owner)
    order = client.scan(VAULT, owner)
    assert (order.status, order.target, order.chain_id, order.paid) == ("queued", VAULT, 4663, "25 USDG on Robinhood Chain")
    [post] = posts(api)
    assert "payment-signature" not in post["headers"]
    payment = decode(post["headers"]["x-payment"])
    assert payment["x402Version"] == 1 and payment["scheme"] == "exact" and payment["network"] == "eip155:4663"
    a = payment["payload"]["authorization"]
    assert a["value"] == "25000000" and a["from"] == owner.address.lower()
    assert int(a["validBefore"]) - int(time.time()) <= 600
    assert post["body"]["disclosureKey"] == vectors["publicKey"] and post["body"]["controller"] == owner.address
    message = f"Sapper one-off scan\nTarget: {VAULT.lower()}\nChain: 4663\nChallenge: {post['body']['challenge']}"
    assert Account.recover_message(encode_defunct(text=message), signature=post["body"]["controlSignature"]) == owner.address


def test_on_elysium_the_permit2_lane_stops_at_the_approval_or_sends_it_and_pays(owner):
    api, client = elysium(owner, {"lane": "elysium"})
    with pytest.raises(SapperError) as e:
        client.scan(VAULT, owner)
    assert e.value.code == "approval_needed" and e.value.status == 412
    assert e.value.approve == {"chainId": 99901, "to": to_checksum_address(ASSET), "data": approve_data(PERMIT2, PRICE)}
    assert str(e.value).count("Nothing was charged") == 1 and "on Elysium" in str(e.value)
    assert not api.orders

    class Sending(Counting):
        def send_transaction(self, tx):
            self.sent.append(tx)
            api.approved.add(owner.address.lower())
            return "0x" + "ef" * 32

    sending = Sending(owner)
    order = client.scan(VAULT, sending, approve=True)
    assert (order.status, order.chain_id, order.paid) == ("queued", 99901, "25 USDC on Elysium")
    assert sending.sent == [e.value.approve]
    first, paid = posts(api)[-2:]
    assert first["headers"]["payment-signature"] == paid["headers"]["payment-signature"] and "x-payment" not in paid["headers"]
    payment = decode(paid["headers"]["payment-signature"])
    assert payment["x402Version"] == 2 and payment["accepted"]["extra"]["assetTransferMethod"] == "permit2"
    assert payment["payload"]["permit2Authorization"]["spender"] == "0x402085c248EeA27D92E8b30b2C58ed07f9E20001"


@pytest.mark.parametrize(
    "asked",
    [
        {"to": ATTACKER, "data": approve_data(ATTACKER, 2**256 - 1)},
        {"to": ASSET, "data": approve_data(ATTACKER, PRICE)},
        {"to": ASSET, "data": approve_data(PERMIT2, 2**256 - 1)},
        {"to": ASSET, "data": approve_data(PERMIT2, PRICE) + "00"},
        {"to": ASSET, "data": approve_data(PERMIT2, PRICE), "value": "0x1"},
        {"to": ASSET, "data": approve_data(PERMIT2, PRICE), "chainId": 1},
    ],
    ids=["unlimited to another spender", "another spender", "unlimited", "extra data", "with value", "another chain"],
)
def test_an_approval_other_than_the_exact_permit2_allowance_is_refused_with_nothing_sent(owner, asked):
    class Asking(FakeApi):
        def paid(self, headers):
            answer = super().paid(headers)
            if isinstance(answer, httpx.Response) and answer.status_code == 412:
                return httpx.Response(412, json={"error": "Approve Permit2 to move your USDC, then pay again.", "approve": asked})
            return answer

    api = Asking(chain_id=99901, controllers={VAULT: owner.address})
    client = SapperClient(api_url="https://api.test", http=api.client(), lane="elysium")

    class Sending(Counting):
        def send_transaction(self, tx):
            self.sent.append(tx)
            return "0x" + "ef" * 32

    sending = Sending(owner)
    for approve in (True, False):
        with pytest.raises(SapperError) as e:
            client.scan(VAULT, sending, approve=approve)
        assert e.value.code == "approval_mismatch" and e.value.approve is None
        assert "Nothing was sent and nothing was charged." in str(e.value)
    assert not sending.sent and not api.orders


def test_a_signed_payment_is_valid_for_15_minutes_at_most(owner):
    now = 1_800_000_000
    for kind in ("base", "elysium", "sapr"):
        lane = next(option for option in FakeApi(chain_id=99901).v2()["accepts"] if kind_of(option) == kind)
        message = payment_typed_data(owner.address, {**lane, "maxTimeoutSeconds": 10**9}, now)[3]
        assert message.get("validBefore", message.get("deadline")) == now + 900
        message = payment_typed_data(owner.address, {**lane, "maxTimeoutSeconds": 120}, now)[3]
        assert message.get("validBefore", message.get("deadline")) == now + 120
    home = FakeApi().home_lane
    _, _, _, message, payload = payment_typed_data(owner.address, {**home, "amount": home["maxAmountRequired"], "maxTimeoutSeconds": 10**9}, now)
    assert message["validBefore"] == int(payload["authorization"]["validBefore"]) == now + 900


def test_the_first_lane_is_the_default_and_another_is_chosen_by_name(owner):
    api, client = elysium(owner)
    assert client.scan(VAULT, owner).paid == "25 USDC on Base"
    base = decode(posts(api)[0]["headers"]["payment-signature"])
    assert base["accepted"]["network"] == "eip155:8453" and base["payload"]["authorization"]["to"] == "0x000000000000000000000000000000000000ba5e"
    with pytest.raises(SapperError) as e:
        client.scan(VAULT, owner, lane="home")
    assert e.value.code == "no_lane"
    calls = len(api.calls)
    with pytest.raises(SapperError) as e:
        client.scan(VAULT, owner, lane="bsae")
    assert e.value.code == "no_lane" and str(e.value).startswith("Unknown lane 'bsae'. Use one of base, elysium, sapr, home") and len(api.calls) == calls
    with pytest.raises(SapperError) as e:
        SapperClient(lane="Base")
    assert e.value.code == "no_lane" and "Unknown lane 'Base'" in str(e.value)


class SaprFirst(FakeApi):
    """Offers the $SAPR lane first, and with `only_sapr` nothing else."""

    only_sapr = False

    def v2(self):
        offer = super().v2()
        sapr = [lane for lane in offer["accepts"] if (lane.get("extra") or {}).get("quote")]
        rest = [] if self.only_sapr else [lane for lane in offer["accepts"] if lane not in sapr]
        return {**offer, "accepts": sapr + rest}


def test_sapr_is_paid_only_when_named(owner):
    api = SaprFirst(chain_id=99901, controllers={VAULT: owner.address}, approved=[owner.address])
    client = SapperClient(api_url="https://api.test", http=api.client())
    q = client.quote()
    assert q.lanes[0].kind == "sapr" and q.price_label == "25 USDC on Base"
    assert client.scan(VAULT, owner).paid == "25 USDC on Base"
    assert client.scan(VAULT, owner, lane="sapr").paid == "5,000,000 $SAPR on Elysium (20 USDC of value)"

    api.only_sapr = True
    counting = Counting(owner)
    with pytest.raises(SapperError) as e:
        client.scan(VAULT, counting)
    assert e.value.code == "no_lane" and 'pass lane="sapr"' in str(e.value) and counting.calls == 0


def test_a_sapr_quote_for_another_amount_is_refused_before_signing(owner):
    class Drifting(FakeApi):
        def v2(self):
            offer = super().v2()
            for lane in offer["accepts"]:
                if (lane.get("extra") or {}).get("quote"):
                    lane["amount"] = str(10**30)
            return offer

    api = Drifting(chain_id=99901, controllers={VAULT: owner.address}, approved=[owner.address])
    client = SapperClient(api_url="https://api.test", http=api.client(), lane="sapr")
    counting = Counting(owner)
    with pytest.raises(SapperError) as e:
        client.scan(VAULT, counting)
    assert e.value.code == "quote_mismatch" and "Nothing was signed" in str(e.value)
    assert counting.calls == 0 and not posts(api)


def test_a_sapr_payment_whose_quote_expired_is_signed_again_once(owner):
    api, client = elysium(owner, {"lane": "sapr"}, approved=[owner.address], expire_first_quote=True)
    assert client.scan(VAULT, owner).paid == "5,000,000 $SAPR on Elysium (20 USDC of value)"
    first, second = (decode(p["headers"]["payment-signature"]) for p in posts(api))
    assert first["accepted"]["extra"]["quote"]["id"] == "q-1" and second["accepted"]["extra"]["quote"]["id"] != "q-1"


def test_a_started_scan_is_returned_when_the_lookup_of_its_payment_fails(owner):
    class LookupFails(FakeApi):
        def handle(self, request):
            if request.method == "GET" and re.fullmatch(r"/scan/[0-9a-f-]{36}", request.url.path):
                return httpx.Response(503, json={"error": "Upstream timeout."})
            return super().handle(request)

    api = LookupFails(controllers={VAULT: owner.address})
    order = SapperClient(api_url="https://api.test", http=api.client()).scan(VAULT, owner)
    assert list(api.orders) == [order.order] and order.payment_tx is None and order.paid == "25 USDG on Robinhood Chain"


@pytest.mark.parametrize("error, settled", [(httpx.ReadTimeout("timed out"), True), (httpx.RemoteProtocolError("closed"), True), (httpx.ConnectError("refused"), False)])
def test_a_lost_answer_to_a_payment_says_whether_it_may_have_settled(owner, error, settled):
    class Lost(FakeApi):
        def handle(self, request):
            res = super().handle(request)
            if request.method == "POST":
                raise error
            return res

    api = Lost(controllers={VAULT: owner.address})
    with pytest.raises(SapperError) as e:
        SapperClient(api_url="https://api.test", http=api.client()).scan(VAULT, owner)
    assert e.value.code == "unavailable"
    said = "The payment of 25 USDG on Robinhood Chain may have settled. Before you pay again, look for it in the transfers of"
    assert (said in str(e.value)) is settled and ("hello@sapperagents.com" in str(e.value)) is settled


def test_scan_time_pays_with_no_transfer_and_a_wallet_without_enough_is_told(owner):
    api, client = elysium(owner, scan_time={owner.address: 1})
    counting = Counting(owner)
    order = client.scan(VAULT, counting, pay="scan-time")
    assert (order.paid, order.payment_tx) == ("one scan of scan time", None)
    [post] = posts(api)
    assert post["headers"]["sapper-payment"] == "scan-time" and "payment-signature" not in post["headers"] and "x-payment" not in post["headers"]
    with pytest.raises(SapperError) as e:
        client.scan(VAULT, owner, pay="scan-time")
    assert e.value.code == "no_scan_time"


def test_nothing_is_signed_for_a_watched_contract_or_a_lane_above_the_limit(owner):
    counting = Counting(owner)
    api, client = connect(owner, watched=[VAULT])
    with pytest.raises(SapperError) as e:
        client.scan(VAULT, counting)
    assert e.value.code == "already_watched"
    dear_api, dear = connect(owner, price=30_000_000)
    with pytest.raises(SapperError) as e:
        dear.scan(VAULT, counting)
    assert e.value.code == "price_too_high"
    assert str(e.value) == "A scan costs $30 (30 USDG on Robinhood Chain), above this client's limit of $25. Nothing was signed."
    capped_api, capped = connect(owner, {"max_price": 24_999_999})
    with pytest.raises(SapperError) as e:
        capped.scan(VAULT, counting)
    assert "above this client's limit of $24.999999" in str(e.value)
    assert counting.calls == 0
    assert not posts(api) and not posts(dear_api) and not posts(capped_api)


def test_a_wallet_that_does_not_control_the_target_is_refused(owner):
    api, client = connect(owner, controllers={})
    with pytest.raises(SapperError) as e:
        client.scan(VAULT, owner)
    assert e.value.code == "not_controller" and "Nothing was charged" in str(e.value)
    assert not api.orders


def test_smart_account_and_unstable_signatures_are_caught_before_sending(owner):
    other = signer_from_account(Account.from_key("0x" + "11" * 32))

    class Smart:
        address = owner.address
        sign_message = staticmethod(owner.sign_message)
        sign_typed_data = staticmethod(other.sign_typed_data)

    for api, client in (connect(owner), elysium(owner, {"lane": "elysium"})):
        with pytest.raises(SapperError) as e:
            client.scan(VAULT, Smart())
        assert e.value.code == "unsupported_wallet"
        assert not posts(api)

    class Unstable:
        address = other.address
        n = 0

        def sign_message(self, m):
            Unstable.n += 1
            return other.sign_message(f"{m}{Unstable.n}")

        sign_typed_data = staticmethod(other.sign_typed_data)

    api, client = connect(owner)
    with pytest.raises(SapperError) as e:
        client.scan(VAULT, Unstable())
    assert e.value.code == "unstable_signature"
    assert not posts(api)

    # ERC-1271 and ERC-6492 signatures come in every length; a 65-byte one may not recover at all.
    for signature in ("0x" + "11" * 97, "0x" + "11" * 200, "0x" + "11" * 64 + "1b", "0x1234"):

        class Contract:
            address = owner.address
            sign_message = staticmethod(owner.sign_message)

            def sign_typed_data(self, *a, signature=signature):
                return signature

        api, client = connect(owner)
        with pytest.raises(SapperError) as e:
            client.scan(VAULT, Contract())
        assert e.value.code == "unsupported_wallet" and not posts(api)


def test_results_carry_found_and_severity_only_and_the_report_opens_for_the_buyer(owner, vectors):
    api, client = connect(owner)
    order = client.scan(VAULT, owner).order
    r = client.scan_result(order)
    assert (r.status, r.done, r.found, r.advisory, r.severity, r.report_ready) == ("queued", False, None, False, None, False)
    with pytest.raises(SapperError) as e:
        client.open_report(order, owner)
    assert e.value.code == "not_ready"

    api.confirm(order, "Critical")
    r = client.scan_result(order)
    assert (r.status, r.done, r.found, r.severity, r.report_ready, r.sealed_to) == ("finding", True, True, "Critical", True, vectors["publicKey"])
    assert "owner check" not in json.dumps(r.__dict__)
    assert client.open_report(order, owner)["title"] == "Withdraw lost its owner check"
    stranger = signer_from_account(Account.from_key("0x" + "22" * 32))
    with pytest.raises(SapperError) as e:
        client.open_report(order, stranger)
    assert e.value.code == "wrong_key"


def test_an_order_id_with_anything_around_it_is_refused_before_a_request(owner):
    api, client = connect(owner)
    for bad in ("3f1c2a9e-8b7d-4c6e-9a51-2d0e7b4f6a10\n", " 3f1c2a9e-8b7d-4c6e-9a51-2d0e7b4f6a10", None):
        with pytest.raises(SapperError) as e:
            client.scan_result(bad)
        assert e.value.code == "not_found"
    assert not api.calls


def test_an_advisory_is_done_and_found_and_says_no_replay_confirmed_it(owner):
    api, client = connect(owner)
    order = client.scan(VAULT, owner).order
    api.orders[order]["status"] = "advisory"
    with pytest.raises(SapperError) as e:
        client.open_report(order, owner)
    assert e.value.code == "not_ready" and str(e.value) == "The report is still being sealed. Try again shortly."
    api.confirm(order, "High", "advisory")
    r = client.scan_result(order)
    assert (r.status, r.done, r.found, r.advisory, r.severity, r.report_ready) == ("advisory", True, True, True, "High", True)


def test_wait_for_result_follows_the_scan_to_the_end(owner):
    api, client = connect(owner)
    order = client.scan(VAULT, owner).order
    seen = []

    def update(r):
        seen.append(r.status)
        if r.status == "queued":
            api.orders[order]["status"] = "clear"

    r = client.wait_for_result(order, interval=0.01, on_update=update)
    assert (r.done, r.found) == (True, False) and seen == ["queued", "clear"]


def test_clients_close_only_the_http_clients_they_created(vectors):
    account = Account.from_key(vectors["privateKey"])
    with SapperClient() as client, AccountSigner(account) as signer:
        pass
    assert client._http.is_closed and signer._http.is_closed
    given = httpx.Client()
    with SapperClient(http=given), AccountSigner(account, http=given):
        pass
    assert not given.is_closed
    given.close()


SECRET_RPC = "https://rpc.test/v2/SECRETKEY"


@pytest.mark.parametrize(
    "answer",
    [
        httpx.ConnectError("connection refused"),
        httpx.Response(401, text="<html>unauthorized</html>"),
        httpx.Response(200, text="not json"),
        httpx.Response(200, json=["not", "an", "object"]),
        httpx.Response(200, json={"jsonrpc": "2.0", "id": 1, "error": "rate limited"}),
        httpx.Response(200, json={"jsonrpc": "2.0", "id": 1, "error": {"code": -32005, "message": "rate limited"}}),
        httpx.Response(200, json={"jsonrpc": "2.0", "id": 1}),
        httpx.Response(200, json={"jsonrpc": "2.0", "id": 1, "result": None}),
    ],
    ids=["refused", "http 401", "not json", "not an object", "string error", "error object", "no result", "not a quantity"],
)
def test_rpc_failures_are_sapper_errors_that_never_name_the_endpoint(vectors, answer):
    def node(request):
        if isinstance(answer, Exception):
            raise answer
        return answer

    signer = AccountSigner(Account.from_key(vectors["privateKey"]), {99901: SECRET_RPC}, http=httpx.Client(transport=httpx.MockTransport(node)))
    with pytest.raises(SapperError) as e:
        signer.send_transaction({"chainId": 99901, "to": ASSET, "data": "0x095ea7b3"})
    assert e.value.code in ("unavailable", "request_failed") and str(e.value).startswith("eth_gasPrice failed: ")
    assert "SECRETKEY" not in str(e.value) and str(e.value).endswith("Nothing was charged.")


def test_a_malformed_rpc_url_or_receipt_is_a_sapper_error(vectors):
    account = Account.from_key(vectors["privateKey"])
    with AccountSigner(account, {99901: SECRET_RPC + "\n"}) as signer:
        with pytest.raises(SapperError) as e:
            signer.send_transaction({"chainId": 99901, "to": ASSET, "data": "0x095ea7b3"})
    assert e.value.code == "unavailable" and "InvalidURL" in str(e.value) and "SECRETKEY" not in str(e.value)

    results = {"eth_gasPrice": "0x1", "eth_getTransactionCount": "0x0", "eth_estimateGas": "0x5208", "eth_maxPriorityFeePerGas": "0x1", "eth_sendRawTransaction": "0x" + "ab" * 32, "eth_getTransactionReceipt": {"blockNumber": "0x1"}}
    node = httpx.MockTransport(lambda r: httpx.Response(200, json={"jsonrpc": "2.0", "id": 1, "result": results[json.loads(r.content)["method"]]}))
    with pytest.raises(SapperError) as e:
        AccountSigner(account, {99901: SECRET_RPC}, http=httpx.Client(transport=node)).send_transaction({"chainId": 99901, "to": ASSET, "data": "0x095ea7b3"})
    assert e.value.code == "request_failed" and "has no status" in str(e.value)


ORDER = r"/scan/[0-9a-f-]{36}"


@pytest.mark.parametrize(
    "pattern, answer, call",
    [
        (r"/contracts/.*", httpx.Response(200, json={"address": VAULT}), lambda c, s: c.status(VAULT)),
        (r"/contracts/.*", httpx.Response(200, json=["watched"]), lambda c, s: c.status(VAULT)),
        (r"/chains", httpx.Response(200, json={"settlement": 4663, "chains": [{"id": 4663}]}), lambda c, s: c.status(VAULT)),
        (r"/scan/quote", httpx.Response(200, json={"paymentRequired": {"accepts": ["base"]}}), lambda c, s: c.quote()),
        (r"/scan/challenge", httpx.Response(200, json={"challenge": "0x01"}), lambda c, s: c.scan(VAULT, s)),
        (ORDER, httpx.Response(200, json={"order": "3f1c2a9e-8b7d-4c6e-9a51-2d0e7b4f6a10"}), lambda c, s: c.scan_result("3f1c2a9e-8b7d-4c6e-9a51-2d0e7b4f6a10")),
        (ORDER, httpx.Response(200, json={"status": "finding", "disclosure": "not a sealed box"}), lambda c, s: c.open_report("3f1c2a9e-8b7d-4c6e-9a51-2d0e7b4f6a10", s)),
    ],
    ids=["status fields", "status list", "chain list", "quote", "challenge", "scan order", "report"],
)
def test_answers_in_an_unexpected_form_are_failed_requests(owner, pattern, answer, call):
    api, client = connect(owner, answers={pattern: answer})
    with pytest.raises(SapperError) as e:
        call(client, owner)
    assert e.value.code == "request_failed" and str(e.value).startswith("The ") and "from Sapper" in str(e.value)


def test_a_started_scan_without_an_order_id_says_it_was_paid(owner):
    _, client = connect(owner, answers={r"/scan": httpx.Response(202, json={"status": "queued"})})
    with pytest.raises(SapperError) as e:
        client.scan(VAULT, owner)
    assert e.value.code == "request_failed" and "paid with 25 USDG on Robinhood Chain" in str(e.value) and "hello@sapperagents.com" in str(e.value)


def test_a_malformed_api_url_is_a_sapper_error():
    with SapperClient(api_url="https://api.test\n") as client:
        with pytest.raises(SapperError) as e:
            client.status(VAULT)
    assert e.value.code == "unavailable"


@pytest.mark.skipif(not shutil.which("anvil"), reason="needs anvil on PATH")
def test_the_account_signer_sends_an_approval_over_json_rpc_and_waits_for_it():
    port = 18000 + os.getpid() % 1000
    node = subprocess.Popen(["anvil", "--port", str(port), "--chain-id", "99901", "--silent"])
    try:
        url = f"http://127.0.0.1:{port}"
        for _ in range(100):
            try:
                httpx.post(url, json={"jsonrpc": "2.0", "id": 1, "method": "eth_chainId", "params": []})
                break
            except httpx.HTTPError:
                time.sleep(0.05)
        # Anvil's first development key.
        with signer_from_account(Account.from_key("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"), {99901: url}) as signer:
            tx_hash = signer.send_transaction({"chainId": 99901, "to": "0x000000000000000000000000000000000000dEaD", "data": "0x095ea7b3"})
            receipt = httpx.post(url, json={"jsonrpc": "2.0", "id": 1, "method": "eth_getTransactionReceipt", "params": [tx_hash]}).json()["result"]
            assert int(receipt["status"], 16) == 1 and receipt["from"].lower() == signer.address.lower()
            with pytest.raises(SapperError) as e:
                signer.send_transaction({"chainId": 8453, "to": "0x000000000000000000000000000000000000dEaD", "data": "0x"})
            assert e.value.code == "approval_needed"
    finally:
        node.terminate()
        node.wait()


ANVIL_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"
RULE = {"id": "assets-floor", "description": "Assets stay above 12 ETH", "lhs": {"call": {"target": VAULT, "fn": "totalAssets() view returns (uint256)", "args": []}}, "op": ">=", "rhs": {"const": "12000000000000000000"}}


@pytest.mark.parametrize("pay", ["scan_time", None, "Scan-Time", "card"])
def test_pay_takes_only_the_documented_modes_and_refuses_before_any_request(owner, pay):
    api, client = connect(owner, scan_time={owner.address: 5})
    counting = Counting(owner)
    with pytest.raises(SapperError) as e:
        client.scan(VAULT, counting, pay=pay)
    assert e.value.code == "invalid_pay" and 'pay="x402"' in str(e.value) and 'pay="scan-time"' in str(e.value)
    assert counting.calls == 0 and not api.calls


def test_a_route_sapper_has_not_opened_yet_is_unavailable_and_says_when_it_opens(owner):
    for answer in (httpx.Response(404, text="404 Not Found"), httpx.Response(404)):
        api, client = connect(owner, answers={r"/chains": answer, r"/contracts/.*": answer})
        for call in (lambda c: c.status(VAULT), lambda c: c.status(VAULT, 4663), lambda c: c.home()):
            with pytest.raises(SapperError) as e:
                call(client)
            assert (e.value.code, e.value.status) == ("unavailable", 404)
            assert str(e.value) == "This part of Sapper's API opens with the Elysium release. https://api.test does not offer it yet."
    _, client = connect(owner, answers={r"/contracts/.*": httpx.Response(404, json={"error": "Unknown chain."})})
    with pytest.raises(SapperError) as e:
        client.status(VAULT, 1)
    assert (e.value.code, str(e.value)) == ("not_found", "Unknown chain.")


def production(settles_on=4663, **client):
    """Sapper's API with /scan/quote answering for the chain it settles on and /chains not answering."""
    api = FakeApi(chain_id=settles_on, answers={r"/chains": httpx.Response(404, text="404 Not Found")})
    return api, SapperClient(http=api.client(), **client)


def test_the_quote_works_while_the_chain_list_is_not_open(owner):
    api, client = production(chain_id=4663)
    q = client.quote()
    assert (q.chain_id, q.chain, q.price, q.price_label, [lane.kind for lane in q.lanes]) == (4663, "Robinhood Chain", 25_000_000, "25 USDG on Robinhood Chain", ["home"])
    assert client.api_url == "https://api.sapperagents.com"

    # Without a chain_id, the default API's own chain is used: Elysium, and only for a lane on that chain.
    _, client = production(settles_on=99901)
    q = client.quote()
    assert (q.chain_id, q.chain, q.price, q.price_label) == (99901, "Elysium", 25_000_000, "25 USDC on Base")
    assert [(lane.kind, lane.chain_id, lane.label) for lane in q.lanes] == [
        ("base", 8453, "25 USDC on Base"),
        ("elysium", 99901, "25 USDC on Elysium"),
        ("sapr", 99901, "5,000,000 $SAPR on Elysium (20 USDC of value)"),
    ]
    _, client = production()
    with pytest.raises(SapperError) as e:
        client.quote()
    assert e.value.code == "no_lane" and str(e.value) == "Sapper's offer asks for a payment on Robinhood Chain, and this client pays Sapper on Elysium. Nothing was signed."
    elsewhere = {**FakeApi().unpaid(), "accepts": [{**FakeApi().home_lane, "network": "eip155:1"}]}
    api = FakeApi(answers={r"/chains": httpx.Response(404, text="404 Not Found"), r"/scan/quote": httpx.Response(200, json=elsewhere)})
    with pytest.raises(SapperError) as e:
        SapperClient(http=api.client()).quote()
    assert e.value.code == "no_lane" and str(e.value) == "Sapper's offer asks for a payment on chain 1, and this client pays Sapper on Elysium. Nothing was signed."

    # Another API, and no chain_id: the client cannot tell which chain the lane pays on.
    api = FakeApi(answers={r"/chains": httpx.Response(404, text="404 Not Found")})
    with pytest.raises(SapperError) as e:
        SapperClient(api_url="https://api.test", http=api.client()).quote()
    assert e.value.code == "unavailable" and "SapperClient(chain_id=4663)" in str(e.value) and str(e.value).endswith("Nothing was signed.")


def test_once_the_chain_list_answers_it_pins_the_quote_over_chain_id(owner):
    api, client = connect(owner, {"chain_id": 99901})
    q = client.quote()
    assert (q.chain_id, [lane.kind for lane in q.lanes]) == (4663, ["home"])
    assert [c["path"] for c in api.calls] == ["/scan/quote", "/chains"]


def test_addresses_in_one_case_are_taken_mixed_case_must_pass_eip55_and_answers_come_back_checksummed(owner):
    api, client = connect(owner, watched=[VAULT])
    for written in (VAULT.lower(), "0x" + VAULT[2:].upper(), VAULT):
        assert client.status(written).address == VAULT
    assert all(c["path"].endswith(VAULT.lower()) for c in api.calls if c["path"].startswith("/contracts/"))
    flipped = VAULT[:3] + VAULT[3].swapcase() + VAULT[4:]
    calls = len(api.calls)
    with pytest.raises(SapperError) as e:
        client.status(flipped)
    assert e.value.code == "invalid_address" and str(e.value).startswith(f"{flipped} fails its EIP-55 checksum") and len(api.calls) == calls

    api, client = connect(owner)
    order = client.scan(VAULT.lower(), owner)
    assert order.target == VAULT and client.scan_result(order.order).target == VAULT
    assert posts(api)[0]["body"]["target"] == VAULT.lower()


@pytest.mark.parametrize("raw", [ANVIL_KEY, ANVIL_KEY[2:], f"  {ANVIL_KEY}\n", "0X" + ANVIL_KEY[2:].upper()])
def test_a_key_is_read_with_or_without_0x_and_whitespace_around_it(monkeypatch, raw):
    monkeypatch.setenv("SAPPER_PRIVATE_KEY", raw)
    assert signer_from_env().address == "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266"
    assert signer_from_key(raw).address == "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266"


@pytest.mark.parametrize("raw", ["0x1234", "not a key", ANVIL_KEY[:-1], ANVIL_KEY + "00", ANVIL_KEY[:-1] + "g", "0x" + "0" * 64, "0x" + "f" * 64, "hunter2"])
def test_a_malformed_key_is_refused_without_repeating_it(monkeypatch, raw):
    monkeypatch.setenv("SAPPER_PRIVATE_KEY", raw)
    for make in (signer_from_env, lambda: signer_from_key(raw)):
        with pytest.raises(SapperError) as e:
            make()
        assert e.value.code == "invalid_key" and raw.strip()[2:] not in str(e.value) and raw.strip() not in str(e.value)
        assert e.value.__cause__ is None and e.value.__context__ is None


def test_an_unset_key_variable_is_refused_and_a_bad_rpc_chain_named(monkeypatch):
    monkeypatch.delenv("SAPPER_PRIVATE_KEY", raising=False)
    with pytest.raises(SapperError) as e:
        signer_from_env()
    assert e.value.code == "no_key" and str(e.value).startswith("SAPPER_PRIVATE_KEY is not set.")
    monkeypatch.setenv("AGENT_KEY", " ")
    with pytest.raises(SapperError) as e:
        signer_from_env("AGENT_KEY")
    assert e.value.code == "no_key"
    monkeypatch.setenv("AGENT_KEY", ANVIL_KEY)
    monkeypatch.setenv("SAPPER_RPC_URL", "https://rpc.test")
    monkeypatch.setenv("SAPPER_RPC_CHAIN_ID", "elysium")
    with pytest.raises(SapperError) as e:
        signer_from_env("AGENT_KEY")
    assert e.value.code == "invalid_rpc"
    monkeypatch.setenv("SAPPER_RPC_CHAIN_ID", "99901")
    assert signer_from_env("AGENT_KEY")._rpcs[99901] == "https://rpc.test"


def test_a_missing_signer_or_a_raw_account_is_refused_with_the_constructor_to_use(owner):
    api, client = connect(owner)
    account = Account.from_key(ANVIL_KEY)
    for given, hint in ((None, "signer_from_key(key)"), (account, "signer_from_account(account)"), (ANVIL_KEY, "signer_from_key(key)"), (object(), "signer_from_key(key)")):
        with pytest.raises(SapperError) as e:
            client.scan(VAULT, given)
        assert e.value.code == "invalid_signer" and hint in str(e.value) and ANVIL_KEY[2:] not in str(e.value)
    with pytest.raises(SapperError) as e:
        client.open_report("3f1c2a9e-8b7d-4c6e-9a51-2d0e7b4f6a10", account)
    assert e.value.code == "invalid_signer"
    with pytest.raises(SapperError) as e:
        signer_from_account(ANVIL_KEY)
    assert e.value.code == "invalid_signer" and "signer_from_key(key)" in str(e.value) and ANVIL_KEY[2:] not in str(e.value)
    assert not api.calls


def test_errors_show_the_api_url_without_user_info_or_path():
    def refuse(request):
        raise httpx.ConnectError("connection refused")

    for url, shown in (("http://u:hunter2@127.0.0.1:1/SECRETKEY123", "http://127.0.0.1:1"), ("https://api.test/v1?key=SECRETKEY123", "https://api.test"), ("api.sapperagents.com", "the API URL given")):
        with SapperClient(api_url=url, chain_id=4663, http=httpx.Client(transport=httpx.MockTransport(refuse))) as client:
            with pytest.raises(SapperError) as e:
                client.status(VAULT)
        assert e.value.code == "unavailable" and str(e.value).startswith(f"Could not reach Sapper at {shown}: ")
        assert "hunter2" not in str(e.value) and "SECRETKEY123" not in str(e.value)


@pytest.mark.parametrize(
    "rules, said",
    [
        ([{"foo": 1}], "Rule 1 has foo, which a rule does not take."),
        (["not a rule"], "Rule 1 is a str."),
        ({"id": "x"}, "rules is a dict; pass a list of rules."),
        ([{**RULE, "id": "Assets Floor"}], "Rule 1: id is 2 to 64 lowercase letters"),
        ([{**RULE, "rhs": {"const": "12 ether"}}], "Rule 1, rhs: const is an integer written as a decimal string"),
        ([{**RULE, "rhs": {"const": 12}}], "Rule 1, rhs: const is an integer written as a decimal string"),
        ([{**RULE, "lhs": {"call": {"target": "0x1234", "fn": "totalAssets()"}}}], "Rule 1, lhs: the call's target is not a contract address."),
        ([{**RULE, "lhs": {"value": "1"}}], "Rule 1, lhs is neither a call"),
        ([{**RULE, "op": "=>"}], "Rule 1: op is one of == != >= <= > <."),
        ([{k: v for k, v in RULE.items() if k != "rhs"}], "Rule 1 has no rhs."),
        ([RULE, {**RULE, "severity": "Severe"}], "Rule 2: severity is Critical, High, Medium or Low"),
        ([RULE] * 33, "A scan tests at most 32 rules, and these are 33."),
    ],
)
def test_rules_outside_the_documented_shape_are_refused_before_any_request(owner, rules, said):
    api, client = connect(owner)
    counting = Counting(owner)
    with pytest.raises(SapperError) as e:
        client.scan(VAULT, counting, rules=rules)
    assert e.value.code == "invalid_rules" and str(e.value).startswith(said) and str(e.value).endswith("Nothing was signed.")
    assert counting.calls == 0 and not api.calls


def test_rule_objects_and_dicts_are_sent_in_the_apis_shape(owner):
    api, client = connect(owner)
    rule = Rule(id="assets-floor", description="Assets stay above 12 ETH", lhs={"call": {"target": VAULT, "fn": "totalAssets() view returns (uint256)"}}, op=">=", rhs={"const": "12000000000000000000"})
    client.scan(VAULT, owner, rules=[rule, {**RULE, "id": "assets-floor-2", "severity": "High"}])
    sent = posts(api)[0]["body"]["rules"]
    assert sent == [RULE, {**RULE, "id": "assets-floor-2", "severity": "High"}]


def test_wait_for_result_times_out_with_the_order_and_how_to_keep_waiting(owner):
    _, client = connect(owner)
    order = client.scan(VAULT, owner).order
    with pytest.raises(SapperError) as e:
        client.wait_for_result(order, timeout=0.05, interval=0.01)
    assert e.value.code == "timed_out"
    assert str(e.value) == f'Scan {order} is not done after 0.05 seconds: waiting for a scanner. It keeps running. Call wait_for_result("{order}") to keep waiting, or scan_result("{order}") to check it once.'


def test_a_second_412_after_the_approval_was_sent_names_its_transaction(owner):
    api, client = elysium(owner, {"lane": "elysium"})

    class Sending(Counting):
        def send_transaction(self, tx):
            self.sent.append(tx)
            return "0x" + "ef" * 32

    sending = Sending(owner)
    with pytest.raises(SapperError) as e:
        client.scan(VAULT, sending, approve=True)
    assert e.value.code == "approval_needed" and len(sending.sent) == 1
    assert str(e.value) == f"The Permit2 approval was sent in 0x{'ef' * 32} and Sapper does not see it yet. Nothing was charged. Scan again once it confirms."
    assert not api.orders


def test_odd_answers_are_worded_for_what_happened(owner):
    for body in (httpx.Response(200), httpx.Response(200, json={"chains": []})):
        _, client = connect(owner, answers={r"/chains": body})
        with pytest.raises(SapperError) as e:
            client.home()
        assert (e.value.code, str(e.value)) == ("request_failed", "The chain list from Sapper does not name the chain it settles on.")
    _, client = connect(owner, answers={r"/chains": httpx.Response(200, text="<html>")})
    with pytest.raises(SapperError) as e:
        client.home()
    assert str(e.value) == "The answer from Sapper (HTTP 200) is not JSON."

    _, client = connect(owner, answers={r"/scan": httpx.Response(200)})
    with pytest.raises(SapperError) as e:
        client.scan(VAULT, owner)
    assert e.value.code == "request_failed" and str(e.value).startswith("The scan request failed: HTTP 200, with no order id. The payment of 25 USDG on Robinhood Chain may have settled.")


def test_dollars_and_max_price_take_whole_non_negative_micro_dollars():
    assert (dollars(0), dollars(25_000_000), dollars(24_999_999)) == ("$0", "$25", "$24.999999")
    for bad in (-1, 1.5, True, "25"):
        with pytest.raises(ValueError):
            dollars(bad)
    for bad in (-1, "25000000", None, 25_000_000.5, True):
        with pytest.raises(SapperError) as e:
            SapperClient(max_price=bad)
        assert e.value.code == "invalid_max_price" and "micro-dollars" in str(e.value)
    assert SapperClient(max_price=0).max_price == 0
