// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IPyth} from "@pythnetwork/pyth-sdk-solidity/IPyth.sol";
import {PythOracle} from "../PythOracle.sol";
import {Market} from "../Types.sol";

/// @notice The engine's views the HouseVault reads to tell whether its mark is current (all already on the engine).
interface IVaultEngine {
    function owner() external view returns (address);

    function getMarketIds() external view returns (bytes32[] memory);

    function getMarket(bytes32 marketId) external view returns (Market memory);

    function oracle() external view returns (PythOracle);

    function pyth() external view returns (IPyth);

    function maxConfBps() external view returns (uint256);

    function maxPriceAge() external view returns (uint256);
}
