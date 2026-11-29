import type { Address, Hex } from "viem";

/** One transaction a payment needs first: the Permit2 approval of a lane's token. */
export type Approval = { chainId: number; to: Address; data: Hex };

export type SapperErrorCode =
  | "invalid_address"
  | "invalid_rules"
  | "invalid_pay"
  | "invalid_option"
  | "invalid_max_price"
  | "invalid_key"
  | "no_signer"
  | "unsupported_chain"
  | "already_watched"
  | "price_too_high"
  | "no_lane"
  | "quote_mismatch"
  | "approval_needed"
  | "no_scan_time"
  | "unsupported_wallet"
  | "unstable_signature"
  | "not_controller"
  | "payment_refused"
  | "already_used"
  | "not_found"
  | "not_ready"
  | "wrong_key"
  | "timed_out"
  | "unavailable"
  | "request_failed";

export class SapperError extends Error {
  constructor(
    readonly code: SapperErrorCode,
    message: string,
    readonly status?: number,
    /** With `approval_needed`: the transaction to send before paying again. */
    readonly approve?: Approval,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "SapperError";
  }
}

/** Scheme, host and port only: a URL can carry credentials in its user info, path or query. */
export function origin(url: string) {
  const u = URL.canParse(url) ? new URL(url) : null;
  return u?.host ? `${u.protocol}//${u.host}` : "the URL given";
}

/**
 * One line about what went wrong, with no URL in it. RPC URLs often carry a provider key, and viem's errors quote the
 * URL they called; its `shortMessage` leaves it out, and anything else that looks like a URL is replaced.
 */
export function quiet(err: unknown) {
  const short = (err as { shortMessage?: unknown } | null)?.shortMessage;
  const text = typeof short === "string" ? short : err instanceof Error ? err.message : String(err);
  return (text.split("\n")[0] ?? "").replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>()]+/gi, "the endpoint").trim();
}
