// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Base} from "./Base.t.sol";
import {Deploy} from "../script/Deploy.s.sol";
import {EngineLens} from "../src/EngineLens.sol";
import {PerpEngineBase} from "../src/PerpEngineBase.sol";
import {FeeMode, LeverageBand, Market, MarketConfig, OrderType, Position, PositionView} from "../src/Types.sol";

/// @notice v3.3: Turbo leverage priced by band. Each band of a market sets the liquidation threshold, the house's
///         share of a win and a minimum hold for the positions whose leverage falls in it; a per-position notional
///         cap; a guardian that can cap leverage for new risk for up to an hour.
contract EngineV33Test is Base {
    bytes32 internal constant TURBO = keccak256("BTC-USD-TURBO");
    uint256 internal constant TURBO_OI = 1_000_000_000e6;
    uint256 internal constant M = 10e6; // margin of most test positions

    address internal guardian = makeAddr("guardian");
    Deploy internal script;

    function setUp() public override {
        super.setUp();
        script = new Deploy();
        vm.startPrank(owner);
        engine.addMarket(
            TURBO,
            MarketConfig({
                symbol: "BTC-USD-TURBO",
                feedId: BTC,
                quoteFeedId: bytes32(0),
                invert: false,
                maxLeverage: 5000,
                expiry: 0,
                maxOiPerSide: TURBO_OI,
                skewScale: TURBO_OI
            })
        );
        engine.setMarketFeeMode(TURBO, FeeMode.Upside);
        engine.setLeverageBands(TURBO, script.turboBands(false));
        engine.setGuardian(guardian);
        vm.stopPrank();
    }

    // ───────────────────────────── Helpers ─────────────────────────────

    function _band(uint16 lev, uint16 threshold, uint16 share, uint16 hold)
        internal
        pure
        returns (LeverageBand memory)
    {
        return LeverageBand(lev, threshold, share, hold);
    }

    function _bands1(LeverageBand memory a) internal pure returns (LeverageBand[] memory b) {
        b = new LeverageBand[](1);
        b[0] = a;
    }

    function _bands2(LeverageBand memory a, LeverageBand memory c) internal pure returns (LeverageBand[] memory b) {
        b = new LeverageBand[](2);
        (b[0], b[1]) = (a, c);
    }

    /// @dev A marketable open order (filled by the keeper at the next price), returned unexecuted.
    function _marketOrder(address who, bytes32 id, bool isLong, uint256 margin, uint256 size)
        internal
        returns (uint256 orderId)
    {
        vm.prank(who);
        orderId = engine.createLimitOrder(_limit(id, isLong, margin, size, isLong ? 1_000_000e18 : 1));
    }

    /// @dev Opens (or adds to) `who`'s Turbo position at a BTC price of `usd`.
    function _turbo(address who, bool isLong, uint256 margin, uint256 size, uint256 usd) internal returns (bytes32) {
        uint256 id = _marketOrder(who, TURBO, isLong, margin, size);
        _setBtc(usd);
        _exec(id);
        return engine.positionKey(who, TURBO);
    }

    function _pos(address who) internal view returns (Position memory) {
        return engine.getPosition(who, TURBO);
    }

    function _assertTerms(address who, uint256 threshold, uint256 share, uint256 hold) internal view {
        Position memory p = _pos(who);
        assertEq(p.liquidationThresholdBps, threshold, "threshold");
        assertEq(p.profitShareBps, share, "share");
        assertEq(p.minHold, hold, "hold");
    }

    /// @dev The band the deploy schedule gives a BTC Turbo position of this leverage (whole multiples, rounded up).
    function _expectedBand(uint256 leverage) internal view returns (LeverageBand memory b) {
        LeverageBand[] memory bands = script.turboBands(false);
        for (uint256 i; i < bands.length; ++i) {
            if (bands[i].maxLeverage >= leverage) return bands[i];
        }
        return bands[bands.length - 1];
    }

    function _ceilDiv(uint256 a, uint256 b) internal pure returns (uint256) {
        return (a + b - 1) / b;
    }

    /// @dev Places `who`'s close order for all of their Turbo position and publishes a BTC price of `usd` at the first
    ///      second its hold allows a close; returns the order, ready to execute.
    function _readyClose(address who, uint256 usd) internal returns (uint256 orderId) {
        Position memory p = _pos(who);
        vm.prank(who);
        orderId = engine.setTriggerOrder(TURBO, OrderType.Close, 0, 0);
        uint256 at = uint256(p.openedAt) + p.minHold;
        if (vm.getBlockTimestamp() + 1 < at) vm.warp(at - 1);
        _setBtc(usd);
    }

    function _closeAfterHold(address who, uint256 usd) internal {
        _exec(_readyClose(who, usd));
    }

    // ───────────────────────────── Setting bands ─────────────────────────────

    function test_bands_ownerSetsAndAnyoneReadsThem() public {
        LeverageBand[] memory bands = engine.getLeverageBands(TURBO);
        assertEq(bands.length, 4);
        assertEq(engine.getMarket(TURBO).bandCount, 4);
        assertEq(bands[3].maxLeverage, 5000);
        assertEq(bands[3].liquidationThresholdBps, 8000);
        assertEq(bands[3].profitShareBps, 4200);
        assertEq(bands[3].minHold, 10);
        assertEq(engine.getLeverageBands(BTC).length, 0); // a market without bands

        LeverageBand[] memory one = _bands1(_band(100, 8500, 0, 0));
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        engine.setLeverageBands(BTC, one);

        // A Standard market may have bands too (its share is never used).
        one[0].profitShareBps = 2000;
        vm.expectEmit(address(engine));
        emit PerpEngineBase.LeverageBandsSet(BTC, one);
        vm.prank(owner);
        engine.setLeverageBands(BTC, one);
        assertEq(engine.getLeverageBands(BTC)[0].liquidationThresholdBps, 8500);

        // An empty list removes them.
        vm.prank(owner);
        engine.setLeverageBands(BTC, new LeverageBand[](0));
        assertEq(engine.getMarket(BTC).bandCount, 0);
        assertEq(engine.getLeverageBands(BTC).length, 0);

        vm.prank(owner);
        vm.expectRevert(PerpEngineBase.MarketNotFound.selector);
        engine.setLeverageBands(keccak256("nope"), one);
    }

    function test_bands_validation() public {
        vm.startPrank(owner);
        // Too many.
        LeverageBand[] memory seven = new LeverageBand[](7);
        for (uint256 i; i < 7; ++i) {
            seven[i] = _band(uint16(100 * (i + 1) + 4300), 9000, 2000, 0);
        }
        vm.expectRevert(PerpEngineBase.InvalidParam.selector);
        engine.setLeverageBands(TURBO, seven);
        // Six fit.
        uint16[6] memory levs = [uint16(1000), 2000, 3000, 4000, 4500, 5000];
        LeverageBand[] memory six = new LeverageBand[](6);
        for (uint256 i; i < 6; ++i) {
            six[i] = _band(levs[i], 9000, 2000, 0);
        }
        engine.setLeverageBands(TURBO, six);
        assertEq(engine.getMarket(TURBO).bandCount, 6);

        LeverageBand memory ok = _band(1000, 9000, 2000, 0);
        LeverageBand memory top = _band(5000, 8000, 4200, 10);
        _refuse(_bands2(ok, _band(1000, 8000, 4200, 10))); // leverage must rise
        _refuse(_bands2(_band(0, 9000, 2000, 0), top)); // from above zero
        _refuse(_bands2(ok, _band(4999, 8000, 4200, 10))); // the top band must reach the market's maximum
        _refuse(_bands2(_band(1000, 9001, 2000, 0), top)); // at most 90%
        _refuse(_bands2(ok, _band(5000, 4999, 4200, 10))); // at least 50%
        _refuse(_bands2(_band(1000, 8000, 2000, 0), _band(5000, 8500, 4200, 10))); // the threshold never rises
        _refuse(_bands2(_band(1000, 9000, 1999, 0), top)); // at least the engine's profitShareBps (20%)
        _refuse(_bands2(ok, _band(5000, 8000, 5001, 10))); // at most 50%
        _refuse(_bands2(_band(1000, 9000, 3000, 0), _band(5000, 8000, 2999, 10))); // the share never falls
        _refuse(_bands2(ok, _band(5000, 8000, 4200, 301))); // at most five minutes
        _refuse(_bands2(_band(1000, 9000, 2000, 20), _band(5000, 8000, 4200, 19))); // the hold never falls
        _refuse(_bands2(ok, _band(10_001, 8000, 4200, 10))); // within MAX_LEVERAGE
        // The bounds themselves are fine, and the top band may sit above the maximum (see setMarket).
        engine.setLeverageBands(TURBO, _bands2(_band(1000, 9000, 2000, 0), _band(10_000, 5000, 5000, 300)));
        vm.stopPrank();
    }

    function _refuse(LeverageBand[] memory bands) internal {
        vm.expectRevert(PerpEngineBase.InvalidParam.selector);
        engine.setLeverageBands(TURBO, bands);
    }

    /// The maximum of a banded market can come down (the guidance when the keeper slows: setMarket to 1000x) and go
    /// back up to the top band, not past it: leverage above the bands has no price.
    function test_bands_setMarketStaysWithinTheTopBand() public {
        vm.startPrank(owner);
        engine.setMarket(TURBO, true, 1000, TURBO_OI, TURBO_OI);
        engine.setLeverageBands(TURBO, script.turboBands(false)); // the bands can still be edited meanwhile
        engine.setMarket(TURBO, true, 5000, TURBO_OI, TURBO_OI);
        vm.expectRevert(PerpEngineBase.InvalidParam.selector);
        engine.setMarket(TURBO, true, 5001, TURBO_OI, TURBO_OI);
        // A wider schedule first, then the maximum.
        LeverageBand[] memory wider = script.turboBands(false);
        wider[3].maxLeverage = 7500;
        engine.setLeverageBands(TURBO, wider);
        engine.setMarket(TURBO, true, 7500, TURBO_OI, TURBO_OI);
        // MAX_LEVERAGE is 10,000 for markets without bands.
        engine.setMarket(BTC, true, 10_000, MAX_OI_PER_SIDE, SKEW_SCALE);
        vm.expectRevert(PerpEngineBase.InvalidParam.selector);
        engine.setMarket(BTC, true, 10_001, MAX_OI_PER_SIDE, SKEW_SCALE);
        vm.stopPrank();
        assertEq(engine.MAX_LEVERAGE(), 10_000);
    }

    /// The deploy lists BTC and ETH Turbo's 3000x and 5000x bands closed: with the market at 2000x a 2001x or a
    /// 5000x order is refused, and once the owner raises the maximum to the top band they fill on their bands' terms.
    function test_bands_aBandAboveTheMaximumIsListedClosed() public {
        vm.prank(owner);
        engine.setMarket(TURBO, true, 2000, TURBO_OI, TURBO_OI);
        vm.startPrank(alice);
        vm.expectRevert(PerpEngineBase.LeverageOutOfRange.selector);
        engine.createLimitOrder(_limit(TURBO, true, M, 2001 * M, 1_000_000e18));
        vm.expectRevert(PerpEngineBase.LeverageOutOfRange.selector);
        engine.createLimitOrder(_limit(TURBO, true, M, 5000 * M, 1_000_000e18));
        vm.stopPrank();
        _turbo(alice, true, M, 2000 * M, 100_000);
        _assertTerms(alice, 9000, 2600, 10);

        vm.prank(owner);
        engine.setMarket(TURBO, true, 5000, TURBO_OI, TURBO_OI);
        _turbo(bob, true, M, 3000 * M, 100_000);
        _assertTerms(bob, 8000, 2600, 10);
        _turbo(carol, true, M, 5000 * M, 100_000);
        _assertTerms(carol, 8000, 4200, 10);
    }

    /// L-8: margin removal that moves a position into a band with a longer hold restarts the hold from the removal,
    /// as an increase does: an exit cannot find the new band's hold already run out.
    function test_hold_marginRemovalIntoALongerHoldRestartsIt() public {
        // A Standard market with bands low enough for margin removal (at most 100x) to cross one.
        vm.prank(owner);
        engine.setLeverageBands(BTC, _bands2(_band(50, 9_000, 2_000, 0), _band(100, 9_000, 2_000, 20)));
        _flatFees();
        _open(alice, BTC, true, 1_000e6, 40_000e6); // 40x: no hold
        skip(3_600); // long after the open
        _setBtc(100_000);
        vm.prank(alice);
        engine.removeMargin(BTC, 500e6, _noBytes()); // 80x: the 100x band, held 20 s
        Position memory p = engine.getPosition(alice, BTC);
        assertEq(p.minHold, 20);
        uint256 t0 = vm.getBlockTimestamp();
        assertEq(p.openedAt, t0, "the hold runs from the removal");
        assertEq(lens.getTraderPositions(alice)[0].holdUntil, t0 + 20);

        vm.warp(t0 + 19);
        _publish(BTC, 100_000e8, 0, -8);
        vm.prank(alice);
        vm.expectRevert(PerpEngineBase.HoldNotOver.selector);
        engine.closePosition(BTC, 0, 0, _noBytes());
        vm.warp(t0 + 20);
        _publish(BTC, 100_000e8, 0, -8);
        _close(alice, BTC);
        assertEq(engine.getPosition(alice, BTC).trader, address(0));

        // A removal that stays in its band's hold (or one no longer) leaves `openedAt` alone.
        _open(bob, BTC, true, 1_000e6, 80_000e6); // 80x: held 20 s
        uint256 opened = vm.getBlockTimestamp();
        skip(60);
        _setBtc(100_000);
        vm.prank(bob);
        engine.removeMargin(BTC, 100e6, _noBytes()); // 88.9x: the same band
        assertEq(engine.getPosition(bob, BTC).openedAt, opened);
    }

    /// The engine's share is every band's floor: it cannot rise above the lowest band of any market.
    function test_bands_profitShareCannotRiseAboveALowestBand() public {
        vm.startPrank(owner);
        vm.expectRevert(PerpEngineBase.InvalidParam.selector);
        engine.setProfitShare(2_001);
        engine.setProfitShare(1_900); // lowering is fine
        LeverageBand[] memory bands = script.turboBands(false);
        bands[0].profitShareBps = 2_500;
        bands[1].profitShareBps = 2_600;
        engine.setLeverageBands(TURBO, bands);
        engine.setProfitShare(2_500);
        vm.expectRevert(PerpEngineBase.InvalidParam.selector);
        engine.setProfitShare(2_501);
        vm.stopPrank();
    }

    // ───────────────────────────── Terms at open ─────────────────────────────

    /// Without bands a market works as before: nothing is stored, and the defaults apply (90%, the engine's share,
    /// no hold), the share as it stands when the position closes.
    function test_terms_noBandsMeansTheDefaults() public {
        vm.prank(owner);
        engine.setLeverageBands(TURBO, new LeverageBand[](0));
        bytes32 key = _turbo(alice, true, M, 50_000e6, 100_000);
        _assertTerms(alice, 0, 0, 0);
        PositionView memory v = lens.getTraderPositions(alice)[0];
        assertEq(v.liquidationThresholdBps, 9_000);
        assertEq(v.profitShareBps, 2_000);
        assertEq(v.holdUntil, v.position.openedAt);
        (uint256 threshold, uint256 share, uint256 hold) = engine.quoteTerms(bob, TURBO, 50_000e6, M);
        assertEq(threshold, 9_000);
        assertEq(share, 2_000);
        assertEq(hold, 0);
        // -0.018%: 90% of margin, as in v3.2.
        _setPrice(BTC, 99_983e8, 0, -8);
        vm.expectRevert(PerpEngineBase.NothingToLiquidate.selector);
        engine.liquidateBatch(_keys(key), _noBytes());
        _setPrice(BTC, 99_982e8, 0, -8);
        engine.liquidateBatch(_keys(key), _noBytes());
    }

    /// Leverage is `ceil(size / margin)`: a position exactly at a band's top is in it, a unit of notional more is in
    /// the next one.
    function test_terms_bandAtEveryBoundary() public {
        uint16[5] memory edges = [uint16(1), 1000, 2000, 3000, 5000];
        address[5] memory who = [alice, bob, carol, makeAddr("dan"), makeAddr("erin")];
        for (uint256 i; i < 5; ++i) {
            _fund(who[i], 1_000_000e6);
            uint256 size = M * edges[i];
            LeverageBand memory at = _expectedBand(edges[i]);
            (uint256 t, uint256 s, uint256 h) = engine.quoteTerms(address(0), TURBO, size, M);
            assertEq(t, at.liquidationThresholdBps);
            assertEq(s, at.profitShareBps);
            assertEq(h, at.minHold);
            _turbo(who[i], true, M, size, 100_000);
            _assertTerms(who[i], at.liquidationThresholdBps, at.profitShareBps, at.minHold);
            if (edges[i] == 5000) continue;
            // One unit of notional more falls in the next band (`quoteTerms` is the engine's own arithmetic).
            LeverageBand memory next = _expectedBand(uint256(edges[i]) + 1);
            (t, s, h) = engine.quoteTerms(address(0), TURBO, size + 1, M);
            assertEq(t, next.liquidationThresholdBps, "next threshold");
            assertEq(s, next.profitShareBps, "next share");
            assertEq(h, next.minHold, "next hold");
        }
        // 1000x and 1001x, 2000x and 2001x, 3000x and 3001x as positions of their own.
        uint16[3] memory over = [uint16(1001), 2001, 3001];
        for (uint256 i; i < 3; ++i) {
            address w = makeAddr(string.concat("over", vm.toString(i)));
            _fund(w, 1_000_000e6);
            _turbo(w, false, M, M * over[i], 100_000);
            LeverageBand memory b = _expectedBand(over[i]);
            _assertTerms(w, b.liquidationThresholdBps, b.profitShareBps, b.minHold);
        }
        assertEq(_expectedBand(1001).profitShareBps, 2600);
        assertEq(_expectedBand(2001).liquidationThresholdBps, 8000);
        assertEq(_expectedBand(3001).profitShareBps, 4200);
    }

    /// The lens reports a position's terms as the engine applies them, and its liquidation price at its threshold.
    function test_terms_lensReportsThem() public {
        bytes32 key = _turbo(alice, true, M, 50_000e6, 100_000);
        PositionView memory v = lens.getTraderPositions(alice)[0];
        assertEq(v.key, key);
        assertEq(v.liquidationThresholdBps, 8_000);
        assertEq(v.profitShareBps, 4_200);
        assertEq(v.holdUntil, uint256(v.position.openedAt) + 10);
        assertEq(v.liquidationPrice, 99_984e18); // 80% of 10 is 8: a 0.016% move on 50,000
        (,, uint256 liq,) = lens.getPositionState(key, 100_000e18);
        assertEq(liq, 99_984e18);

        EngineLens.MarketView[] memory ms = lens.getMarkets();
        EngineLens.MarketView memory t = ms[ms.length - 1];
        assertEq(t.id, TURBO);
        assertEq(t.bands.length, 4);
        assertEq(t.bands[1].profitShareBps, 2600);
        assertEq(t.maxLeverageNow, 5000);
        assertEq(ms[0].bands.length, 0);
    }

    /// At 5000x the top band liquidates at an 80% loss of margin: not at 7.5 of 10, at 8.
    function test_terms_topBandIsLiquidatedAtAnEightyPercentLoss() public {
        bytes32 key = _turbo(alice, true, M, 50_000e6, 100_000);
        _setPrice(BTC, 99_985e8, 0, -8); // -0.015%: a loss of 7.5
        vm.expectRevert(PerpEngineBase.NothingToLiquidate.selector);
        engine.liquidateBatch(_keys(key), _noBytes());
        _setPrice(BTC, 99_984e8, 0, -8); // -0.016%: 8, the threshold, still inside the 10 s hold
        vm.prank(keeper);
        engine.liquidateBatch(_keys(key), _noBytes());
        assertEq(_pos(alice).trader, address(0));
        // The whole margin goes: 2% to the liquidator, the rest to the vault.
        assertEq(vault.totalTraderLosses(), 9.8e6);
        assertEq(usdc.balanceOf(keeper), 0.2e6 + EXEC_FEE);
        _assertEngineSolvent();

        // A short in the same band, from the other side.
        key = _turbo(bob, false, M, 50_000e6, 100_000);
        _setPrice(BTC, 100_015e8, 0, -8);
        vm.expectRevert(PerpEngineBase.NothingToLiquidate.selector);
        engine.liquidateBatch(_keys(key), _noBytes());
        _setPrice(BTC, 100_016e8, 0, -8);
        engine.liquidateBatch(_keys(key), _noBytes());
        assertEq(_pos(bob).trader, address(0));
    }

    /// A winning close pays its band's share of the profit, rounded up; with a referrer 5% less, of which the
    /// referrer gets 10%.
    function test_terms_shareAtCloseInEveryBand() public {
        LeverageBand[] memory bands = script.turboBands(false);
        vm.prank(bob);
        engine.setReferrer(carol);
        for (uint256 i; i < bands.length; ++i) {
            uint256 lev = bands[i].maxLeverage;
            uint256 share = bands[i].profitShareBps;
            uint256 profit = lev * 1_000; // +0.01% on 10 x lev
            // Alice has no referrer.
            bytes32 key = _turbo(alice, true, M, M * lev, 100_000);
            uint256 fee = _ceilDiv(profit * share, 10_000);
            uint256 orderId = _readyClose(alice, 100_010);
            uint256 before = _bal(alice);
            vm.expectEmit(address(engine));
            emit PerpEngineBase.PositionClosed(key, alice, TURBO, 100_010e18, int256(profit), fee, M + profit - fee);
            _exec(orderId);
            assertEq(_bal(alice) - before, M + profit - fee);

            // Bob has one: 5% off the share, and carol is credited 10% of what he pays.
            key = _turbo(bob, true, M, M * lev, 100_000);
            uint256 owed = engine.claimable(carol);
            uint256 discounted = fee - (fee * 500) / 10_000;
            orderId = _readyClose(bob, 100_010);
            vm.expectEmit(address(engine));
            emit PerpEngineBase.PositionClosed(
                key, bob, TURBO, 100_010e18, int256(profit), discounted, M + profit - discounted
            );
            _exec(orderId);
            assertEq(engine.claimable(carol) - owed, (discounted * 1_000) / 10_000);
        }
        assertEq(bands[3].profitShareBps, 4_200);
        _assertEngineSolvent();
    }

    // ───────────────────────────── Terms after changes ─────────────────────────────

    /// An increase takes the band of the merged position and keeps the stricter of each term, so leverage brought
    /// down by an addition never loosens them, while an addition that raises the leverage tightens them.
    function test_terms_increaseKeepsTheStricter() public {
        // 5000x, then 10 more of margin at 1000x: 60,000 on 20 is 3000x, whose band (80%, 26%) is looser on the
        // share; the position keeps 42%.
        _turbo(alice, true, M, 50_000e6, 100_000);
        _turbo(alice, true, M, 10_000e6, 100_000);
        assertEq(_pos(alice).size, 60_000e6);
        _assertTerms(alice, 8_000, 4_200, 10);
        // ... and stays there however far margin brings it down.
        _turbo(alice, true, 1_000e6, 1_000e6, 100_000);
        _assertTerms(alice, 8_000, 4_200, 10);

        // 1000x (90%, 20%, held 5 s), then an addition at 3000x: 40,000 on 20 is 2000x, the 2000x band.
        _turbo(bob, false, M, 10_000e6, 100_000);
        _assertTerms(bob, 9_000, 2_000, 5);
        (uint256 t, uint256 s, uint256 h) = engine.quoteTerms(bob, TURBO, 30_000e6, M);
        _turbo(bob, false, M, 30_000e6, 100_000);
        _assertTerms(bob, 9_000, 2_600, 10);
        assertEq(t, 9_000);
        assertEq(s, 2_600);
        assertEq(h, 10);
        // Another at 5000x: 90,000 on 30 is 3000x: the threshold goes to 80%, the share stays 26%.
        _turbo(bob, false, M, 50_000e6, 100_000);
        _assertTerms(bob, 8_000, 2_600, 10);
    }

    /// A position opened before its market had bands takes the band's terms on an increase; one whose market lost its
    /// bands keeps its own.
    function test_terms_bandsAddedOrRemovedLater() public {
        vm.prank(owner);
        engine.setLeverageBands(TURBO, new LeverageBand[](0));
        _turbo(alice, true, M, 50_000e6, 100_000);
        _assertTerms(alice, 0, 0, 0);
        LeverageBand[] memory bands = script.turboBands(false); // (before the prank: it is a call too)
        vm.prank(owner);
        engine.setLeverageBands(TURBO, bands);
        _assertTerms(alice, 0, 0, 0); // nothing changes for an open position
        _turbo(alice, true, M, 10_000e6, 100_000); // 3000x after the addition
        _assertTerms(alice, 8_000, 2_600, 10);

        _turbo(bob, true, M, 50_000e6, 100_000);
        vm.prank(owner);
        engine.setLeverageBands(TURBO, new LeverageBand[](0));
        _turbo(bob, true, M, 50_000e6, 100_000);
        _assertTerms(bob, 8_000, 4_200, 10);
    }

    /// Margin added never loosens the terms; margin taken out moves the position to the band of its higher leverage
    /// where that is stricter.
    function test_terms_marginChangesOnlyTighten() public {
        // A Standard market with bands low enough for margin removal (at most 100x) to cross one.
        vm.prank(owner);
        engine.setLeverageBands(BTC, _bands2(_band(50, 9_000, 2_000, 0), _band(100, 8_500, 2_500, 5)));
        _flatFees();
        _open(alice, BTC, true, 1_000e6, 40_000e6); // 40x
        assertEq(engine.getPosition(alice, BTC).liquidationThresholdBps, 9_000);
        _setBtc(100_000);
        vm.prank(alice);
        engine.removeMargin(BTC, 500e6, _noBytes()); // 80x: the 100x band
        Position memory p = engine.getPosition(alice, BTC);
        assertEq(p.margin, 500e6);
        assertEq(p.liquidationThresholdBps, 8_500);
        assertEq(p.profitShareBps, 2_500);
        assertEq(p.minHold, 5);
        vm.prank(alice);
        engine.addMargin(BTC, 1_500e6); // back to 20x: nothing loosens
        p = engine.getPosition(alice, BTC);
        assertEq(p.liquidationThresholdBps, 8_500);
        assertEq(p.minHold, 5);
        // The lens prices its liquidation at 85%: 1,700 of 2,000 on 40,000 is a 4.25% move.
        assertEq(lens.getTraderPositions(alice)[0].liquidationPrice, 95_750e18);
    }

    // ───────────────────────────── Minimum hold ─────────────────────────────

    /// Above 1000x a position is held 10 s: a close order at `openedAt + 9` waits on the book, at `openedAt + 10` it
    /// fills. Block time has whole-second resolution, so the hold is counted in whole seconds.
    function test_hold_closeWaitsUntilTheLastSecond() public {
        _turbo(alice, true, M, 20_000e6, 100_000); // 2000x: 90%, 26%, 10 s
        Position memory p = _pos(alice);
        uint256 t0 = p.openedAt;
        vm.prank(alice);
        uint256 closeId = engine.setTriggerOrder(TURBO, OrderType.Close, 0, 0);

        vm.warp(t0 + 9);
        _publish(BTC, 100_000e8, 0, -8);
        vm.prank(keeper);
        vm.expectRevert(PerpEngineBase.HoldNotOver.selector);
        engine.executeOrder(closeId, _noBytes());
        assertEq(engine.getOrder(closeId).trader, alice, "the order waits");
        assertEq(_pos(alice).closeOrderId, closeId);

        vm.warp(t0 + 10);
        _publish(BTC, 100_000e8, 0, -8);
        _exec(closeId);
        assertEq(_pos(alice).trader, address(0));
        _assertEngineSolvent();
    }

    /// Take-profits and stop-losses wait for the hold too; liquidation never does.
    function test_hold_triggersWait_liquidationDoesNot() public {
        _turbo(alice, true, M, 20_000e6, 100_000); // 2000x, held 10 s
        uint256 t0 = _pos(alice).openedAt;
        vm.startPrank(alice);
        uint256 tp = engine.setTriggerOrder(TURBO, OrderType.TakeProfit, 100_010e18, 0);
        vm.stopPrank();
        vm.warp(t0 + 5);
        _publish(BTC, 100_020e8, 0, -8); // through the take-profit
        vm.prank(keeper);
        vm.expectRevert(PerpEngineBase.HoldNotOver.selector);
        engine.executeOrder(tp, _noBytes());
        vm.warp(t0 + 10);
        _publish(BTC, 100_020e8, 0, -8);
        _exec(tp);
        assertEq(_pos(alice).trader, address(0));

        _turbo(bob, true, M, 20_000e6, 100_000);
        t0 = _pos(bob).openedAt;
        vm.prank(bob);
        uint256 sl = engine.setTriggerOrder(TURBO, OrderType.StopLoss, 99_990e18, 0);
        vm.warp(t0 + 3);
        _publish(BTC, 99_980e8, 0, -8);
        vm.prank(keeper);
        vm.expectRevert(PerpEngineBase.HoldNotOver.selector);
        engine.executeOrder(sl, _noBytes());
        // Two seconds into the hold the price runs through the liquidation price: liquidated at once.
        vm.warp(t0 + 4);
        _publish(BTC, 99_950e8, 0, -8); // -0.05%: 10 of a 9 threshold
        vm.prank(keeper);
        engine.liquidateBatch(_keys(engine.positionKey(bob, TURBO)), _noBytes());
        assertEq(_pos(bob).trader, address(0));
        assertEq(engine.getOrder(sl).trader, address(0)); // its orders go with it
        _assertEngineSolvent();
    }

    /// An increase restarts the hold from its fill and keeps the longer one; the 1000x band has none.
    function test_hold_increaseRestartsIt() public {
        _turbo(alice, true, M, 10_000e6, 100_000); // 1000x: held 5 s
        _assertTerms(alice, 9_000, 2_000, 5);
        vm.prank(alice);
        uint256 closeId = engine.setTriggerOrder(TURBO, OrderType.Close, 0, 0);
        // An addition to 3000x: held 10 s from the increase.
        _turbo(alice, true, M, 50_000e6, 100_000);
        Position memory p = _pos(alice);
        assertEq(p.minHold, 10);
        uint256 t1 = p.openedAt;
        vm.warp(t1 + 9);
        _publish(BTC, 100_000e8, 0, -8);
        vm.prank(keeper);
        vm.expectRevert(PerpEngineBase.HoldNotOver.selector);
        engine.executeOrder(closeId, _noBytes());
        vm.warp(t1 + 10);
        _publish(BTC, 100_000e8, 0, -8);
        _exec(closeId);
        assertEq(_pos(alice).trader, address(0));

        // The 1000x band holds 5 s: a close waits through `openedAt + 4` and goes at `openedAt + 5`.
        _turbo(bob, true, M, 10_000e6, 100_000);
        uint256 t2 = _pos(bob).openedAt;
        vm.prank(bob);
        closeId = engine.setTriggerOrder(TURBO, OrderType.Close, 0, 0);
        vm.warp(t2 + 4);
        _publish(BTC, 100_000e8, 0, -8);
        vm.prank(keeper);
        vm.expectRevert(PerpEngineBase.HoldNotOver.selector);
        engine.executeOrder(closeId, _noBytes());
        vm.warp(t2 + 5);
        _publish(BTC, 100_000e8, 0, -8);
        _exec(closeId);
        assertEq(_pos(bob).trader, address(0));
    }

    /// Dated-market settlement is not a voluntary close: it never waits for a hold.
    function test_hold_settlementDoesNotWait() public {
        vm.startPrank(owner);
        engine.setMarket(FUT, true, 250, MAX_OI_PER_SIDE, SKEW_SCALE);
        engine.setLeverageBands(FUT, _bands2(_band(100, 9_000, 2_000, 0), _band(250, 9_000, 2_000, 300)));
        vm.stopPrank();
        vm.prank(alice);
        uint256 id = engine.createLimitOrder(_limit(FUT, true, M, 2_000e6, 101_000e18)); // 200x: held 5 minutes
        _setBtc(100_000);
        _exec(id);
        assertEq(engine.getPosition(alice, FUT).minHold, 300);
        vm.warp(EXPIRY);
        _setBtc(100_010);
        engine.settleMarket(FUT, _noBytes());
        bytes32[] memory keys = _keys(engine.positionKey(alice, FUT));
        assertEq(engine.settlePositions(keys), 1);
        assertEq(engine.getPosition(alice, FUT).trader, address(0));
    }

    // ───────────────────────────── Notional cap ─────────────────────────────

    function test_maxPositionSize_capsOpensAndIncreases() public {
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        engine.setMaxPositionSize(TURBO, 1);
        vm.expectEmit(address(engine));
        emit PerpEngineBase.MaxPositionSizeSet(TURBO, 5_000_000e6);
        vm.prank(owner);
        engine.setMaxPositionSize(TURBO, 5_000_000e6);
        assertEq(engine.getMarket(TURBO).maxPositionSize, 5_000_000e6);

        // One order larger than the cap is refused as it is placed.
        vm.prank(alice);
        vm.expectRevert(PerpEngineBase.PositionTooLarge.selector);
        engine.createLimitOrder(_limit(TURBO, true, 1_001e6, 5_005_000e6, 1_000_000e18));
        // Exactly the cap opens.
        _turbo(alice, true, 1_000e6, 5_000_000e6, 100_000);
        // An increase past it cannot fill: the order rests.
        uint256 id = _marketOrder(alice, TURBO, true, M, 10_000e6);
        _setBtc(100_000);
        vm.prank(keeper);
        vm.expectRevert(PerpEngineBase.PositionTooLarge.selector);
        engine.executeOrder(id, _noBytes());
        // Zero lifts the cap.
        vm.prank(owner);
        engine.setMaxPositionSize(TURBO, 0);
        _setBtc(100_000);
        _exec(id);
        assertEq(_pos(alice).size, 5_010_000e6);
        _assertEngineSolvent();
    }

    // ───────────────────────────── Guardian ─────────────────────────────

    function test_guardian_setByTheOwner() public {
        assertEq(engine.guardian(), guardian);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        engine.setGuardian(alice);
        address next = makeAddr("next");
        vm.expectEmit(address(engine));
        emit PerpEngineBase.GuardianSet(next);
        vm.prank(owner);
        engine.setGuardian(next);
        assertEq(engine.guardian(), next);
        vm.prank(guardian);
        vm.expectRevert(PerpEngineBase.NotGuardian.selector);
        engine.setLeverageGuard(TURBO, 1000, 60);
    }

    /// The guardian can only lower leverage for new risk (to at least 1x, below the market's maximum), for an hour
    /// at most; nobody else but the owner can.
    function test_guardian_canOnlyLowerForAnHourAtMost() public {
        vm.prank(alice);
        vm.expectRevert(PerpEngineBase.NotGuardian.selector);
        engine.setLeverageGuard(TURBO, 1000, 60);
        vm.prank(alice);
        vm.expectRevert(PerpEngineBase.NotGuardian.selector);
        engine.clearLeverageGuard(TURBO);

        vm.startPrank(guardian);
        vm.expectRevert(PerpEngineBase.InvalidParam.selector);
        engine.setLeverageGuard(TURBO, 5000, 60); // not a cap: the market's maximum
        vm.expectRevert(PerpEngineBase.InvalidParam.selector);
        engine.setLeverageGuard(TURBO, 6000, 60); // a raise
        vm.expectRevert(PerpEngineBase.InvalidParam.selector);
        engine.setLeverageGuard(TURBO, 0, 60); // below 1x
        vm.expectRevert(PerpEngineBase.InvalidParam.selector);
        engine.setLeverageGuard(TURBO, 1000, 0);
        vm.expectRevert(PerpEngineBase.InvalidParam.selector);
        engine.setLeverageGuard(TURBO, 1000, 3_601); // more than an hour
        vm.expectRevert(PerpEngineBase.MarketNotFound.selector);
        engine.setLeverageGuard(keccak256("nope"), 1000, 60);
        uint64 until = uint64(block.timestamp + 3_600);
        vm.expectEmit(address(engine));
        emit PerpEngineBase.LeverageGuardSet(TURBO, 1000, until, guardian);
        engine.setLeverageGuard(TURBO, 1000, 3_600);
        vm.stopPrank();
        Market memory m = engine.getMarket(TURBO);
        assertEq(m.guardLeverage, 1000);
        assertEq(m.guardUntil, until);
        assertEq(m.maxLeverage, 5000); // the owner's setting is untouched
        assertEq(lens.getMarkets()[6].maxLeverageNow, 1000);

        // It lapses by itself: the last second it holds, then gone.
        vm.warp(until - 1);
        vm.prank(alice);
        vm.expectRevert(PerpEngineBase.LeverageOutOfRange.selector);
        engine.createLimitOrder(_limit(TURBO, true, M, 10_010e6, 1_000_000e18));
        vm.warp(until);
        vm.prank(alice);
        engine.createLimitOrder(_limit(TURBO, true, M, 50_000e6, 1_000_000e18));
        assertEq(lens.getMarkets()[6].maxLeverageNow, 5000);
    }

    /// While capped, opens and increases above the cap are refused (an order placed before waits), positions
    /// already open keep everything, and the owner (or the guardian) lifts the cap at once.
    function test_guardian_capsNewRiskOnly_ownerClears() public {
        _turbo(alice, true, M, 50_000e6, 100_000); // 5000x before the cap
        uint256 resting = _marketOrder(bob, TURBO, true, M, 50_000e6);
        vm.prank(guardian);
        engine.setLeverageGuard(TURBO, 1000, 600);

        _setBtc(100_000);
        vm.prank(keeper);
        vm.expectRevert(PerpEngineBase.LeverageOutOfRange.selector);
        engine.executeOrder(resting, _noBytes());
        vm.prank(carol);
        vm.expectRevert(PerpEngineBase.LeverageOutOfRange.selector);
        engine.createLimitOrder(_limit(TURBO, true, M, 10_001e6, 1_000_000e18));
        _turbo(carol, true, M, 10_000e6, 100_000); // 1000x fills
        // An increase is a trade like any other: at most the cap.
        vm.prank(alice);
        vm.expectRevert(PerpEngineBase.LeverageOutOfRange.selector);
        engine.createLimitOrder(_limit(TURBO, true, M, 20_000e6, 1_000_000e18));
        // The position opened before keeps its 5000x and its terms, and closes as usual.
        _assertTerms(alice, 8_000, 4_200, 10);
        _closeAfterHold(alice, 100_001);
        assertEq(_pos(alice).trader, address(0));

        // The guardian may tighten, loosen within the maximum, or extend up to an hour from now.
        vm.startPrank(guardian);
        engine.setLeverageGuard(TURBO, 500, 3_600);
        engine.setLeverageGuard(TURBO, 2000, 60);
        vm.stopPrank();
        assertEq(engine.getMarket(TURBO).guardLeverage, 2000);

        vm.expectEmit(address(engine));
        emit PerpEngineBase.LeverageGuardSet(TURBO, 0, 0, owner);
        vm.prank(owner);
        engine.clearLeverageGuard(TURBO);
        assertEq(engine.getMarket(TURBO).guardUntil, 0);
        _setBtc(100_000);
        _exec(resting);
        assertEq(_pos(bob).size, 50_000e6);

        vm.prank(guardian);
        engine.setLeverageGuard(TURBO, 1000, 60);
        vm.prank(guardian);
        engine.clearLeverageGuard(TURBO); // the guardian can lift its own cap too
        assertEq(engine.getMarket(TURBO).guardLeverage, 0);
    }

    // ───────────────────────────── Fuzz ─────────────────────────────

    /// Any leverage and margin: the stored terms are the band of `ceil(size / margin)`, as quoted beforehand and as
    /// the lens reports them; the position is liquidatable exactly past its own threshold.
    function testFuzz_termsFollowTheBand(uint256 margin, uint256 size, bool isLong) public {
        margin = bound(margin, 5e6, 2_000e6);
        size = bound(size, margin, margin * 5000);
        (uint256 qt, uint256 qs, uint256 qh) = engine.quoteTerms(alice, TURBO, size, margin);
        bytes32 key = _turbo(alice, isLong, margin, size, 100_000);
        LeverageBand memory b = _expectedBand(_ceilDiv(size, margin));
        _assertTerms(alice, b.liquidationThresholdBps, b.profitShareBps, b.minHold);
        assertEq(qt, b.liquidationThresholdBps);
        assertEq(qs, b.profitShareBps);
        assertEq(qh, b.minHold);
        PositionView memory v = lens.getTraderPositions(alice)[0];
        assertEq(v.liquidationThresholdBps, b.liquidationThresholdBps);
        assertEq(v.profitShareBps, b.profitShareBps);
        // Liquidatable at its liquidation price, and not before it. (Losses are rounded up, so the edge is blurred
        // by less than entry / size wei of price.)
        (,,, bool at) = lens.getPositionState(key, v.liquidationPrice);
        assertTrue(at);
        uint256 slack = 100_000e18 / size + 1;
        uint256 before = isLong ? v.liquidationPrice + slack : v.liquidationPrice - slack;
        (,,, bool early) = lens.getPositionState(key, before);
        assertFalse(early);
    }

    /// Any two trades on one position: its terms are the stricter of the first trade's band and the merged
    /// position's band.
    function testFuzz_increaseIsTheStricter(uint256 m1, uint256 s1, uint256 m2, uint256 s2) public {
        m1 = bound(m1, 5e6, 1_000e6);
        s1 = bound(s1, m1, m1 * 5000);
        m2 = bound(m2, 5e6, 1_000e6);
        s2 = bound(s2, m2, m2 * 5000);
        _turbo(alice, true, m1, s1, 100_000);
        _turbo(alice, true, m2, s2, 100_000);
        LeverageBand memory a = _expectedBand(_ceilDiv(s1, m1));
        LeverageBand memory b = _expectedBand(_ceilDiv(s1 + s2, m1 + m2));
        _assertTerms(
            alice,
            a.liquidationThresholdBps < b.liquidationThresholdBps
                ? a.liquidationThresholdBps
                : b.liquidationThresholdBps,
            a.profitShareBps > b.profitShareBps ? a.profitShareBps : b.profitShareBps,
            a.minHold > b.minHold ? a.minHold : b.minHold
        );
        _assertEngineSolvent();
    }
}
