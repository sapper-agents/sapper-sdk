import { parseAbi } from "viem";

export const gateAbi = parseAbi([
  "struct Finding { address target; uint64 chainId; address client; uint64 forkBlock; address breakerOperator; uint8 status; uint8 severity; uint64 reviewEndsAt; uint256 agentId; bytes32 bundleHash; bytes32 resultHash; bytes32 rootCauseHash; address[] workers; uint16[] workerBps; }",
  "struct Dispute { uint8 proposedSeverity; uint8 stage; uint64 resolverDeadline; bytes32 duplicateOf; bytes32 evidenceHash; }",
  "struct Table { uint128 crit; uint128 high; uint128 med; uint128 low; }",
  "struct Bond { address operator; uint8 severity; uint8 status; uint128 amount; Table terms; }",
  "function finding(bytes32 findingId) view returns (Finding)",
  "function status(bytes32 findingId) view returns (uint8)",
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
  "function sapperRun(address checker) view returns (bool)",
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
  "event RoundOpened(bytes32 indexed findingId, address[] checkers, uint64 commitEnd, uint64 revealEnd)",
  "event VoteOpened(bytes32 indexed findingId, address[] checkers, uint64 commitEnd, uint64 revealEnd, uint8 rated, uint8 claim, uint8 claimed)",
]);

export const operatorsAbi = parseAbi([
  "struct Operator { uint256 agentId; uint256 stake; uint64 unlockAt; bool registered; bool listed; uint32 openClaims; uint32 claims; uint32 settled; uint32 slashes; }",
  "struct Claim { address operator; bool open; }",
  "function register(uint256 agentId, uint256 amount)",
  "function addStake(uint256 amount)",
  "function claim(address target, uint64 chainId, uint64 forkBlock, bytes32 bundleHash) returns (bytes32)",
  "function close(bytes32 findingId)",
  "function requestUnregister()",
  "function cancelUnregister()",
  "function unregister()",
  "function operatorOf(address operator) view returns (Operator)",
  "function claimOf(bytes32 findingId) view returns (Claim)",
  "function canClaim(address operator) view returns (bool)",
  "function findingIdOf(address operator, bytes32 bundleHash) view returns (bytes32)",
  "function isOpen(address target, uint64 chainId) view returns (bool)",
  "function identity() view returns (address)",
]);

export const potAbi = parseAbi([
  "function earningsOf(address payee) view returns (uint256)",
  "function withdrawEarnings(uint256 amount)",
]);

export const identityAbi = parseAbi([
  "function register() returns (uint256)",
  "function register(string agentURI) returns (uint256)",
  "function ownerOf(uint256 agentId) view returns (address)",
  "event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)",
]);
