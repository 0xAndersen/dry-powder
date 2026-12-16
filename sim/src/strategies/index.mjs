// The red-team roster. Each strategy is `fn(sim, params) -> round[]`; see the file for the model and its defence.
import { hedgedPairs } from "./hedged-pairs.mjs";
import { momentum } from "./momentum.mjs";
import { latencyArb } from "./latency-arb.mjs";
import { referralSybil } from "./referral-sybil.mjs";
import { cancelReplace } from "./cancel-replace.mjs";
import { feedPush } from "./feed-push.mjs";

export const STRATEGIES = {
  "hedged-pairs": hedgedPairs,
  momentum,
  "latency-arb": latencyArb,
  "referral-sybil": referralSybil,
  "cancel-replace": cancelReplace,
  "feed-push": feedPush,
};

export { hedgedPairs, momentum, latencyArb, referralSybil, cancelReplace, feedPush };
