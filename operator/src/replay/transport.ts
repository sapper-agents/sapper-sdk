import { BaseError, HttpRequestError, RpcRequestError, TimeoutError } from "viem";

// A read that failed on its way to the fork, or on the fork's way to its upstream, says nothing about the contract,
// so the replay stops and runs again on a fresh fork. anvil reports a failed upstream fetch as an internal error
// (-32603) without revert data. A revert carries revert data, and an EVM halt such as an invalid opcode or running
// out of gas comes back as -32003: both are results.
export function isTransportError(err: unknown): boolean {
  if (!(err instanceof BaseError)) return err instanceof TypeError && err.message === "fetch failed";
  return err.walk((e) => e instanceof HttpRequestError || e instanceof TimeoutError || (e instanceof RpcRequestError && e.code === -32603 && e.data === undefined)) !== null;
}
