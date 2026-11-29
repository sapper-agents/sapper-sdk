import { expect, test } from "bun:test";
import { getAddress, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { DEFAULT_API_URL, dollarUnits, privateKey, SapperClient, SapperError, signerFromAccount, type SapperSigner } from "../src/index.js";
import ruleVectors from "../../../rule-vectors.json" with { type: "json" };
import vectors from "../../../test-vectors.json" with { type: "json" };
import { fakeApi, type FakeOptions } from "./fake-api.js";

const owner = privateKeyToAccount(vectors.privateKey as Hex);
const signer = signerFromAccount(owner);
const VAULT = getAddress("0x5fbdb2315678afecb367f032d93f642f64180aa3");
const vault = VAULT.toLowerCase();

const setup = (o: FakeOptions = {}, client: ConstructorParameters<typeof SapperClient>[0] = {}) => {
  const api = fakeApi({ controllers: { [vault]: owner.address }, ...o });
  return { api, client: new SapperClient({ apiUrl: "https://api.test", fetch: api.fetch, ...client }) };
};
const counting = () => {
  const calls = { signed: 0 };
  const wallet: SapperSigner = { ...signer, signMessage: (m) => (calls.signed++, signer.signMessage(m)), signTypedData: ((t: never) => (calls.signed++, signer.signTypedData(t))) as SapperSigner["signTypedData"] };
  return { calls, wallet };
};
const refusal = (fn: () => unknown) => {
  try {
    fn();
  } catch (err) {
    return err as SapperError;
  }
  throw new Error("nothing was refused");
};

test("the constructor refuses an option it does not take, without quoting a URL", () => {
  for (const [options, code, said] of [
    [{ lane: "bogus" }, "no_lane", 'Unknown lane "bogus". Use one of base, elysium, sapr, home'],
    [{ chainId: -1 }, "invalid_option", "chainId is a whole number above 0, such as 99901 for Elysium, not -1."],
    [{ chainId: "abc" }, "invalid_option", 'not "abc"'],
    [{ chainId: 1.5 }, "invalid_option", "not 1.5"],
    [{ apiUrl: "nope" }, "invalid_option", "apiUrl is an http or https URL"],
    [{ apiUrl: "ftp://user:SECRETKEY123@api.test" }, "invalid_option", "apiUrl is an http or https URL"],
  ] as const) {
    const err = refusal(() => new SapperClient(options as never));
    expect(err).toBeInstanceOf(SapperError);
    expect(err).toMatchObject({ code });
    expect(err.message).toContain(said);
    expect(err.message).not.toContain("SECRETKEY123");
  }
  expect(new SapperClient({ apiUrl: "http://127.0.0.1:8800/", chainId: 99901, lane: "elysium" })).toMatchObject({ apiUrl: "http://127.0.0.1:8800", lane: "elysium" });
});

test("the constructor refuses an option it does not know and a fetch that is not a function", () => {
  for (const [options, said] of [
    [{ maxprice: 30_000_000n }, "SapperClient does not take maxprice. Its options are apiUrl, chainId, maxPrice, lane and fetch."],
    [{ api_url: "https://api.test", signer }, "SapperClient does not take api_url and signer. Its options are"],
    [{ fetch: "https://api.test" }, 'fetch is a function that works like globalThis.fetch, not "https://api.test".'],
    [{ fetch: null }, "fetch is a function that works like globalThis.fetch, not null."],
    ["https://api.test", 'SapperClient takes an object of options, such as { maxPrice: 25_000_000n }, not "https://api.test".'],
    [null, "SapperClient takes an object of options"],
  ] as const) {
    const err = refusal(() => new SapperClient(options as never));
    expect(err).toBeInstanceOf(SapperError);
    expect(err).toMatchObject({ code: "invalid_option" });
    expect(err.message).toContain(said);
  }
  expect(new SapperClient({ fetch: undefined, lane: undefined })).toBeInstanceOf(SapperClient);
});

test("a scan, a report key or a report without a signer is refused before any request", async () => {
  const { api, client } = setup();
  for (const wallet of [undefined, null, {}, { address: owner.address }, owner.address]) {
    const err = await client.scan({ contract: VAULT, signer: wallet as never }).catch((e) => e);
    expect(err).toBeInstanceOf(SapperError);
    expect(err).toMatchObject({ code: "no_signer", message: "A scan needs a signer: the wallet that controls the contract, for example signerFromAccount(privateKeyToAccount(key)). Nothing was sent." });
  }
  await expect(client.scan({ contract: VAULT } as never)).rejects.toMatchObject({ code: "no_signer" });
  await expect(client.scan(undefined as never)).rejects.toMatchObject({ code: "invalid_option" });
  await expect(client.disclosureKey(undefined as never)).rejects.toMatchObject({ code: "no_signer" });
  await expect(client.openReport(crypto.randomUUID(), undefined as never)).rejects.toMatchObject({ code: "no_signer" });
  expect(api.calls).toHaveLength(0);
});

test("maxPrice is a bigint of millionths of a dollar, at least one cent, and a mistaken unit gets a hint", () => {
  for (const [maxPrice, said] of [
    [25, "maxPrice is a bigint of millionths of a dollar, for example 25_000_000n for $25, not 25."],
    ["25", 'not "25"'],
    [0n, "maxPrice is above 0"],
    [-1n, "maxPrice is above 0"],
    [25n, "maxPrice is 25n, which is $0.000025: it counts millionths of a dollar, so $25 is 25_000_000n."],
    [9_999n, "which is $0.009999"],
  ] as const) {
    const err = refusal(() => new SapperClient({ maxPrice: maxPrice as never }));
    expect(err).toMatchObject({ code: "invalid_max_price" });
    expect(err.message).toContain(said);
  }
  expect(new SapperClient({ maxPrice: 10_000n }).maxPrice).toBe(10_000n);
  expect(new SapperClient().maxPrice).toBe(25_000_000n);
});

test("a price cap in dollars is from one cent to $1,000", () => {
  expect([dollarUnits("25"), dollarUnits("$30"), dollarUnits("0.01"), dollarUnits("1000")]).toEqual([25_000_000n, 30_000_000n, 10_000n, 1_000_000_000n]);
  for (const bad of ["0", "0.001", "-5", "lots", "1000.01", "25000000", "1e3", ""]) {
    expect(refusal(() => dollarUnits(bad))).toMatchObject({ code: "invalid_max_price", message: expect.stringContaining("from 0.01 to 1,000") });
  }
});

test("a private key is read with or without 0x, and a bad one is refused without quoting it", () => {
  const raw = vectors.privateKey.slice(2);
  for (const given of [vectors.privateKey, raw, `  ${vectors.privateKey}\n`, `0x${raw.toUpperCase()}`]) expect(privateKey(given)).toBe(vectors.privateKey as Hex);
  const order = "fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141";
  for (const bad of ["0x1234", "not a key", raw.slice(1), `${raw}00`, "0".repeat(64), "f".repeat(64), order]) {
    const err = refusal(() => privateKey(bad, "SAPPER_PRIVATE_KEY"));
    expect(err).toMatchObject({ code: "invalid_key" });
    expect(err.message).toStartWith("SAPPER_PRIVATE_KEY is not a private key");
    expect(err.message).not.toContain(bad);
    expect(err.message).not.toContain(BigInt(`0x${"f".repeat(64)}`).toString());
  }
});

test("addresses in one case are taken, mixed case must pass EIP-55, and answers come back checksummed", async () => {
  const { api, client } = setup({ watched: [vault] });
  for (const written of [vault, `0x${vault.slice(2).toUpperCase()}`, VAULT]) expect((await client.status(written)).address).toBe(VAULT);
  expect(api.calls.filter((c) => c.path.startsWith("/contracts/")).every((c) => c.path.endsWith(vault))).toBe(true);
  const flipped = `${VAULT.slice(0, 3)}${VAULT[3] === VAULT[3]!.toLowerCase() ? VAULT[3]!.toUpperCase() : VAULT[3]!.toLowerCase()}${VAULT.slice(4)}`;
  const before = api.calls.length;
  const err = await client.status(flipped).catch((e) => e);
  expect(err).toMatchObject({ code: "invalid_address" });
  expect(err.message).toStartWith(`${flipped} fails its EIP-55 checksum`);
  expect(api.calls).toHaveLength(before);

  const paying = setup();
  const order = await paying.client.scan({ contract: vault, signer });
  expect(order.target).toBe(VAULT);
  expect((await paying.client.scanResult(order.order)).target).toBe(VAULT);
  expect(paying.api.calls.find((c) => c.method === "POST")!.body.target).toBe(vault);
});

test("an unknown pay, lane or rule is refused before any request or signature", async () => {
  for (const pay of ["scan_time", "Scan-Time", "card", null]) {
    const { api, client } = setup({ scanTime: { [owner.address]: 5 } });
    const { calls, wallet } = counting();
    const err = await client.scan({ contract: VAULT, signer: wallet, pay: pay as never }).catch((e) => e);
    expect(err).toMatchObject({ code: "invalid_pay" });
    expect(err.message).toContain('pay: "x402"');
    expect(err.message).toContain('pay: "scan-time"');
    expect([calls.signed, api.calls.length]).toEqual([0, 0]);
  }
  const { api, client } = setup();
  const { calls, wallet } = counting();
  await expect(client.scan({ contract: VAULT, signer: wallet, lane: "usdt" as never })).rejects.toMatchObject({ code: "no_lane" });
  for (const { rules, said } of ruleVectors.refused) {
    const err = await client.scan({ contract: VAULT, signer: wallet, rules: rules as never }).catch((e) => e);
    expect(err).toMatchObject({ code: "invalid_rules", message: said });
  }
  expect([calls.signed, api.calls.length]).toEqual([0, 0]);
  for (const { rules, sent } of ruleVectors.accepted) {
    const ok = setup();
    await ok.client.scan({ contract: VAULT, signer, rules: rules as never });
    expect(ok.api.calls.find((c) => c.method === "POST")!.body.rules).toEqual(sent);
  }
});

test("errors show the API URL by its scheme, host and port only, and none starts with Sapper", async () => {
  const down = (async () => {
    throw new TypeError("fetch failed");
  }) as unknown as typeof fetch;
  for (const [apiUrl, shown] of [
    ["http://u:hunter2@127.0.0.1:1/SECRETKEY123", "http://127.0.0.1:1"],
    ["https://api.test/v1?key=SECRETKEY123", "https://api.test"],
  ]) {
    const err = await new SapperClient({ apiUrl, chainId: 4663, fetch: down }).status(VAULT).catch((e) => e);
    expect(err).toMatchObject({ code: "unavailable" });
    expect(err.message).toStartWith(`Could not reach Sapper at ${shown}: `);
    expect(err.message).not.toMatch(/hunter2|SECRETKEY123/);
  }

  const said: string[] = [];
  const collect = (p: Promise<unknown>) => p.then(() => said.push(""), (e) => said.push(e.message));
  await collect(setup({ watched: [vault] }).client.scan({ contract: VAULT, signer }));
  await collect(setup({ controllers: {} }).client.scan({ contract: VAULT, signer }));
  await collect(setup({ price: 30_000_000n }).client.scan({ contract: VAULT, signer }));
  await collect(setup({ chainId: 99901, lanes: (l) => [l[2]!] }).client.scan({ contract: VAULT, signer }));
  await collect(setup({ chainId: 99901 }).client.scan({ contract: VAULT, signer, lane: "home" }));
  await collect(setup({ challengeMessage: "sign this" }).client.scan({ contract: VAULT, signer }));
  await collect(setup({ answers: { "/chains": () => new Response("404 Not Found", { status: 404 }) } }).client.home());
  await collect(setup({ answers: { "/scan": () => Response.json({ error: "Payment required." }, { status: 402 }) } }).client.scan({ contract: VAULT, signer }));
  await collect(setup({ answers: { "/chains": () => new Response("<html>", { status: 200 }) } }).client.home());
  expect(said.filter((m) => !m)).toEqual([]);
  for (const m of said) expect(m).not.toMatch(/^Sapper/);
});
