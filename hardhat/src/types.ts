import type { ResolvedConfigurationVariable, SensitiveString } from "hardhat/types/config";

/** A constructor or call argument. Amounts may be written as "10 ether" or "5 gwei". */
export type SapperValue = string | number | bigint | boolean | readonly SapperValue[] | { readonly [key: string]: SapperValue };

export interface SapperContract {
  /** The contract name in your build output. */
  name: string;
  /** The file that defines it, such as "contracts/Vault.sol", when two files define the same name. */
  path?: string;
  /** Constructor arguments. `$deployer` and `$<ContractName>` stand for addresses on the fork. */
  args?: readonly SapperValue[];
  /** ETH sent to the constructor. */
  value?: string | number | bigint;
}

export interface SapperSetupCall {
  /** `$<ContractName>` or an address. */
  to: string;
  /** Function signature, such as "initialize(address)". Leave it out to send plain ETH. */
  fn?: string;
  args?: readonly SapperValue[];
  value?: string | number | bigint;
}

export type SapperOperand = { call: { target: string; fn: string; args?: readonly string[] } } | { const: string | number | bigint };

export interface SapperRule {
  id: string;
  description: string;
  lhs: SapperOperand;
  op: "==" | "!=" | ">=" | "<=" | ">" | "<";
  rhs: SapperOperand;
  severity?: "Critical" | "High" | "Medium" | "Low";
}

export type SapperFailOn = "critical" | "high" | "medium" | "low" | "never";

/** How a run is paid: a CI token's monthly budget, an x402 payment from the payer key, or scan time. */
export type SapperPayWith = "budget" | "x402" | "scan-time";

/** The x402 lane a payer key pays on: USDC or $SAPR on Elysium, which Sapper offers today, or USDC on Base or the home chain's own lane when it offers them. */
export type SapperLane = "base" | "elysium" | "sapr" | "home";

/** The `sapper` section of hardhat.config. The deployment fields match the GitHub Action's sapper.json. */
export interface SapperUserConfig {
  /** Contracts to deploy on the fork, in order, from a fresh account. */
  contracts?: readonly SapperContract[];
  /** Calls the deployer makes after every contract exists, such as initialize or funding. */
  setup?: readonly SapperSetupCall[];
  /** Your rules, or the path of a JSON file holding them, relative to the project root. */
  rules?: string | readonly SapperRule[];
  /** Tokens whose balance Sapper also watches on the attacking account. */
  watchTokens?: readonly string[];
  /** The contract the report is about. Defaults to the first one. */
  primary?: string;
  /** The chain the contracts deploy onto. Defaults to Sapper's home chain; another chain must be one Sapper covers. */
  chainId?: number;
  /** Exit with an error on a confirmed finding of this severity or higher. Defaults to "high". */
  failOn?: SapperFailOn;
  /** Most a run may cost when paying per run, in US dollars. Defaults to 25. */
  maxPrice?: string | number;
  /** With a token, "budget" (default) or "scan-time". With a payer key, "x402" (default) or "scan-time". */
  payWith?: SapperPayWith;
  /** The lane a payer key pays on. Defaults to the first lane Sapper offers that the key can pay, other than sapr. */
  lane?: SapperLane;
  /** Send the Permit2 approval a payment on Elysium needs from the payer's wallet, then pay. Defaults to false. */
  approvePermit2?: boolean;
  /** RPC endpoint the Permit2 approval is sent through. Defaults to SAPPER_RPC_URL, else the chain's public endpoint. */
  rpcUrl?: string;
  /** How long to wait for the result. Defaults to 30. */
  timeoutMinutes?: number;
  /** Sapper API. Defaults to https://api.sapperagents.com. */
  apiUrl?: string;
  /** CI token from the Sapper console. Defaults to the SAPPER_CI_TOKEN environment variable. */
  token?: SensitiveString;
  /** Key of a wallet that pays per run, on an x402 lane or with its scan time. Defaults to SAPPER_PAYER_KEY. */
  payerKey?: SensitiveString;
  /** Public key to seal a paid run's report to. Defaults to the key the paying wallet opens in the console. */
  disclosureKey?: string;
}

export interface SapperDeployment {
  contracts: readonly SapperContract[];
  setup?: readonly SapperSetupCall[];
  rules?: string | readonly SapperRule[];
  watchTokens?: readonly string[];
  primary?: string;
  chainId?: number;
}

export interface SapperConfig {
  /** The deployment from hardhat.config, if it has one. Otherwise the task reads sapper.json. */
  deployment?: SapperDeployment;
  failOn: SapperFailOn;
  maxPrice: string;
  payWith?: SapperPayWith;
  lane?: SapperLane;
  approvePermit2: boolean;
  rpcUrl?: string;
  timeoutMinutes: number;
  apiUrl: string;
  token?: ResolvedConfigurationVariable;
  payerKey?: ResolvedConfigurationVariable;
  disclosureKey?: string;
}
