// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Strings} from "@openzeppelin/contracts/utils/Strings.sol";

/// @notice Amounts and times as a person reads them, for text a wallet shows before the owner signs
///         ({AgentAccountFactory.setupMessage}). The SDK and the app write the same text (`agentSetupMessage` in
///         sdk/src/agent-setup.ts and frontend/src/lib/agent-setup.ts): change all three together.
library TextFormat {
    /// @dev `units` of 6-decimal USDC in whole USDC, base 10, no grouping: a fraction only when it is not zero, and
    ///      without trailing zeros. 1000000000 is "1000", 1500000 is "1.5", 1 is "0.000001", 0 is "0".
    function usdc(uint256 units) internal pure returns (string memory) {
        string memory whole = Strings.toString(units / 1e6);
        uint256 fraction = units % 1e6;
        if (fraction == 0) return whole;
        uint256 places = 6;
        while (fraction % 10 == 0) {
            fraction /= 10;
            --places;
        }
        // 10^places + fraction is "1" then the decimals with their leading zeros; the dot takes the 1's place.
        bytes memory decimals = bytes(Strings.toString(10 ** places + fraction));
        decimals[0] = ".";
        return string.concat(whole, string(decimals));
    }

    /// @dev Unix time `timestamp` as the UTC minute it falls in, "YYYY-MM-DD HH:MM" (the seconds are dropped).
    ///      Month, day, hour and minute have two digits. The year, 1970 or later, has four digits up to 9999 and is
    ///      printed in full after: the largest uint64 is "584554051223-11-09 07:00". Never reverts.
    function utcMinute(uint256 timestamp) internal pure returns (string memory) {
        (uint256 year, uint256 month, uint256 day) = civilFromDays(timestamp / 1 days);
        uint256 minuteOfDay = (timestamp % 1 days) / 1 minutes;
        return string(
            abi.encodePacked(
                Strings.toString(year),
                "-",
                _twoDigits(month),
                "-",
                _twoDigits(day),
                " ",
                _twoDigits(minuteOfDay / 60),
                ":",
                _twoDigits(minuteOfDay % 60)
            )
        );
    }

    /// @dev The date (proleptic Gregorian) `daysSinceEpoch` days after 1970-01-01: Howard Hinnant's
    ///      `civil_from_days` (https://howardhinnant.github.io/date_algorithms.html#civil_from_days) for days on or
    ///      after the epoch, so in unsigned arithmetic. `month` is 1 to 12 and `day` 1 to 31. It reverts only when
    ///      `daysSinceEpoch` is within 719468 of 2^256, which no timestamp divided by a day reaches.
    function civilFromDays(uint256 daysSinceEpoch) internal pure returns (uint256 year, uint256 month, uint256 day) {
        // Days since 0000-03-01, in eras of 400 years (146097 days). Years start on March 1 so that the leap day
        // is the last day of a year.
        uint256 z = daysSinceEpoch + 719_468;
        unchecked {
            uint256 era = z / 146_097;
            uint256 doe = z - era * 146_097; // day of the era, [0, 146096]
            uint256 yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365; // year of the era, [0, 399]
            uint256 doy = doe - (365 * yoe + yoe / 4 - yoe / 100); // day of the year from March 1, [0, 365]
            uint256 mp = (5 * doy + 2) / 153; // month from March, [0, 11]
            day = doy - (153 * mp + 2) / 5 + 1;
            month = mp < 10 ? mp + 3 : mp - 9;
            year = era * 400 + yoe;
            if (month <= 2) ++year;
        }
    }

    /// @dev `value` (below 100) as two ASCII digits: the tens in the first byte, the ones in the second.
    function _twoDigits(uint256 value) private pure returns (bytes2) {
        return bytes2(uint16(0x3030 + ((value / 10) << 8) + (value % 10)));
    }
}
