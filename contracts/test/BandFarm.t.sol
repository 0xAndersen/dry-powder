// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Base} from "./Base.t.sol";
import {Deploy} from "../script/Deploy.s.sol";
import {PerpEngineBase} from "../src/PerpEngineBase.sol";
import {FeeMode, LeverageBand, MarketConfig, OrderType, Position} from "../src/Types.sol";

/// @notice Regression for the review's HIGH-2 (PocBandFarm, ported): the hedged-pair farm against every BTC and ETH
///         Turbo band on the deployed schedule. A long on one account and a short on another at the same mid, both
///         self-referred to a third address of the farmer's (5% off the share, 10% of it back); the price jumps past
///         the short's liquidation by an overshoot and stays there; the short is liquidated (the farmer, as the
///         keeper, takes the 2% liquidator fee back) and the long closes once its hold is over. The measure is the
///         vault's house balance per pair, in thousandths of one leg's margin.
///
///         What the review found, and what these tests hold the branch to: the edge is
///         0.98 - (1 - 0.855 s) * min(lev * move, 10) in every band, so it breaks even about 1.5 to 3 bp past the
///         liquidation, and the top bands' tail is many times their body. A keeper filling on the first price past
///         the liquidation within 0.5 s leaves 0.8 to 1.1 bp on a volatile day (the v3.3 model's mean; see
///         SECURITY.md): every band ahead. So the markets open at 2000x, the 3000x and 5000x bands wait for a keeper
///         measured at 0.5 s, and the 1000x band holds a position 5 s too.
contract BandFarmTest is Base {
    bytes32 internal constant TURBO = keccak256("BTC-USD-TURBO");
    bytes32 internal constant TURBO_ETH = keccak256("ETH-USD-TURBO");
    uint256 internal constant TURBO_OI = 1_000_000_000e6;
    uint256 internal constant M = 1_000e6; // one leg's margin
    /// @dev Deploy.s.sol's TURBO_OPEN_LEVERAGE (internal there; Deploy.t.sol checks the deployed markets carry it).
    uint16 internal constant OPEN_LEVERAGE = 2000;

    Deploy internal script;
    uint256 internal farmNonce;

    function setUp() public override {
        super.setUp();
        script = new Deploy();
        vm.startPrank(owner);
        engine.addMarket(TURBO, MarketConfig("BTC-USD-TURBO", BTC, bytes32(0), false, 5000, 0, TURBO_OI, TURBO_OI));
        engine.setMarketFeeMode(TURBO, FeeMode.Upside);
        engine.setLeverageBands(TURBO, script.turboBands(false));
        engine.addMarket(TURBO_ETH, MarketConfig("ETH-USD-TURBO", ETH, bytes32(0), false, 5000, 0, TURBO_OI, TURBO_OI));
        engine.setMarketFeeMode(TURBO_ETH, FeeMode.Upside);
        engine.setLeverageBands(TURBO_ETH, script.turboBands(true));
        vm.stopPrank();
    }

    // ───────────────────────────── The farm ─────────────────────────────

    function _setRaw(bytes32 market, uint256 price8) internal {
        _setPrice(market == TURBO ? BTC : ETH, int64(uint64(price8)), 0, -8);
    }

    function _marketOrder(address who, bytes32 id, bool isLong, uint256 margin, uint256 size)
        internal
        returns (uint256 orderId)
    {
        vm.prank(who);
        orderId = engine.createLimitOrder(_limit(id, isLong, margin, size, isLong ? 1_000_000e18 : 1));
    }

    /// @dev Opens a self-referred hedged pair at `lev` in `market` at `p0` USD; returns the two accounts.
    function _openPair(bytes32 market, uint256 lev, uint256 p0) internal returns (address lo, address sh) {
        ++farmNonce;
        lo = makeAddr(string.concat("farmLong", vm.toString(farmNonce)));
        sh = makeAddr(string.concat("farmShort", vm.toString(farmNonce)));
        address ref = makeAddr(string.concat("farmRef", vm.toString(farmNonce)));
        _fund(lo, 100_000_000e6);
        _fund(sh, 100_000_000e6);
        vm.prank(lo);
        engine.setReferrer(ref);
        vm.prank(sh);
        engine.setReferrer(ref);
        uint256 loId = _marketOrder(lo, market, true, M, M * lev);
        uint256 shId = _marketOrder(sh, market, false, M, M * lev);
        _setRaw(market, p0 * 1e8);
        _exec(loId);
        _exec(shId);
    }

    /// @dev One round: the price jumps past the short's liquidation by `extraBps` and stays; the short is liquidated
    ///      and the long closes the first second its hold allows. Returns the house balance change per pair in
    ///      thousandths of a leg's margin, and the move the long was paid on (1e18 = 100%).
    function _farmOnce(bytes32 market, uint256 lev, uint256 p0, uint256 extraBps)
        internal
        returns (int256 milli, uint256 move)
    {
        (address lo, address sh) = _openPair(market, lev, p0);
        Position memory lp = engine.getPosition(lo, market);
        uint256 base = p0 * 1e8;
        uint256 liqPart = (base * lp.liquidationThresholdBps + (lev * 10_000 - 1)) / (lev * 10_000);
        uint256 p1 = base + liqPart + (base * extraBps) / 10_000;
        move = ((p1 - base) * 1e18) / base;

        uint256 houseBefore = vault.totalHouseBalance();
        vm.prank(lo);
        uint256 closeId = engine.setTriggerOrder(market, OrderType.Close, 0, 0);
        uint256 holdUntil = uint256(lp.openedAt) + lp.minHold;
        if (vm.getBlockTimestamp() + 1 < holdUntil) vm.warp(holdUntil - 1);
        _setRaw(market, p1);
        vm.prank(keeper);
        engine.liquidateBatch(_keys(engine.positionKey(sh, market)), _noBytes());
        _exec(closeId);
        milli = ((int256(vault.totalHouseBalance()) - int256(houseBefore)) * 1000) / int256(M);
        _assertEngineSolvent();
    }

    /// @dev The model's edge for a move `move` (1e18 = 100%) at `lev` and share `shareBps`, in thousandths of a margin.
    function _model(uint256 lev, uint256 move, uint256 shareBps) internal pure returns (int256) {
        uint256 win = lev * move; // margins, 1e18
        if (win > 10e18) win = 10e18;
        uint256 kept = 1e18 - (shareBps * 1e14 * 855) / 1000; // 1 - 0.855 s
        return (int256(98e16) - int256((kept * win) / 1e18)) / 1e15;
    }

    function _bands(bytes32 market) internal view returns (LeverageBand[] memory) {
        return engine.getLeverageBands(market);
    }

    function _s(int256 x) internal pure returns (string memory) {
        return x < 0 ? string.concat("-", vm.toString(uint256(-x))) : string.concat("+", vm.toString(uint256(x)));
    }

    // ───────────────────────────── Tests ─────────────────────────────

    /// The engine pays the farm exactly what the model says, in every band and at every overshoot: so the model's
    /// per-band numbers (SECURITY.md) are the chain's.
    function test_farm_edgeMatchesTheModelInEveryBand() public {
        uint256[5] memory extras = [uint256(0), 1, 2, 5, 10];
        for (uint256 a; a < 2; ++a) {
            bytes32 market = a == 0 ? TURBO : TURBO_ETH;
            uint256 p0 = a == 0 ? 100_000 : 4_000;
            LeverageBand[] memory bands = _bands(market);
            emit log_string(a == 0 ? "BTC Turbo, house edge per pair (milli-margins) at +0/1/2/5/10 bp" : "ETH Turbo");
            for (uint256 b; b < bands.length; ++b) {
                string memory row = string.concat("  ", vm.toString(uint256(bands[b].maxLeverage)), "x:");
                for (uint256 e; e < extras.length; ++e) {
                    uint256 snap = vm.snapshotState();
                    (int256 milli, uint256 move) = _farmOnce(market, bands[b].maxLeverage, p0, extras[e]);
                    vm.revertToState(snap);
                    assertApproxEqAbs(milli, _model(bands[b].maxLeverage, move, bands[b].profitShareBps), 1);
                    row = string.concat(row, " ", _s(milli));
                }
                emit log_string(row);
            }
        }
    }

    /// Up to 1 bp past the liquidation (what a 0.5 s keeper leaves on a volatile day, on average) every band keeps
    /// the house ahead; 2 bp past it the 3000x and 5000x bands are behind. They are why the markets open at 2000x.
    function test_farm_houseAheadToOneBp_topBandsBehindAtTwo() public {
        for (uint256 a; a < 2; ++a) {
            bytes32 market = a == 0 ? TURBO : TURBO_ETH;
            uint256 p0 = a == 0 ? 100_000 : 4_000;
            LeverageBand[] memory bands = _bands(market);
            for (uint256 b; b < bands.length; ++b) {
                uint256 lev = bands[b].maxLeverage;
                uint256 snap = vm.snapshotState();
                (int256 at0,) = _farmOnce(market, lev, p0, 0);
                (int256 at1,) = _farmOnce(market, lev, p0, 1);
                (int256 at2,) = _farmOnce(market, lev, p0, 2);
                vm.revertToState(snap);
                assertGt(at0, 200, "ahead by a fifth of a margin at the liquidation price");
                assertGt(at1, 0, "ahead 1 bp past it");
                if (lev > OPEN_LEVERAGE) assertLt(at2, 0, "a top band is behind 2 bp past it");
            }
        }
    }

    /// The launch: at the deployed maximum (2000x) the farm cannot open a 3000x or 5000x leg, until the owner opens
    /// the bands (Deploy.s.sol's documented call).
    function test_farm_launchRefusesTheTopBands() public {
        vm.startPrank(owner);
        engine.setMarket(TURBO, true, OPEN_LEVERAGE, TURBO_OI, TURBO_OI);
        engine.setMarket(TURBO_ETH, true, OPEN_LEVERAGE, TURBO_OI, TURBO_OI);
        vm.stopPrank();
        for (uint256 a; a < 2; ++a) {
            bytes32 market = a == 0 ? TURBO : TURBO_ETH;
            vm.startPrank(alice);
            vm.expectRevert(PerpEngineBase.LeverageOutOfRange.selector);
            engine.createLimitOrder(_limit(market, true, M, M * 3000, 1_000_000e18));
            vm.expectRevert(PerpEngineBase.LeverageOutOfRange.selector);
            engine.createLimitOrder(_limit(market, false, M, M * 5000, 1));
            vm.stopPrank();
        }
        (int256 at1,) = _farmOnce(TURBO, OPEN_LEVERAGE, 100_000, 1);
        assertGt(at1, 0);
    }

    /// The 1000x band holds a position 5 s (review HIGH-2a): the losing leg is liquidated inside the hold, the
    /// winner's close waits until `openedAt + 5`.
    function test_farm_1000xBandHoldsFiveSeconds() public {
        assertEq(_bands(TURBO)[0].minHold, 5);
        assertEq(_bands(TURBO_ETH)[0].minHold, 5);
        (address lo, address sh) = _openPair(TURBO, 1000, 100_000);
        Position memory lp = engine.getPosition(lo, TURBO);
        assertEq(lp.minHold, 5);
        vm.prank(lo);
        uint256 closeId = engine.setTriggerOrder(TURBO, OrderType.Close, 0, 0);
        vm.warp(uint256(lp.openedAt) + 3);
        _setRaw(TURBO, 100_100e8); // 10 bp: past the short's 9 bp
        vm.prank(keeper);
        engine.liquidateBatch(_keys(engine.positionKey(sh, TURBO)), _noBytes());
        assertEq(engine.getPosition(sh, TURBO).trader, address(0), "liquidation never waits");
        vm.prank(keeper);
        vm.expectRevert(PerpEngineBase.HoldNotOver.selector);
        engine.executeOrder(closeId, _noBytes());
        vm.warp(uint256(lp.openedAt) + 4);
        _setRaw(TURBO, 100_100e8); // openedAt + 5
        _exec(closeId);
        assertEq(engine.getPosition(lo, TURBO).trader, address(0));
    }
}
