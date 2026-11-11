export { DryPowder, closeSizeOf, retryTransient, withGasHeadroom, type AgentPolicyInput, type DryPowderOptions, type Market, type MarketKind, type Order, type Position, type Quote, type TradeIntent, type TxResult } from "./client.js";
export { AGENT_SETUP_TEXT, AGENT_SETUP_TYPE, AGENT_SETUP_TYPEHASH, type AgentSetupParams, agentSetupHash, agentSetupMessage } from "./agent-setup.js";
export { ARC_TESTNET_DEPLOYMENT_URL, ARC_TESTNET_RPCS, type Deployment, loadDeployment } from "./deployment.js";
export { DryPowderError, ERROR_HINTS, errorNameOf, toDryPowderError } from "./errors.js";
export {
  BPS,
  DEFAULT_PROFIT_SHARE_BPS,
  DEFAULT_REFERRAL_DISCOUNT_BPS,
  DEFAULT_REFERRAL_SHARE_BPS,
  DIRECT_MAX_LEVERAGE,
  HALVING_LOSS,
  INITIAL_REBATE_RATE,
  LIQUIDATION_THRESHOLD_BPS,
  MARGIN_FEE_CAP_BPS,
  MAX_LEVERAGE,
  REBATE_NOTIONAL_BPS,
  type FeeModel,
  type Risk,
  type RiskInput,
  type RiskLevel,
  type MergeInput,
  type RemovableInput,
  type SettleInput,
  type Settlement,
  assessRisk,
  discounted,
  feeCap,
  ladderPrices,
  liquidationPrice,
  marginFor,
  mergedPosition,
  needsKeeperOrders,
  partialClose,
  pricePnl,
  profitCapPrice,
  rebateBase,
  rebateFor,
  rebateRate,
  recordResult,
  removableMargin,
  riskLevel,
  settle,
} from "./risk.js";
export {
  STRATEGY_LIMITS,
  type AgentListing,
  type AgentListingInput,
  type CopySpec,
  type MeanRevertSpec,
  type RawStrategy,
  type StrategyAction,
  type StrategyConfig,
  type StrategyInfo,
  type StrategyKind,
  type StrategySide,
  type StrategySpec,
  type StrategyStatus,
  type TrendSpec,
  strategyConfig,
  strategyInfo,
  strategySpec,
  validateListing,
  validateStrategy,
} from "./strategies.js";
export { fromPrice, fromUsd, pct, price, usd } from "./units.js";
// Wallet-facing: trades as EIP-5792 call bundles for the user's wallet to sign.
export { type QuoteOptions, closeBound, openOrderCall } from "./client.js";
export { type Call, type CallsReceipt, type CallsResult, type CancelCallsInput, type CloseCalls, type CloseCallsInput, type Eip1193Provider, type OpenCalls, type OpenCallsInput, type SendCallsOptions, type SentCalls, buildCancelCalls, buildCloseCalls, buildOpenCalls, sendCalls, waitForCalls } from "./wallet.js";
export * from "./abi.js";
