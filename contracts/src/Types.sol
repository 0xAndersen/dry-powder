// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice A trader's position in one market. `priceId` is the market id; for a plain perpetual it equals the
///         Pyth feed id, for cross and dated markets it is a separate identifier.
/// @dev The three terms (v3.3) are set from the market's leverage band when the position opens, and only ever made
///      stricter afterwards (see {LeverageBand}). Zero means the engine's default: liquidation at a 90% loss, the
///      engine's `profitShareBps`, no minimum hold. A market without bands leaves them at zero.
struct Position {
    uint256 margin; // USDC collateral, 6 decimals
    uint256 size; // USDC notional, 6 decimals
    uint256 entryPrice; // 18 decimals
    bool isLong;
    bytes32 priceId; // market id
    address trader;
    uint64 openedAt; // last open, increase or margin top-up, or a margin removal that lengthened its hold
    uint64 tpOrderId; // linked take-profit order, 0 if none
    uint64 slOrderId; // linked stop-loss order, 0 if none
    uint64 closeOrderId; // linked keeper-executed close order, 0 if none
    uint16 liquidationThresholdBps; // loss (price move plus funding), in bps of margin, that liquidates it
    uint16 profitShareBps; // Upside markets: the house's share of a winning close's profit, before any discount
    uint16 minHold; // seconds from `openedAt` before the trader or its orders can close it; liquidation never waits
    int256 entryFundingIndex;
}

/// @notice One leverage band of a market (v3.3). A position whose leverage, `ceil(size / margin)`, is at most
///         `maxLeverage` (and above the band before) gets the band's terms. Bands rise in leverage and only get
///         stricter: the threshold never rises, the share and the hold never fall.
struct LeverageBand {
    uint16 maxLeverage; // whole multiples
    uint16 liquidationThresholdBps; // 5000..9000: a position is liquidated once its loss reaches this share of margin
    uint16 profitShareBps; // engine's profitShareBps..5000: what the house keeps of a winning close's profit (Upside)
    uint16 minHold; // seconds a position must be held before a voluntary close can execute
}

/// @notice An instrument. Three independent switches define its structure:
///         - `quoteFeedId`: non-zero makes it a cross, priced as feed / quoteFeed (ETH/BTC, EUR/JPY, BTC in gold);
///         - `invert`: prices it as the reciprocal (JPY/USD from Pyth's USD/JPY);
///         - `expiry`: non-zero makes it a dated, cash-settled future that stops trading and settles at expiry.
struct Market {
    bool enabled; // false blocks new positions; closes and liquidations still work
    bool invert;
    uint16 maxLeverage; // whole multiples, 1..10000 (above 100x: keeper orders only)
    FeeMode feeMode; // how the market charges: fees on notional, or a share of profit only
    uint64 lastFundingTime;
    uint64 expiry; // 0 for perpetuals
    uint8 bandCount; // leverage bands (`getLeverageBands`); 0: every position on the default terms
    uint16 guardLeverage; // while `guardUntil` is ahead, opens and increases are capped at this leverage
    uint64 guardUntil; // unix seconds; set by the guardian for at most an hour at a time
    bytes32 feedId;
    bytes32 quoteFeedId; // 0 unless a cross
    uint256 maxOiPerSide; // USDC notional cap for each of long and short
    uint256 maxPositionSize; // USDC notional cap for one position, 0 for none
    uint256 skewScale; // USDC notional floor for the skew-ratio denominator
    uint256 longOi;
    uint256 shortOi;
    uint256 longUnits; // sum of size * 1e36 / entryPrice over longs; used to mark the book to market
    uint256 shortUnits;
    uint256 longMargin; // sum of margin over longs; with the profit cap it bounds what the side can win
    uint256 shortMargin;
    int256 fundingIndex; // cumulative funding per unit of notional, 1e18; positive means longs have paid
    uint256 settlementPrice; // set once a dated market has settled
    string symbol;
}

struct MarketConfig {
    string symbol;
    bytes32 feedId;
    bytes32 quoteFeedId;
    bool invert;
    uint16 maxLeverage;
    uint64 expiry;
    uint256 maxOiPerSide;
    uint256 skewScale;
}

/// @notice How a market charges.
///         - Standard: a fee on notional at open (base plus skew surcharge) and at close; fills on the adverse side of
///           the oracle's confidence band.
///         - Upside ("no fee unless you win"): no fee at open or close and fills at the mid price; a winning close
///           gives the house `profitShareBps` of the profit. Trades go through keeper orders only, which fill at a
///           price published after the order, so a mid fill can never be taken against a stale price.
enum FeeMode {
    Standard,
    Upside
}

enum OrderType {
    LimitOpen, // open when price reaches the trigger; with a marketable trigger this is a keeper-executed market order
    TakeProfit,
    StopLoss,
    Close, // keeper-executed market close; `triggerPrice` is the worst acceptable price, 0 for none
    StopOpen // open once the market trades through the trigger in the breakout direction (stop-entry)
}

/// @dev LimitOpen and StopOpen are "open orders" (they escrow margin and open or add to a position); the other
///      three are "trigger orders" linked to a live position.
struct Order {
    address trader;
    bytes32 priceId; // market id
    OrderType orderType;
    bool isLong;
    uint64 createdAt;
    uint64 expiresAt; // 0: good until cancelled; otherwise the order cannot execute after this time
    uint256 margin; // open orders only
    uint256 size; // open orders: notional to open; trigger orders: notional to close, 0 for the whole position
    uint256 triggerPrice; // 18 decimals
    uint256 takeProfit; // open orders only: bracket TP to attach on fill, 0 for none
    uint256 stopLoss; // open orders only: bracket SL to attach on fill, 0 for none
    uint256 feeBudget; // open orders only: escrowed maximum open fee
    uint256 executionFee; // keeper fee escrowed per execution (this order and each bracket)
}

struct OpenParams {
    bytes32 priceId;
    bool isLong;
    uint256 margin;
    uint256 size;
    uint256 acceptablePrice; // worst execution price accepted; 0 disables the check
    uint256 takeProfit; // optional bracket trigger, 0 for none
    uint256 stopLoss; // optional bracket trigger, 0 for none
}

struct LimitParams {
    bytes32 priceId;
    bool isLong;
    uint256 margin;
    uint256 size;
    // Limit: long fills at or below, short at or above. Stop-entry: long fills at or above, short at or below.
    uint256 triggerPrice;
    uint256 takeProfit;
    uint256 stopLoss;
    bool stopEntry; // true places a StopOpen (breakout) order instead of a LimitOpen
}

struct PositionView {
    bytes32 key;
    Position position;
    int256 fundingOwed; // positive: the position owes funding
    uint256 liquidationPrice; // long: liquidatable at or below (0 = never); short: at or above (0 = always)
    // The terms the engine applies to it, defaults resolved (v3.3):
    uint256 liquidationThresholdBps; // the loss, in bps of margin, that liquidates it
    uint256 profitShareBps; // Upside markets: the house's share of a winning close's profit, before any discount
    uint256 holdUntil; // block time from which the trader and its orders can close it (`openedAt + minHold`)
}

struct OraclePrice {
    uint256 mid;
    uint256 bid;
    uint256 ask;
    uint256 publishTime;
}

enum PriceStatus {
    Ok,
    Unavailable,
    Stale,
    Invalid,
    ConfidenceTooWide
}
