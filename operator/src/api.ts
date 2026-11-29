import sodium from "libsodium-wrappers";
import type { Address, Hex } from "viem";
import { z } from "zod";
import { priceTable, ruleSet, type Bundle, type Prices, type Rule } from "./replay";

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export type Network = {
  chainId: number;
  contracts: { scope: Address; pot: Address; gate: Address; checkerNet: Address; operators: Address | null; bountyToken: Address };
  vaultKey: string;
  open: boolean;
  stakeToken: { address: Address; symbol: string; decimals: number };
  minStake: string;
  cooldownSeconds: number;
  slashBps: number;
  maxOpenClaims: number;
  bonds: Record<"Critical" | "High" | "Medium" | "Low", string>;
  // The outside Breaker's part of a bounty, in basis points of the whole bounty.
  breakerShareBps: number;
  prices: Prices;
};

// A contract its owner opened to outside operators, with the rules the owner declared.
export type WatchedScope = { target: Address; chainId: number; since: number | null; rulesRoot: Hex; rules: Rule[]; watchTokens: string[] };

// What a drawn Checker replays: the bundle, the rules and tokens it is measured with, and the price
// table a dispute ballot is rated from.
export type ReplayPackage = { bundle: Bundle; rules: Rule[]; watchTokens: string[]; prices: Prices };

// A contract's rules and watch tokens, within the limits Sapper's API takes them from its owner.
const inputs = { rules: ruleSet.max(32), watchTokens: z.array(z.string().regex(/^0x[0-9a-fA-F]{40}$/)).max(16) };
export const replayInputs = z.object(inputs);
// The bundle is checked against the claim on chain; the rest is checked here. Prices are read the way every Checker
// reads them, keys lowercased, so the rubric finds each asset's price.
export const replayPackage = z.object({ bundle: z.unknown(), ...inputs, prices: priceTable });

/** What `scopes` prints on a terminal: a sentence when nothing is open, else the list as JSON. */
export const scopesText = (scopes: WatchedScope[]) => (scopes.length ? JSON.stringify(scopes, null, 2) : "No contracts are open to outside operators yet.");

export const packageMessage = (findingId: string, key: string, issued: string) => `Sapper replay package\nFinding: ${findingId}\nKey: ${key}\nIssued: ${issued}`;
export const claimMessage = (findingId: string, digest: string) => `Sapper operator claim\nFinding: ${findingId}\nBundle: ${digest}`;

export async function seal(plaintext: string, publicKey: string) {
  await sodium.ready;
  return sodium.to_base64(sodium.crypto_box_seal(sodium.from_string(plaintext), sodium.from_base64(publicKey)));
}

export async function boxKeypair() {
  await sodium.ready;
  const kp = sodium.crypto_box_keypair();
  return { publicKey: sodium.to_base64(kp.publicKey), open: (cipher: string) => sodium.to_string(sodium.crypto_box_seal_open(sodium.from_base64(cipher), kp.publicKey, kp.privateKey)) };
}

export class ApiError extends Error {
  // `status` is 0 when no answer came back.
  constructor(readonly status: number, message: string, options?: ErrorOptions) {
    super(message, options);
  }
}

export function sapperApi(base = "https://api.sapperagents.com", fetcher: Fetch = fetch, retryMs = 1_000) {
  // Scheme and host only in messages: a URL can carry credentials.
  const at = URL.canParse(base) ? new URL(base).origin : base;
  const call = async <T>(path: string, body?: unknown): Promise<T> => {
    const init = (): RequestInit => ({ signal: AbortSignal.timeout(30_000), ...(body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) });
    let res: Response;
    let text: string;
    try {
      res = await fetcher(`${base.replace(/\/$/, "")}${path}`, init());
      // A read is sent once more when the API's proxy answers 502 or 503, as it does while the API restarts. A POST
      // is not: it may have been taken.
      if (body === undefined && (res.status === 502 || res.status === 503)) {
        await res.body?.cancel();
        await Bun.sleep(retryMs);
        res = await fetcher(`${base.replace(/\/$/, "")}${path}`, init());
      }
      text = await res.text();
    } catch (err) {
      const timedOut = err instanceof Error && err.name === "TimeoutError";
      throw new ApiError(0, `Sapper's API at ${at} ${timedOut ? "did not answer within 30 seconds" : `could not be reached: ${err instanceof Error ? err.message : String(err)}`}`, { cause: err });
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = undefined;
    }
    // A route the API does not have answers with its router's plain 404.
    const object = typeof parsed === "object" && parsed !== null && !Array.isArray(parsed);
    if (res.status === 404 && !object) throw new ApiError(404, `Sapper's API at ${at} does not offer the operator network.`);
    if (parsed === undefined) throw new ApiError(res.status, `Sapper's API at ${at} answered ${res.status} without JSON`);
    if (!res.ok) throw new ApiError(res.status, (parsed as { error?: string }).error ?? `Sapper's API at ${at} answered ${res.status}`);
    return parsed as T;
  };
  return {
    network: () => call<Network>("/operators"),
    scopes: () => call<{ scopes: WatchedScope[] }>("/operators/scopes").then((r) => r.scopes),
    file: (body: { findingId: Hex; operator: Address; sealed: string; signature: Hex }) => call<{ findingId: Hex; bundleHash: Hex }>("/operators/claims", body),
    package: (findingId: Hex, body: { checker: Address; key: string; issued: string; signature: Hex }) => call<{ available: false } | { available: true; sealed: string }>(`/operators/rounds/${findingId}/package`, body),
  };
}

export type Api = ReturnType<typeof sapperApi>;
