import assert from "node:assert/strict";
import { test } from "node:test";
import { getAddress, recoverTypedDataAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { encodeFunctionData, erc20Abi, maxUint256 } from "viem";
import { chainIdOf, checkApproval, costOf, eip3009Types, kindOf, PERMIT2, permit2Types, pickLane, readOffer, signPayment, X402_PERMIT2_PROXY } from "../lib/pay.mjs";

const account = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const TREASURY = "0x000000000000000000000000000000000000BEEF";
const USDC_ELYSIUM = "0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65";
const SAPR = "0x00000000000000000000000000000000000000cc";

// The door's offer with Elysium as home, in its order; then the home lane of a Robinhood Chain home.
const base = { scheme: "exact", network: "eip155:8453", amount: "25000000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: TREASURY, maxTimeoutSeconds: 600, extra: { name: "USD Coin", version: "2" } };
const usdc = { scheme: "exact", network: "eip155:99901", amount: "25000000", asset: USDC_ELYSIUM, payTo: TREASURY, maxTimeoutSeconds: 600, extra: { assetTransferMethod: "permit2", name: "USDC", version: "1" } };
const sapr = { scheme: "exact", network: "eip155:99901", amount: "5387566983263000000000000", asset: SAPR, payTo: TREASURY, maxTimeoutSeconds: 300, extra: { assetTransferMethod: "permit2", quote: { id: "b22edc4f-82d1-415a-a425-6e42090a803b", charged: "20000000", amount: "5387566983263000000000000", discountBps: 2000 } } };
const solana = { scheme: "exact", network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", amount: "25000000", asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", payTo: "F9s4v4sCurY7QbMNkqC26TmSQ1D6cCVbwsmkJoB68kgM", maxTimeoutSeconds: 60, extra: { feePayer: "2wKupLR9q6wXYppw8Gr2NvWxKBUqm4PPJKkQfoxHDBg4" } };
const usdg = { scheme: "exact", network: "eip155:4663", amount: "25000000", asset: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168", payTo: TREASURY, maxTimeoutSeconds: 600, extra: { name: "Global Dollar", version: "1" } };

test("lanes are named for --lane, and Solana is left to a Solana wallet", () => {
  assert.deepEqual([base, usdc, sapr, solana, usdg].map(kindOf), ["base", "elysium", "sapr", null, "home"]);
});

test("the default is the first lane on offer this helper can pay; --lane picks one", () => {
  assert.equal(pickLane({ accepts: [solana, usdc, sapr] }), usdc);
  assert.equal(pickLane({ accepts: [sapr, usdc] }), usdc);
  assert.throws(() => pickLane({ accepts: [sapr] }), /pays only with --lane sapr/);
  assert.throws(() => pickLane({ accepts: [{ ...sapr, amount: "1" }] }, "sapr"), /\$SAPR quote names a different amount/);
  assert.equal(costOf(sapr), 20_000_000n);
  const { amount, ...v1 } = { ...usdg, maxAmountRequired: usdg.amount };
  assert.deepEqual(readOffer({ x402Version: 1, accepts: [v1] }).accepts, [usdg]);
  assert.equal(pickLane({ accepts: [base, usdc, sapr, solana] }, "sapr"), sapr);
  assert.throws(() => pickLane({ accepts: [usdc] }, "base"), /does not offer the base lane/);
  assert.throws(() => pickLane({ accepts: [solana] }), /no lane this helper can pay/);
});

test("an EIP-3009 lane signs TransferWithAuthorization in the lane's own domain", async () => {
  for (const lane of [base, usdg]) {
    const { payment, nonce } = await signPayment(account, lane, 1_800_000_000);
    const a = payment.payload.authorization;
    assert.equal(payment.x402Version, 2);
    assert.deepEqual(payment.accepted, lane);
    assert.equal(a.nonce, nonce);
    assert.equal(a.to, getAddress(TREASURY));
    assert.equal(a.value, "25000000");
    const signer = await recoverTypedDataAddress({
      domain: { name: lane.extra.name, version: lane.extra.version, chainId: chainIdOf(lane), verifyingContract: getAddress(lane.asset) },
      types: eip3009Types,
      primaryType: "TransferWithAuthorization",
      message: { ...a, value: BigInt(a.value), validAfter: BigInt(a.validAfter), validBefore: BigInt(a.validBefore) },
      signature: payment.payload.signature,
    });
    assert.equal(signer, account.address);
  }
});

test("a Permit2 lane signs a witness transfer to the x402 proxy, paid to the lane's payee", async () => {
  for (const lane of [usdc, sapr]) {
    const now = 1_800_000_000;
    const { payment, nonce } = await signPayment(account, lane, now);
    const a = payment.payload.permit2Authorization;
    assert.equal(a.spender, X402_PERMIT2_PROXY);
    assert.deepEqual(a.permitted, { token: getAddress(lane.asset), amount: lane.amount });
    assert.equal(a.witness.to, getAddress(TREASURY));
    assert.ok(Number(a.witness.validAfter) <= now && Number(a.deadline) >= now + 60);
    assert.equal(nonce, `0x${BigInt(a.nonce).toString(16).padStart(64, "0")}`);
    assert.deepEqual(payment.accepted.extra, lane.extra);
    const signer = await recoverTypedDataAddress({
      domain: { name: "Permit2", chainId: 99901, verifyingContract: PERMIT2 },
      types: permit2Types,
      primaryType: "PermitWitnessTransferFrom",
      message: { permitted: { token: a.permitted.token, amount: BigInt(a.permitted.amount) }, spender: a.spender, nonce: BigInt(a.nonce), deadline: BigInt(a.deadline), witness: { to: a.witness.to, validAfter: BigInt(a.witness.validAfter) } },
      signature: payment.payload.signature,
    });
    assert.equal(signer, account.address);
  }
});

test("a signed payment is valid for 15 minutes at most, whatever the lane asks", async () => {
  const now = 1_800_000_000;
  for (const lane of [{ ...base, maxTimeoutSeconds: 86_400 }, { ...usdc, maxTimeoutSeconds: 86_400 }]) {
    const { payment } = await signPayment(account, lane, now);
    assert.equal(Number(payment.payload.authorization?.validBefore ?? payment.payload.permit2Authorization.deadline), now + 900);
  }
});

test("only the Permit2 approval of exactly the lane's amount, on its chain and without value, may be sent", () => {
  const approve = (spender, amount) => encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [spender, amount] });
  const exact = { chainId: 99901, to: USDC_ELYSIUM, data: approve(PERMIT2, 25_000_000n) };
  checkApproval(usdc, exact);
  for (const tx of [{ ...exact, data: approve(PERMIT2, maxUint256) }, { ...exact, data: approve("0x000000000000000000000000000000000000dead", 25_000_000n) }, { ...exact, chainId: 8453 }, { ...exact, to: SAPR }, { ...exact, value: "0x1" }]) {
    assert.throws(() => checkApproval(usdc, tx), /so nothing was sent/);
  }
});
