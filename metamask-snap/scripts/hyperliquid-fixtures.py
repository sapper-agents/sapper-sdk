# Writes test/fixtures/hyperliquid.json: the EIP-712 payloads Hyperliquid's official Python SDK asks a
# wallet to sign, produced by the SDK's own Exchange methods and signing helpers, each with the SDK's
# signature over it. The tests recover the signer from every payload, so a fixture that no longer
# hashes to what the SDK signed fails.
#
# Five types have no builder in the SDK. Their type lists come from Hyperliquid's own web app
# (app.hyperliquid.xyz) and docs, as recorded in SOURCES, and are signed with the SDK's generic
# sign_user_signed_action, which builds the same domain as every other user-signed action.
#
#   git clone https://github.com/hyperliquid-dex/hyperliquid-python-sdk <sdk>
#   git -C <sdk> checkout 4e436273ab1bec32ca9cd78918f203daaf4fc0a5
#   python3 -m venv <venv> && <venv>/bin/pip install "eth-account>=0.10,<0.14" "eth-utils>=2.1,<6" \
#     "msgpack>=1.0.5,<2" "requests>=2.31,<3" "websocket-client>=1.5.1,<2" typing_extensions
#   <venv>/bin/python -I scripts/hyperliquid-fixtures.py <sdk> test/fixtures/hyperliquid.json
import copy
import json
import subprocess
import sys

SDK_COMMIT = "4e436273ab1bec32ca9cd78918f203daaf4fc0a5"

sdk, out = sys.argv[1], sys.argv[2]
commit = subprocess.run(["git", "-C", sdk, "rev-parse", "HEAD"], capture_output=True, text=True, check=True).stdout.strip()
if commit != SDK_COMMIT:
    sys.exit(f"SDK checkout is at {commit}, expected {SDK_COMMIT}")
sys.path.insert(0, sdk)

import eth_account  # noqa: E402
import hyperliquid.exchange as exchange_module  # noqa: E402
from hyperliquid.exchange import Exchange  # noqa: E402
from hyperliquid.utils import constants, signing  # noqa: E402

# 2026-11-30 00:00 UTC. Every action of this run uses it as nonce or time.
NOW = 1795996800000
DAY = 86_400_000

# Anvil's first published development key. Nothing here is a secret.
WALLET = eth_account.Account.from_key("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80")
AGENT_KEY = "59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d"
DESTINATION = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8"
VALIDATOR = "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc"
BUILDER = "0x90f79bf6eb2c4f870365e785982e1f101e93b906"
SUB_ACCOUNT = "0x15d34aaf54267db7d7c367839aaf71a00a2c6a65"
MULTI_SIG_USER = "0x9965507d1a55bcc2695c58ba16fb37d819b0a4dc"
AUTHORIZED = ["0x976ea74026e726554db657fa54763abd0c3a0aa9", "0x14dc79964da2c08b23698b3d3cc7ca32193d9955", WALLET.address.lower()]
TRADING_USER = "0x23618e81e3f5cdf7f54c3d65f7fbc0abf5b21e8f"

# Where each type list the SDK does not define was read, 2026-11-30.
APP = "app.hyperliquid.xyz/assets/config-_mD74-kR.js"
STAKE = "app.hyperliquid.xyz/assets/StakeTokensModal-BcPNWF9I.js"
FEES = "hyperliquid-docs/trading/fees#staking-linking"
SOURCES = {
    "HyperliquidTransaction:CDeposit": STAKE,
    "HyperliquidTransaction:CWithdraw": STAKE,
    "HyperliquidTransaction:SendToEvmWithData": APP,
    "HyperliquidTransaction:LinkStakingUser": APP,
    "HyperliquidTransaction:StakingLinkDisableTradingUser": FEES,
}
CHAIN = {"name": "hyperliquidChain", "type": "string"}
NONCE = {"name": "nonce", "type": "uint64"}
TYPES = {
    "HyperliquidTransaction:CDeposit": [CHAIN, {"name": "wei", "type": "uint64"}, NONCE],
    "HyperliquidTransaction:CWithdraw": [CHAIN, {"name": "wei", "type": "uint64"}, NONCE],
    "HyperliquidTransaction:SendToEvmWithData": [
        CHAIN,
        {"name": "token", "type": "string"},
        {"name": "amount", "type": "string"},
        {"name": "sourceDex", "type": "string"},
        {"name": "destinationRecipient", "type": "string"},
        {"name": "addressEncoding", "type": "string"},
        {"name": "destinationChainId", "type": "uint32"},
        {"name": "gasLimit", "type": "uint64"},
        {"name": "data", "type": "bytes"},
        NONCE,
    ],
    "HyperliquidTransaction:LinkStakingUser": [
        CHAIN,
        {"name": "user", "type": "address"},
        {"name": "isFinalize", "type": "bool"},
        NONCE,
    ],
    # The docs give the payload as {tradingUser: String, nonce: Number}.
    "HyperliquidTransaction:StakingLinkDisableTradingUser": [CHAIN, {"name": "tradingUser", "type": "string"}, NONCE],
}

captured = []
sign_inner = signing.sign_inner


# A copy, because approve_agent deletes agentName from the action after signing an empty one.
def capture(wallet, data):
    signature = sign_inner(wallet, data)
    captured.append((copy.deepcopy(data), signature))
    return signature


signing.sign_inner = capture
exchange_module.get_timestamp_ms = lambda: NOW
exchange_module.secrets.token_hex = lambda _: AGENT_KEY


def exchange(base_url=constants.MAINNET_API_URL, vault_address=None):
    # The constructor fetches market metadata; nothing used here needs it.
    ex = Exchange.__new__(Exchange)
    ex.wallet = WALLET
    ex.base_url = base_url
    ex.vault_address = vault_address
    ex.account_address = None
    ex.expires_after = None
    ex._post_action = lambda action, signature, nonce: None
    return ex


def jsonable(value):
    if isinstance(value, (bytes, bytearray)):
        return "0x" + bytes(value).hex()
    if isinstance(value, dict):
        return {k: jsonable(v) for k, v in value.items()}
    if isinstance(value, list):
        return [jsonable(v) for v in value]
    return value


fixtures = []


def record(name, call, source):
    captured.clear()
    call()
    if len(captured) != 1:
        raise RuntimeError(f"{name}: expected one signature, got {len(captured)}")
    data, signature = captured[0]
    fixtures.append(
        {
            "name": name,
            "source": source,
            "signer": WALLET.address.lower(),
            "typedData": jsonable(data),
            "signature": "0x" + signature["r"][2:].rjust(64, "0") + signature["s"][2:].rjust(64, "0") + format(signature["v"], "02x"),
        }
    )


mainnet, testnet = exchange(), exchange(constants.TESTNET_API_URL)
sub = exchange(vault_address=SUB_ACCOUNT)
sdk = lambda method: f"Exchange.{method}"  # noqa: E731

record("approveAgent unnamed", lambda: mainnet.approve_agent(), sdk("approve_agent"))
record("approveAgent named", lambda: testnet.approve_agent("market maker"), sdk("approve_agent"))
record("approveAgent named with expiry", lambda: mainnet.approve_agent(f"sapper bot valid_until {NOW + 90 * DAY}"), sdk("approve_agent"))
record("approveAgent unnamed with expiry", lambda: mainnet.approve_agent(f" valid_until {NOW + 30 * DAY}"), sdk("approve_agent"))
record("approveBuilderFee", lambda: mainnet.approve_builder_fee(BUILDER, "0.1%"), sdk("approve_builder_fee"))
record("usdSend", lambda: mainnet.usd_transfer(1250.5, DESTINATION), sdk("usd_transfer"))
record("spotSend", lambda: mainnet.spot_transfer(0.1, DESTINATION, "PURR:0xc1fb593aeffbeb02f85e0308e9956a90"), sdk("spot_transfer"))
record("withdraw", lambda: mainnet.withdraw_from_bridge(100.0, DESTINATION), sdk("withdraw_from_bridge"))
record("usdClassTransfer to perps", lambda: mainnet.usd_class_transfer(25.0, True), sdk("usd_class_transfer"))
record("usdClassTransfer to spot from a sub-account", lambda: sub.usd_class_transfer(7.25, False), sdk("usd_class_transfer"))
record("sendAsset perps to spot", lambda: mainnet.send_asset(DESTINATION, "", "spot", "USDC", 10.0), sdk("send_asset"))
record("sendAsset from a sub-account to a named dex", lambda: sub.send_asset(DESTINATION, "spot", "xyz", "USDC", 3.0), sdk("send_asset"))
record("userDexAbstraction", lambda: mainnet.user_dex_abstraction(WALLET.address, True), sdk("user_dex_abstraction"))
record("userSetAbstraction", lambda: mainnet.user_set_abstraction(WALLET.address, "portfolioMargin"), sdk("user_set_abstraction"))
record("tokenDelegate", lambda: mainnet.token_delegate(VALIDATOR, 250_000_000, False), sdk("token_delegate"))
record("tokenDelegate undelegate", lambda: mainnet.token_delegate(VALIDATOR, 100_000_000, True), sdk("token_delegate"))
record("convertToMultiSigUser", lambda: mainnet.convert_to_multi_sig_user(AUTHORIZED, 2), sdk("convert_to_multi_sig_user"))
record(
    "multiSig",
    lambda: mainnet.multi_sig(
        MULTI_SIG_USER,
        {"type": "usdSend", "signatureChainId": "0x66eee", "hyperliquidChain": "Mainnet", "destination": DESTINATION, "amount": "5", "time": NOW},
        [],
        NOW,
    ),
    sdk("multi_sig"),
)
record(
    "sendAsset signed for a multi-sig account",
    lambda: signing.sign_multi_sig_user_signed_action_payload(
        WALLET,
        {
            "type": "sendAsset",
            "signatureChainId": "0x66eee",
            "hyperliquidChain": "Mainnet",
            "destination": DESTINATION,
            "sourceDex": "",
            "destinationDex": "",
            "token": "USDC",
            "amount": "100.0",
            "fromSubAccount": "",
            "nonce": NOW,
        },
        True,
        signing.SEND_ASSET_SIGN_TYPES,
        "HyperliquidTransaction:SendAsset",
        MULTI_SIG_USER,
        WALLET.address,
    ),
    "signing.sign_multi_sig_user_signed_action_payload",
)
record(
    "convertToMultiSigUser back to a normal account",
    lambda: signing.sign_multi_sig_user_signed_action_payload(
        WALLET,
        {"type": "convertToMultiSigUser", "signatureChainId": "0x66eee", "hyperliquidChain": "Mainnet", "signers": "null", "nonce": NOW},
        True,
        signing.CONVERT_TO_MULTI_SIG_USER_SIGN_TYPES,
        "HyperliquidTransaction:ConvertToMultiSigUser",
        MULTI_SIG_USER,
        WALLET.address,
    ),
    "signing.sign_multi_sig_user_signed_action_payload",
)


def l1(action, is_mainnet):
    return lambda: signing.sign_l1_action(WALLET, action, None, NOW, None, is_mainnet)


order = signing.order_wires_to_order_action(
    [signing.order_request_to_order_wire({"coin": "ETH", "is_buy": True, "sz": 0.2, "limit_px": 1800.0, "order_type": {"limit": {"tif": "Gtc"}}, "reduce_only": False}, 1)]
)
record("order", l1(order, True), "signing.sign_l1_action")
record("cancel on testnet", l1({"type": "cancel", "cancels": [{"a": 1, "o": 123}]}, False), "signing.sign_l1_action")


def user_signed(primary_type, action):
    return lambda: signing.sign_user_signed_action(WALLET, action, TYPES[primary_type], primary_type, True)


record("cDeposit", user_signed("HyperliquidTransaction:CDeposit", {"type": "cDeposit", "wei": 1_500_000_000, "nonce": NOW}), SOURCES["HyperliquidTransaction:CDeposit"])
record("cWithdraw", user_signed("HyperliquidTransaction:CWithdraw", {"type": "cWithdraw", "wei": 50_000_000, "nonce": NOW}), SOURCES["HyperliquidTransaction:CWithdraw"])
record(
    "sendToEvmWithData",
    user_signed(
        "HyperliquidTransaction:SendToEvmWithData",
        {
            "type": "sendToEvmWithData",
            "token": "USDC",
            "amount": "40",
            "sourceDex": "spot",
            "destinationRecipient": DESTINATION,
            "addressEncoding": "hex",
            "destinationChainId": 3,
            "gasLimit": 200000,
            "data": "0x",
            "nonce": NOW,
        },
    ),
    SOURCES["HyperliquidTransaction:SendToEvmWithData"],
)
record(
    "linkStakingUser request",
    user_signed("HyperliquidTransaction:LinkStakingUser", {"type": "linkStakingUser", "user": VALIDATOR, "isFinalize": False, "nonce": NOW}),
    SOURCES["HyperliquidTransaction:LinkStakingUser"],
)
record(
    "linkStakingUser finalize",
    user_signed("HyperliquidTransaction:LinkStakingUser", {"type": "linkStakingUser", "user": TRADING_USER, "isFinalize": True, "nonce": NOW}),
    SOURCES["HyperliquidTransaction:LinkStakingUser"],
)
record(
    "stakingLinkDisableTradingUser",
    user_signed("HyperliquidTransaction:StakingLinkDisableTradingUser", {"type": "stakingLinkDisableTradingUser", "tradingUser": TRADING_USER, "nonce": NOW}),
    SOURCES["HyperliquidTransaction:StakingLinkDisableTradingUser"],
)

# How app.hyperliquid.xyz builds its Enable Trading approval: the wallet's own chain as the signature chain,
# an unnamed agent and an expiry. Built with the SDK's payload helper from the app's fields.
app_action = {
    "hyperliquidChain": "Mainnet",
    "signatureChainId": "0xa4b1",
    "agentAddress": eth_account.Account.from_key(AGENT_KEY).address,
    "agentName": f" valid_until {NOW + 180 * DAY}",
    "nonce": NOW,
    "type": "approveAgent",
}
app_types = [CHAIN, {"name": "agentAddress", "type": "address"}, {"name": "agentName", "type": "string"}, NONCE]
record(
    "approveAgent as app.hyperliquid.xyz builds it",
    lambda: signing.sign_inner(WALLET, signing.user_signed_payload("HyperliquidTransaction:ApproveAgent", app_types, app_action)),
    f"signing.user_signed_payload with the fields of {APP}",
)

document = {
    "sdk": {"repository": "https://github.com/hyperliquid-dex/hyperliquid-python-sdk", "commit": SDK_COMMIT},
    "now": NOW,
    "fixtures": fixtures,
}
with open(out, "w") as f:
    json.dump(document, f, indent=2)
    f.write("\n")
print(f"{len(fixtures)} fixtures from SDK {SDK_COMMIT[:7]} to {out}")
