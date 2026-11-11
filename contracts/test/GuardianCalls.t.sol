// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Base} from "./Base.t.sol";
import {PerpEngineBase} from "../src/PerpEngineBase.sol";
import {FeeMode, LeverageBand, MarketConfig} from "../src/Types.sol";

/// @notice Regression for the review's HIGH-1 (PocGuardMismatch, ported with its assertions turned round): the
///         keeper's volatility guard (keeper/src/guard.mjs) used to send guardMaxLeverage(bytes32,uint16,uint64 until)
///         and clearGuard(bytes32), which the engine does not have, so the guard could never arm. It now sends the
///         engine's own calls, encoded here as guard.mjs encodes them: setLeverageGuard(bytes32,uint16,uint32), whose
///         last argument is the seconds from the chain time the guard planned at to its `until`, and
///         clearLeverageGuard(bytes32). keeper/test/guard.test.mjs holds the keeper to the same signatures through the
///         generated engine ABI, so the two cannot drift apart again.
contract GuardianCallsTest is Base {
    bytes32 internal constant TURBO = keccak256("BTC-USD-TURBO");
    /// @dev guard.mjs GUARD_ABI, by name and argument types.
    string internal constant KEEPER_ARM = "setLeverageGuard(bytes32,uint16,uint32)";
    string internal constant KEEPER_CLEAR = "clearLeverageGuard(bytes32)";
    uint256 internal constant HOLD_S = 3_000; // the guard's default hold (GUARD_HOLD_S)
    uint256 internal constant REARM_S = 600; // re-armed this long before the cap lapses (GUARD_REARM_S)

    address internal guardianKey = makeAddr("keeperGuardian");

    function setUp() public override {
        super.setUp();
        vm.startPrank(owner);
        engine.addMarket(
            TURBO, MarketConfig("BTC-USD-TURBO", BTC, bytes32(0), false, 5000, 0, 1_000_000_000e6, 1_000_000_000e6)
        );
        engine.setMarketFeeMode(TURBO, FeeMode.Upside);
        LeverageBand[] memory bands = new LeverageBand[](1);
        bands[0] = LeverageBand(5000, 9000, 2000, 0);
        engine.setLeverageBands(TURBO, bands);
        engine.setGuardian(guardianKey); // the keeper's address, as the deploy script sets it
        vm.stopPrank();
    }

    function _keeperArm(uint256 until, uint256 chainNow) internal returns (bool ok) {
        vm.prank(guardianKey);
        (ok,) = address(engine).call(abi.encodeWithSignature(KEEPER_ARM, TURBO, uint16(1000), uint32(until - chainNow)));
    }

    function _keeperClear() internal returns (bool ok) {
        vm.prank(guardianKey);
        (ok,) = address(engine).call(abi.encodeWithSignature(KEEPER_CLEAR, TURBO));
    }

    /// The keeper's arm (1000x until chainNow + 3000, sent as 3000 s) caps new risk; its clear lifts the cap.
    function test_keeperGuard_armsAndClearsOnTheEngine() public {
        uint256 until = vm.getBlockTimestamp() + HOLD_S;
        assertTrue(_keeperArm(until, vm.getBlockTimestamp()), "the keeper's arm runs");
        assertEq(engine.getMarket(TURBO).guardLeverage, 1000, "capped");
        assertEq(engine.getMarket(TURBO).guardUntil, until, "until the keeper's until");
        vm.prank(alice);
        vm.expectRevert(PerpEngineBase.LeverageOutOfRange.selector);
        engine.createLimitOrder(_limit(TURBO, true, 10e6, 10_010e6, 1_000_000e18)); // 1001x
        vm.prank(alice);
        engine.createLimitOrder(_limit(TURBO, true, 10e6, 10_000e6, 1_000_000e18)); // 1000x

        assertTrue(_keeperClear(), "the keeper's clear runs");
        assertEq(engine.getMarket(TURBO).guardLeverage, 0, "no cap");
        assertEq(engine.getMarket(TURBO).guardUntil, 0, "no window");
        vm.prank(bob);
        engine.createLimitOrder(_limit(TURBO, true, 10e6, 50_000e6, 1_000_000e18)); // 5000x again
    }

    /// While the guard stays tripped it re-arms REARM_S before the cap lapses, so the cap never has a gap; left
    /// alone (a keeper gone quiet) the cap lapses by itself within the hour.
    function test_keeperGuard_rearmsBeforeTheCapLapses_lapsesAlone() public {
        uint256 t0 = vm.getBlockTimestamp();
        assertTrue(_keeperArm(t0 + HOLD_S, t0));
        vm.warp(t0 + HOLD_S - REARM_S);
        assertTrue(_keeperArm(vm.getBlockTimestamp() + HOLD_S, vm.getBlockTimestamp()));
        assertEq(engine.getMarket(TURBO).guardUntil, t0 + 2 * HOLD_S - REARM_S, "extended before it lapsed");
        vm.warp(t0 + 2 * HOLD_S - REARM_S);
        vm.prank(alice);
        engine.createLimitOrder(_limit(TURBO, true, 10e6, 50_000e6, 1_000_000e18)); // lapsed: 5000x again
    }

    /// The calls the keeper used to send are not the engine's (the review's PoC, unchanged): they revert.
    function test_theOldGuardCallsAreNotTheEngines() public {
        vm.startPrank(guardianKey);
        (bool ok,) = address(engine)
            .call(
                abi.encodeWithSignature(
                    "guardMaxLeverage(bytes32,uint16,uint64)",
                    TURBO,
                    uint16(1000),
                    uint64(vm.getBlockTimestamp() + HOLD_S)
                )
            );
        assertFalse(ok);
        (ok,) = address(engine).call(abi.encodeWithSignature("clearGuard(bytes32)", TURBO));
        assertFalse(ok);
        vm.stopPrank();
        assertEq(engine.getMarket(TURBO).guardLeverage, 0);
    }

    /// An absolute time where the engine wants a duration is refused, as is anything past an hour (guard.mjs sends
    /// the seconds to `until`, at most MAX_GUARD_SECONDS); one hour is the most.
    function test_aDurationIsNotATime() public {
        vm.startPrank(guardianKey);
        vm.expectRevert(PerpEngineBase.InvalidParam.selector);
        engine.setLeverageGuard(TURBO, 1000, uint32(vm.getBlockTimestamp() + HOLD_S));
        vm.expectRevert(PerpEngineBase.InvalidParam.selector);
        engine.setLeverageGuard(TURBO, 1000, 3_601);
        engine.setLeverageGuard(TURBO, 1000, 3_600);
        vm.stopPrank();
        assertEq(engine.getMarket(TURBO).guardUntil, vm.getBlockTimestamp() + 3_600);
    }
}
