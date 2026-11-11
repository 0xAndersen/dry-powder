// One-signature set-up of a trading key (AgentAccountFactory.createAccountWithAgentBySig): the exact message the
// owner signs with personal_sign (EIP-191), and the hash it ends with, built from the parameters as the factory
// builds them (its setupMessage and setupHash views). Pure: read the owner's nonce first (`nonces(owner)` on the
// factory). The owner signs on whatever chain the wallet is on, with no gas and no network switch; the hash binds
// the factory's chain, and a relayer sends the transaction.
// The same helper as sdk/src/agent-setup.ts; both are tested against the vectors generated from the contract
// (contracts/test/fixtures/agent-setup-vectors.json).
import { encodeAbiParameters, keccak256, toHex, type Address, type Hex } from "viem";

/** The set-up's type string; its keccak256 is the factory's SETUP_TYPEHASH. */
export const AGENT_SETUP_TYPE =
  "DryPowderAgentSetup(uint256 chainId,address factory,address owner,address agent,uint64 expiry,uint16 maxLeverage,uint128 maxMargin,uint256 nonce,uint256 deadline)";

/** AgentAccountFactory.SETUP_TYPEHASH */
export const AGENT_SETUP_TYPEHASH: Hex = keccak256(toHex(AGENT_SETUP_TYPE));

/** The fixed text the owner reads: the message is this text, then the set-up hash as 0x-prefixed lowercase hex. */
export const AGENT_SETUP_TEXT = "Dry Powder\nLet a trading key on this device trade for you. It can never withdraw.\n\nApproval ";

/** What a signed set-up approves, and where. */
export type AgentSetupParams = {
  /** The chain the factory is on (Arc Testnet: 5042002), not necessarily the wallet's. */
  chainId: number | bigint;
  /** The AgentAccountFactory that checks the signature. */
  factory: Address;
  /** The wallet that owns the account and signs. */
  owner: Address;
  /** The trading key to approve: this browser's key. */
  agent: Address;
  /** Unix time the approval ends (uint64). */
  expiry: number | bigint;
  /** Largest leverage the key may open, in whole multiples (uint16, at least 1). */
  maxLeverage: number | bigint;
  /** Largest margin per call, in 6-decimal USDC (uint128, above 0). */
  maxMargin: bigint;
  /** The owner's current `nonces(owner)` on the factory: each relayed set-up uses one. */
  nonce: number | bigint;
  /** Last Unix time the signature may be used. */
  deadline: number | bigint;
};

const SETUP_PARAMS = [
  { type: "bytes32" },
  { type: "uint256" },
  { type: "address" },
  { type: "address" },
  { type: "address" },
  { type: "uint64" },
  { type: "uint16" },
  { type: "uint128" },
  { type: "uint256" },
  { type: "uint256" },
] as const;

/** `value` as a uint of `bits` bits, or a RangeError (so every viem version refuses what the contract cannot take). */
function uint(name: string, value: number | bigint, bits: number): bigint {
  if (typeof value === "number" && !Number.isSafeInteger(value)) throw new RangeError(`${name} must be a whole number below 2^53, or a bigint: ${value}`);
  const v = BigInt(value);
  if (v < 0n || v >> BigInt(bits) !== 0n) throw new RangeError(`${name} does not fit a uint${bits}: ${value}`);
  return v;
}

/** AgentAccountFactory.setupHash: keccak256 of the ABI encoding of the type hash, the chain id, the factory, then the parameters. */
export function agentSetupHash(p: AgentSetupParams): Hex {
  return keccak256(
    encodeAbiParameters(SETUP_PARAMS, [
      AGENT_SETUP_TYPEHASH,
      uint("chainId", p.chainId, 256),
      p.factory,
      p.owner,
      p.agent,
      uint("expiry", p.expiry, 64),
      Number(uint("maxLeverage", p.maxLeverage, 16)),
      uint("maxMargin", p.maxMargin, 128),
      uint("nonce", p.nonce, 256),
      uint("deadline", p.deadline, 256),
    ]),
  );
}

/**
 * AgentAccountFactory.setupMessage: the exact text the owner signs with personal_sign (EIP-191), for example
 * wagmi's `signMessage(config, { account: owner, message })`. Wallets show it as it is, and sign it on any chain.
 */
export function agentSetupMessage(p: AgentSetupParams): string {
  return AGENT_SETUP_TEXT + agentSetupHash(p);
}
