import { parseAbi } from "viem";

// The custom errors of the settlement gate, the Checker network, the operator registry, the bounty pot and the ERC-20
// stake token, from the compiled contracts in contracts/out, so a revert reads as its name. A test checks they match.
export const ERRORS = [
  "error AlreadyCommitted()", "error AlreadyFinalized()", "error AlreadyRegistered()", "error AlreadyRevealed()",
  "error AssignedToOpenRound(uint32 openRounds)", "error BadConfig()", "error BadExpiry()",
  "error BadRoundSize(uint8 n)", "error BadSplit()", "error BadStatus(bytes32 findingId, uint8 status)",
  "error BadTier(uint8 tier)", "error BelowMinStake(uint256 free, uint256 minStake)",
  "error BelowMinimumStake(uint256 stake, uint256 minimum)",
  "error BondExists(bytes32 findingId, address operator)", "error BondNotPosted(bytes32 findingId)",
  "error BondNotRefunded(bytes32 findingId)", "error CannotRaiseSeverity()", "error ClaimNotOpen(bytes32 findingId)",
  "error ClaimStillOpen(bytes32 findingId)", "error ClaimsArePaused()", "error CommitClosed()",
  "error CommitmentMismatch()", "error CooldownActive(uint64 unlockAt)", "error DrawNotReady(uint64 seedBlock)",
  "error ERC20InsufficientAllowance(address spender, uint256 allowance, uint256 needed)",
  "error ERC20InsufficientBalance(address sender, uint256 balance, uint256 needed)",
  "error ERC20InvalidApprover(address approver)", "error ERC20InvalidReceiver(address receiver)",
  "error ERC20InvalidSender(address sender)", "error ERC20InvalidSpender(address spender)",
  "error EmptyCommitment()", "error ExceedsFreeStake(uint256 free, uint256 requested)",
  "error FindingExists(bytes32 findingId)", "error GateAlreadySet()",
  "error InsufficientBondCredit(uint256 credit, uint256 requested)",
  "error InsufficientEarnings(uint256 earned, uint256 requested)",
  "error InsufficientUnlocked(uint256 unlocked, uint256 requested)", "error LockExists(bytes32 findingId)",
  "error LockExpired(bytes32 findingId)", "error NoBond(bytes32 findingId, address operator)", "error NoEvidence()",
  "error NoRenounce()", "error NoRound(bytes32 findingId)", "error NoVote(bytes32 findingId)",
  "error NotAgentOwner(uint256 agentId)", "error NotAssigned()", "error NotCheckerNet()", "error NotClient()",
  "error NotCommitted()", "error NotEnoughCheckers(uint256 eligible, uint256 needed)",
  "error NotEnoughGas(uint256 floor)", "error NotEscalated(bytes32 findingId)",
  "error NotExpired(bytes32 findingId)", "error NotGate()", "error NotGuardian()",
  "error NotInScope(address target, uint64 chainId)", "error NotKeeper()", "error NotLocked(bytes32 findingId)",
  "error NotOpen(address target, uint64 chainId)", "error NotPot()", "error NotRegistered()", "error NotResolver()",
  "error NotSettleable(bytes32 findingId)", "error NotUnregistering()", "error NothingPending()",
  "error NothingToDispute()", "error NothingToDraw(bytes32 findingId)", "error OpenClaims(uint32 openClaims)",
  "error OwnableInvalidOwner(address owner)", "error OwnableUnauthorizedAccount(address account)",
  "error ReentrancyGuardReentrantCall()", "error Removed()", "error ResolverWindowClosed(uint64 resolverDeadline)",
  "error RevealClosed()", "error RevealNotOpen()", "error ReviewClosed(uint64 reviewEndsAt)",
  "error RoundExists(bytes32 findingId)", "error RoundStillOpen()",
  "error SafeCastOverflowedUintDowncast(uint8 bits, uint256 value)", "error SafeERC20FailedOperation(address token)",
  "error StringsInsufficientHexLength(uint256 value, uint256 length)", "error TooManyOpenClaims(uint32 openClaims)",
  "error UnorderedTable()", "error Unregistering(uint64 unlockAt)", "error VoteExists(bytes32 findingId)",
  "error VoteStillOpen()", "error ZeroAddress()", "error ZeroAmount()", "error ZeroFinding()", "error ZeroRootCause()",
] as const;

export const gateAbi = parseAbi([
  "struct Finding { address target; uint64 chainId; address client; uint64 forkBlock; address breakerOperator; uint8 status; uint8 severity; uint64 reviewEndsAt; uint256 agentId; bytes32 bundleHash; bytes32 resultHash; bytes32 rootCauseHash; address[] workers; uint16[] workerBps; }",
  "struct Dispute { uint8 proposedSeverity; uint8 stage; uint64 resolverDeadline; bytes32 duplicateOf; bytes32 evidenceHash; }",
  "struct Table { uint128 crit; uint128 high; uint128 med; uint128 low; }",
  "struct Bond { address operator; uint8 severity; uint8 status; uint128 amount; Table terms; }",
  "function finding(bytes32 findingId) view returns (Finding)",
  "function disputeOf(bytes32 findingId) view returns (Dispute)",
  "function postBond(bytes32 findingId, uint8 claimed)",
  "function cancelBond(bytes32 findingId)",
  "function bondOf(bytes32 findingId, address operator) view returns (Bond)",
  "function bondFor(uint8 severity) view returns (uint256)",
  "function checkerNet() view returns (address)",
  "function operators() view returns (address)",
  "function pot() view returns (address)",
  "function bondCredit(address operator) view returns (uint256)",
  "function withdrawBondCredit(uint256 amount)",
  ...ERRORS,
]);

export const GATE_STATUS = ["none", "claimed", "confirmed", "review", "disputed", "settled", "rejected", "expired"] as const;
export const SEVERITY_NAME = ["Low", "Medium", "High", "Critical"] as const;

export const checkerNetAbi = parseAbi([
  "struct Checker { uint256 stake; uint256 pending; uint64 unlockAt; uint32 openRounds; uint8 strikes; bool removed; }",
  "struct Round { uint64 commitEnd; uint64 revealEnd; uint8 committed; uint8 revealed; bool finalized; bool confirmed; bytes32 resultHash; address[] assigned; address[] consensus; }",
  "struct VoteRound { uint64 commitEnd; uint64 revealEnd; uint8 committed; uint8 revealed; bool finalized; bool quorum; uint8 rated; uint8 claim; uint8 outcome; uint128 revealedWeight; uint128 support; address[] assigned; }",
  "struct Vote { bool assigned; bool revealed; bool passed; bytes32 commitment; bytes32 resultHash; }",
  "struct Ballot { bool assigned; bool revealed; uint8 ruling; uint8 severity; uint8 option; uint128 weight; bytes32 commitment; }",
  "function voteOf(bytes32 findingId, address checker) view returns (Vote)",
  "function ballotOf(bytes32 findingId, address checker) view returns (Ballot)",
  "struct Pending { uint64 seedBlock; uint8 size; address[] exclude; }",
  "function pendingRound(bytes32 findingId) view returns (Pending)",
  "function draw(bytes32 findingId)",
  "function stakeToken() view returns (address)",
  "function stake(uint256 amount)",
  "function requestUnstake(uint256 amount)",
  "function withdrawStake()",
  "function checkerOf(address account) view returns (Checker)",
  "function isEligible(address account) view returns (bool)",
  "function round(bytes32 findingId) view returns (Round)",
  "function voteRound(bytes32 findingId) view returns (VoteRound)",
  "function commit(bytes32 findingId, bytes32 commitment)",
  "function reveal(bytes32 findingId, bool passed, bytes32 resultHash, bytes32 salt)",
  "function commitVote(bytes32 findingId, bytes32 commitment)",
  "function revealVote(bytes32 findingId, uint8 ruling, uint8 severity, bytes32 salt)",
  "function minStake() view returns (uint256)",
  ...ERRORS,
]);

export const operatorsAbi = parseAbi([
  "struct Operator { uint256 agentId; uint256 stake; uint64 unlockAt; bool registered; bool listed; uint32 openClaims; uint32 claims; uint32 settled; uint32 slashes; }",
  "struct Claim { address operator; bool open; }",
  "function register(uint256 agentId, uint256 amount)",
  "function addStake(uint256 amount)",
  "function claim(address target, uint64 chainId, uint64 forkBlock, bytes32 bundleHash) returns (bytes32)",
  "function close(bytes32 findingId)",
  "function requestUnregister()",
  "function unregister()",
  "function operatorOf(address operator) view returns (Operator)",
  "function claimOf(bytes32 findingId) view returns (Claim)",
  "function canClaim(address operator) view returns (bool)",
  "function findingIdOf(address operator, bytes32 bundleHash) view returns (bytes32)",
  "function isOpen(address target, uint64 chainId) view returns (bool)",
  "function identity() view returns (address)",
  "function minStake() view returns (uint256)",
  ...ERRORS,
]);

export const potAbi = parseAbi([
  "function earningsOf(address payee) view returns (uint256)",
  "function withdrawEarnings(uint256 amount)",
  "function token() view returns (address)",
  ...ERRORS,
]);

export const identityAbi = parseAbi([
  "function register() returns (uint256)",
  "function register(string agentURI) returns (uint256)",
  "event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)",
]);
