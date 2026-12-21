// One-signature set-up of a trading key (AgentAccountFactory.createAccountWithAgentBySig): the exact message the
// owner signs with personal_sign (EIP-191), and the hash it ends with, built from the parameters as the factory
// builds them (its setupMessage and setupHash views). The message spells out the key and its policy, so the wallet
// shows what is approved; the hash on its last line binds every parameter. Pure: read the owner's nonce first
// (`nonces(owner)` on the factory). The owner signs on whatever chain the wallet is on, with no gas and no network
// switch; the hash binds the factory's chain, and a relayer sends the transaction.
// The same helper as sdk/src/agent-setup.ts; both are tested against the vectors generated from the contract
// (contracts/test/fixtures/agent-setup-vectors.json).
import { encodeAbiParameters, keccak256, toHex, type Address, type Hex } from "viem";

/** The set-up's type string; its keccak256 is the factory's SETUP_TYPEHASH. */
export const AGENT_SETUP_TYPE =
  "DryPowderAgentSetup(uint256 chainId,address factory,address owner,address agent,uint64 expiry,uint16 maxLeverage,uint128 maxMargin,uint128 perDay,uint256 nonce,uint256 deadline)";

/** AgentAccountFactory.SETUP_TYPEHASH */
export const AGENT_SETUP_TYPEHASH: Hex = keccak256(toHex(AGENT_SETUP_TYPE));

/** The lines every set-up message starts with; agentSetupMessage follows them with the network, the factory, the key, its policy, the signature's deadline and the hash. */
export const AGENT_SETUP_TEXT = "Dry Powder\nLet this trading key trade for you. It can never withdraw.\n\n";

/** AgentAccountFactory.MAX_SETUP_WINDOW: a set-up's deadline may be at most this many seconds after the relay sends it. */
export const AGENT_SETUP_MAX_WINDOW = 3_600;

/** AgentAccountFactory.networkName: how a set-up message names the chain, so the owner sees whether real money is at stake. */
export function agentSetupNetwork(chainId: number | bigint): string {
  const id = BigInt(chainId);
  if (id === 5042n) return "Arc mainnet (chain 5042), Live: real USDC";
  if (id === 5042002n) return "Arc Testnet (chain 5042002), Practice: test money";
  if (id === 31337n) return "a local test chain (chain 31337), Practice: test money";
  return `chain ${id}`;
}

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
  /** Most margin the key may commit per UTC day, in 6-decimal USDC (uint128, above 0: a set-up always carries a daily budget). */
  perDay: bigint;
  /** The owner's current `nonces(owner)` on the factory: each relayed set-up uses one. */
  nonce: number | bigint;
  /** Last Unix time the signature may be used: at most AGENT_SETUP_MAX_WINDOW after the relay sends it. */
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

/** The daily budget as a uint128 above 0 (the factory refuses 0 with InvalidPolicy), or a RangeError. */
function perDayOf(value: bigint): bigint {
  const v = uint("perDay", value, 128);
  if (v === 0n) throw new RangeError("perDay must be above 0: a set-up always carries a daily budget");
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
      perDayOf(p.perDay),
      uint("nonce", p.nonce, 256),
      uint("deadline", p.deadline, 256),
    ]),
  );
}

/** 6-decimal `units` as the factory writes them (TextFormat.usdc): whole USDC, a fraction only when it is not zero, without trailing zeros. */
function usdcText(units: bigint): string {
  const whole = (units / 1_000_000n).toString();
  const fraction = units % 1_000_000n;
  return fraction === 0n ? whole : `${whole}.${fraction.toString().padStart(6, "0").replace(/0+$/, "")}`;
}

/**
 * Unix time as the factory writes it (TextFormat.utcMinute): the UTC minute it falls in, "YYYY-MM-DD HH:MM", the
 * year in full after 9999. Howard Hinnant's civil_from_days, in bigints so that every uint64 works.
 */
function utcMinuteText(timestamp: bigint): string {
  const z = timestamp / 86_400n + 719_468n; // days since 0000-03-01
  const era = z / 146_097n;
  const doe = z - era * 146_097n; // day of the era
  const yoe = (doe - doe / 1_460n + doe / 36_524n - doe / 146_096n) / 365n; // year of the era
  const doy = doe - (365n * yoe + yoe / 4n - yoe / 100n); // day of the year from March 1
  const mp = (5n * doy + 2n) / 153n; // month from March
  const day = doy - (153n * mp + 2n) / 5n + 1n;
  const month = mp < 10n ? mp + 3n : mp - 9n;
  const year = era * 400n + yoe + (month <= 2n ? 1n : 0n);
  const minute = (timestamp % 86_400n) / 60n;
  const two = (n: bigint) => n.toString().padStart(2, "0");
  return `${year.toString().padStart(4, "0")}-${two(month)}-${two(day)} ${two(minute / 60n)}:${two(minute % 60n)}`;
}

/**
 * AgentAccountFactory.setupMessage: the exact text the owner signs with personal_sign (EIP-191), for example
 * wagmi's `signMessage(config, { account: owner, message })`. Wallets show it as it is, and sign it on any chain:
 *
 *   Dry Powder
 *   Let this trading key trade for you. It can never withdraw.
 *
 *   Network: Arc Testnet (chain 5042002), Practice: test money
 *   Factory: 0xc264921f0830b2b1e3f3674cad7f6c2786269d68
 *   Key: 0xc68aad2a509e650e735a7f78fcbb20d3dd9113ee
 *   Up to 50x and 500 USDC an order
 *   Daily budget: 1000 USDC
 *   Until 2025-10-16 08:53 UTC
 *   Signature valid until 2025-10-09 09:23 UTC
 *
 *   Approval 0x…
 */
export function agentSetupMessage(p: AgentSetupParams): string {
  const hash = agentSetupHash(p); // refuses anything the contract cannot take
  const leverage = uint("maxLeverage", p.maxLeverage, 16);
  const margin = usdcText(uint("maxMargin", p.maxMargin, 128));
  const budget = usdcText(perDayOf(p.perDay));
  const until = utcMinuteText(uint("expiry", p.expiry, 64));
  const validUntil = utcMinuteText(uint("deadline", p.deadline, 256));
  const where = `Network: ${agentSetupNetwork(p.chainId)}\nFactory: ${p.factory.toLowerCase()}\n`;
  return `${AGENT_SETUP_TEXT}${where}Key: ${p.agent.toLowerCase()}\nUp to ${leverage}x and ${margin} USDC an order\nDaily budget: ${budget} USDC\nUntil ${until} UTC\nSignature valid until ${validUntil} UTC\n\nApproval ${hash}`;
}
