// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {TextFormat} from "../src/libraries/TextFormat.sol";
import {SetupSpec} from "./SetupSpec.sol";

/// @notice The amounts and times {AgentAccountFactory.setupMessage} spells out: {TextFormat}. The expected strings
///         were worked out apart from the library (Python's `datetime`, GNU `date`); the fuzz tests hold the library
///         to {SetupSpec}, which counts days instead of using {TextFormat.civilFromDays}'s arithmetic.
contract TextFormatTest is Test {
    // ───────────────────────────── Times ─────────────────────────────

    function test_utcMinute_theEpoch_andSecondsAreDropped() public pure {
        assertEq(TextFormat.utcMinute(0), "1970-01-01 00:00");
        assertEq(TextFormat.utcMinute(59), "1970-01-01 00:00");
        assertEq(TextFormat.utcMinute(60), "1970-01-01 00:01");
        assertEq(TextFormat.utcMinute(1_760_604_800), "2025-10-16 08:53"); // 08:53:20
    }

    function test_utcMinute_2026_11_11() public pure {
        assertEq(TextFormat.utcMinute(1_794_355_200), "2026-11-11 00:00");
        assertEq(TextFormat.utcMinute(1_794_398_400), "2026-11-11 12:00");
    }

    function test_utcMinute_aMinuteBeforeMidnight() public pure {
        assertEq(TextFormat.utcMinute(1_794_441_540), "2026-11-11 23:59");
        assertEq(TextFormat.utcMinute(1_794_441_599), "2026-11-11 23:59");
        assertEq(TextFormat.utcMinute(1_794_441_600), "2026-11-12 00:00");
        // The last minute of a leap year, its 366th day.
        assertEq(TextFormat.utcMinute(1_735_689_599), "2024-12-31 23:59");
        assertEq(TextFormat.utcMinute(1_735_689_600), "2025-01-01 00:00");
    }

    function test_utcMinute_leapYears() public pure {
        // Every fourth year has a February 29...
        assertEq(TextFormat.utcMinute(68_169_600), "1972-02-29 00:00");
        assertEq(TextFormat.utcMinute(68_256_000), "1972-03-01 00:00");
        assertEq(TextFormat.utcMinute(1_709_210_096), "2024-02-29 12:34");
        assertEq(TextFormat.utcMinute(1_835_481_599), "2028-02-29 23:59");
        // ...other years go from February 28 to March 1...
        assertEq(TextFormat.utcMinute(1_677_628_799), "2023-02-28 23:59");
        assertEq(TextFormat.utcMinute(1_677_628_800), "2023-03-01 00:00");
        // ...and so do centuries, except every fourth one.
        assertEq(TextFormat.utcMinute(4_107_542_399), "2100-02-28 23:59");
        assertEq(TextFormat.utcMinute(4_107_542_400), "2100-03-01 00:00");
        assertEq(TextFormat.utcMinute(13_574_563_200), "2400-02-29 00:00");
    }

    function test_utcMinute_2000_02_29() public pure {
        assertEq(TextFormat.utcMinute(951_782_399), "2000-02-28 23:59");
        assertEq(TextFormat.utcMinute(951_782_400), "2000-02-29 00:00");
        assertEq(TextFormat.utcMinute(951_868_799), "2000-02-29 23:59");
        assertEq(TextFormat.utcMinute(951_868_800), "2000-03-01 00:00");
    }

    function test_utcMinute_year9999_thenTheYearInFull() public pure {
        assertEq(TextFormat.utcMinute(253_402_300_740), "9999-12-31 23:59");
        assertEq(TextFormat.utcMinute(253_402_300_799), "9999-12-31 23:59");
        assertEq(TextFormat.utcMinute(253_402_300_800), "10000-01-01 00:00");
    }

    function test_utcMinute_uint64Max_andBeyond_doNotRevert() public pure {
        assertEq(TextFormat.utcMinute(type(uint64).max), "584554051223-11-09 07:00");
        assertEq(
            TextFormat.utcMinute(type(uint256).max),
            "3669305236998687180674831492239425019668248843096144521164705134005822-02-19 10:12"
        );
    }

    function test_civilFromDays() public pure {
        _assertDate(0, 1970, 1, 1);
        _assertDate(10_957, 2000, 1, 1);
        _assertDate(11_016, 2000, 2, 29);
        _assertDate(11_017, 2000, 3, 1);
        _assertDate(20_768, 2026, 11, 11);
        _assertDate(2_932_896, 9999, 12, 31);
        _assertDate(2_932_897, 10_000, 1, 1);
    }

    /// @dev Any time at all, its size spread out by `shift` (the low bits hold most dates people use).
    function testFuzz_utcMinute_matchesCountingDays(uint256 timestamp, uint8 shift) public pure {
        timestamp >>= shift;
        assertEq(TextFormat.utcMinute(timestamp), SetupSpec.utcMinute(timestamp));
    }

    /// @dev Expiries up to year 9999, where the dates people use are.
    function testFuzz_utcMinute_matchesCountingDays_toYear9999(uint256 timestamp) public pure {
        timestamp = bound(timestamp, 0, 253_402_300_799);
        assertEq(TextFormat.utcMinute(timestamp), SetupSpec.utcMinute(timestamp));
    }

    // ───────────────────────────── Margins ─────────────────────────────

    function test_usdc() public pure {
        assertEq(TextFormat.usdc(1_000_000_000), "1000");
        assertEq(TextFormat.usdc(1_500_000), "1.5");
        assertEq(TextFormat.usdc(1), "0.000001");
        assertEq(TextFormat.usdc(0), "0");
        assertEq(TextFormat.usdc(10), "0.00001");
        assertEq(TextFormat.usdc(100_000), "0.1");
        assertEq(TextFormat.usdc(1_000_000), "1");
        assertEq(TextFormat.usdc(1_000_001), "1.000001");
        assertEq(TextFormat.usdc(1_010_000), "1.01");
        assertEq(TextFormat.usdc(123_456_789), "123.456789");
        assertEq(TextFormat.usdc(500e6), "500");
        assertEq(TextFormat.usdc(type(uint128).max), "340282366920938463463374607431768.211455");
        assertEq(
            TextFormat.usdc(type(uint256).max),
            "115792089237316195423570985008687907853269984665640564039457584007913129.639935"
        );
    }

    /// @dev Any amount, its size spread out by `shift` and rounded to a power of ten by `roundTo` (so whole USDC and
    ///      trailing zeros come up): the reference's text, which reads back as exactly `units`.
    function testFuzz_usdc_matchesTheReference(uint256 units, uint8 shift, uint8 roundTo) public pure {
        units >>= shift;
        uint256 unit = 10 ** (roundTo % 13);
        units = units / unit * unit;

        string memory text = TextFormat.usdc(units);
        assertEq(text, SetupSpec.usdc(units));

        // Whole USDC, then at most six decimals, the last not a zero; worth `units` exactly.
        bytes memory b = bytes(text);
        uint256 dot = b.length;
        for (uint256 i; i < b.length; ++i) {
            if (b[i] == ".") dot = i;
        }
        uint256 whole = vm.parseUint(string(_slice(b, 0, dot)));
        uint256 fraction;
        if (dot < b.length) {
            uint256 places = b.length - dot - 1;
            assertGe(places, 1);
            assertLe(places, 6);
            assertTrue(b[b.length - 1] != "0", "no trailing zero");
            fraction = vm.parseUint(string(_slice(b, dot + 1, b.length))) * 10 ** (6 - places);
        }
        assertEq(whole * 1e6 + fraction, units);
    }

    // ───────────────────────────── Helpers ─────────────────────────────

    function _assertDate(uint256 daysSinceEpoch, uint256 year, uint256 month, uint256 day) internal pure {
        (uint256 y, uint256 m, uint256 d) = TextFormat.civilFromDays(daysSinceEpoch);
        assertEq(y, year, "year");
        assertEq(m, month, "month");
        assertEq(d, day, "day");
    }

    function _slice(bytes memory b, uint256 from, uint256 to) internal pure returns (bytes memory out) {
        out = new bytes(to - from);
        for (uint256 i = from; i < to; ++i) {
            out[i - from] = b[i];
        }
    }
}
