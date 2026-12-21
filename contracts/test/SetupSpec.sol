// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Vm} from "forge-std/Vm.sol";

/// @notice The one-signature set-up message as specified, rebuilt for tests without the contract's code: forge
///         prints the numbers and the addresses, the fraction of a margin is cut out of a string, and a date is
///         found by counting years and then months, not with {TextFormat.civilFromDays}'s arithmetic.
library SetupSpec {
    Vm private constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    /// @dev The lines every set-up message starts with.
    string internal constant TEXT = "Dry Powder\nLet this trading key trade for you. It can never withdraw.\n\n";

    /// @dev What a set-up names a chain by.
    function network(uint256 chainId) internal pure returns (string memory) {
        if (chainId == 5042) return "Arc mainnet (chain 5042), Live: real USDC";
        if (chainId == 5042002) return "Arc Testnet (chain 5042002), Practice: test money";
        if (chainId == 31337) return "a local test chain (chain 31337), Practice: test money";
        return string.concat("chain ", vm.toString(chainId));
    }

    /// @dev What a set-up shows of where it applies: the network and the factory.
    function where(uint256 chainId, address factory) internal pure returns (string memory) {
        return string.concat(
            "Network: ", network(chainId), "\nFactory: ", vm.toLowercase(vm.toString(factory)), "\n"
        );
    }

    /// @dev The message for a set-up with this key, policy and daily budget on `factory` (chain `chainId`), whose signature lasts
    ///      until `deadline` and whose {AgentAccountFactory.setupHash} is `hash`.
    function message(
        uint256 chainId,
        address factory,
        address agent,
        uint64 expiry,
        uint16 maxLeverage,
        uint128 maxMargin,
        uint128 perDay,
        uint256 deadline,
        bytes32 hash
    ) internal pure returns (bytes memory) {
        return bytes(
            string.concat(
                TEXT,
                where(chainId, factory),
                string.concat("Key: ", vm.toLowercase(vm.toString(agent)), "\n"),
                string.concat(
                    "Up to ", vm.toString(uint256(maxLeverage)), "x and ", usdc(maxMargin), " USDC an order\n"
                ),
                string.concat("Daily budget: ", usdc(perDay), " USDC\n"),
                string.concat("Until ", utcMinute(expiry), " UTC\n"),
                string.concat("Signature valid until ", utcMinute(deadline), " UTC\n"),
                "\n",
                string.concat("Approval ", vm.toString(hash))
            )
        );
    }

    /// @dev Whole USDC: the six decimals as text, zeros put in front, then the zeros at the end cut off.
    function usdc(uint256 units) internal pure returns (string memory) {
        string memory whole = vm.toString(units / 1e6);
        bytes memory six = bytes(_padded(units % 1e6, 6));
        uint256 end = six.length;
        while (end > 0 && six[end - 1] == "0") --end;
        if (end == 0) return whole;
        bytes memory decimals = new bytes(end);
        for (uint256 i; i < end; ++i) {
            decimals[i] = six[i];
        }
        return string.concat(whole, ".", string(decimals));
    }

    /// @dev "YYYY-MM-DD HH:MM" by counting days: whole 400-year cycles of 146097 days from 2000-01-01, then one year
    ///      at a time, then one month at a time.
    function utcMinute(uint256 timestamp) internal pure returns (string memory) {
        uint256 left = timestamp / 1 days;
        uint256 year = 1970;
        if (left >= 10_957) {
            left -= 10_957; // days from 1970-01-01 to 2000-01-01
            year = 2000 + 400 * (left / 146_097);
            left %= 146_097;
        }
        while (left >= _daysIn(year)) {
            left -= _daysIn(year);
            ++year;
        }
        uint256 month = 1;
        while (left >= _daysIn(year, month)) {
            left -= _daysIn(year, month);
            ++month;
        }
        uint256 minute = timestamp % 1 days / 1 minutes;
        return string.concat(
            _padded(year, 4),
            string.concat("-", _padded(month, 2), "-", _padded(left + 1, 2)),
            string.concat(" ", _padded(minute / 60, 2), ":", _padded(minute % 60, 2))
        );
    }

    function _leap(uint256 year) private pure returns (bool) {
        return year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    }

    function _daysIn(uint256 year) private pure returns (uint256) {
        return _leap(year) ? 366 : 365;
    }

    function _daysIn(uint256 year, uint256 month) private pure returns (uint256) {
        if (month == 2) return _leap(year) ? 29 : 28;
        return month == 4 || month == 6 || month == 9 || month == 11 ? 30 : 31;
    }

    /// @dev Forge's base 10, with zeros in front up to `width` characters.
    function _padded(uint256 value, uint256 width) private pure returns (string memory text) {
        text = vm.toString(value);
        while (bytes(text).length < width) {
            text = string.concat("0", text);
        }
    }
}
