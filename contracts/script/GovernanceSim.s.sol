// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {AccessManager} from "@openzeppelin/contracts/access/manager/AccessManager.sol";
import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";
import {MockPyth} from "@pythnetwork/pyth-sdk-solidity/MockPyth.sol";

import {HouseVault} from "../src/HouseVault.sol";
import {IEngine} from "../src/interfaces/IEngine.sol";
import {OpenParams} from "../src/Types.sol";

interface ISimSafe {
    function nonce() external view returns (uint256);
    function getTransactionHash(
        address to,
        uint256 value,
        bytes calldata data,
        uint8 operation,
        uint256 safeTxGas,
        uint256 baseGas,
        uint256 gasPrice,
        address gasToken,
        address refundReceiver,
        uint256 _nonce
    ) external view returns (bytes32);
    function execTransaction(
        address to,
        uint256 value,
        bytes calldata data,
        uint8 operation,
        uint256 safeTxGas,
        uint256 baseGas,
        uint256 gasPrice,
        address gasToken,
        address payable refundReceiver,
        bytes memory signatures
    ) external payable returns (bool success);
}

interface IMintable {
    function mint(address to, uint256 amount) external;
}

/// @notice LOCAL ANVIL ONLY: the steps of scripts/governance-sim.sh, run one at a time with `--sig <step>()` against
///         the deployment in deployments/5042.json (a local chain with Arc's chain id, mocks at the USDC and Pyth
///         addresses). The keys are anvil's public development keys, passed in by the shell script.
contract GovernanceSim is Script {
    bytes32 internal constant BTC = 0xe62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43;
    bytes32 internal constant FEE_SALT = keccak256("governance-sim/fee");

    IEngine internal engine;
    HouseVault internal vault;
    TimelockController internal timelock;
    AccessManager internal manager;
    address internal safe;
    address internal usdc;
    address internal pyth;

    function _load() internal {
        require(block.chainid == 5042 && block.number < 10_000, "GovernanceSim: local anvil only");
        string memory json = vm.readFile("./deployments/5042.json");
        engine = IEngine(vm.parseJsonAddress(json, ".perpEngine"));
        vault = HouseVault(vm.parseJsonAddress(json, ".houseVault"));
        timelock = TimelockController(payable(vm.parseJsonAddress(json, ".timelock")));
        manager = AccessManager(vm.parseJsonAddress(json, ".accessManager"));
        safe = vm.parseJsonAddress(json, ".safe");
        usdc = vm.parseJsonAddress(json, ".usdc");
        pyth = vm.parseJsonAddress(json, ".pyth");
    }

    /// @dev A Safe transaction signed by two owners (SIM_OWNER_KEY_1, _2), sent by the first.
    function _safeExec(address to, bytes memory data) internal {
        uint256 k1 = vm.envUint("SIM_OWNER_KEY_1");
        uint256 k2 = vm.envUint("SIM_OWNER_KEY_2");
        ISimSafe s = ISimSafe(safe);
        bytes32 h = s.getTransactionHash(to, 0, data, 0, 0, 0, 0, address(0), address(0), s.nonce());
        (uint8 v1, bytes32 r1, bytes32 s1) = vm.sign(k1, h);
        (uint8 v2, bytes32 r2, bytes32 s2) = vm.sign(k2, h);
        bytes memory sig1 = abi.encodePacked(r1, s1, v1);
        bytes memory sig2 = abi.encodePacked(r2, s2, v2);
        bytes memory sigs = vm.addr(k1) < vm.addr(k2) ? bytes.concat(sig1, sig2) : bytes.concat(sig2, sig1);
        vm.startBroadcast(k1);
        require(s.execTransaction(to, 0, data, 0, 0, 0, 0, address(0), payable(address(0)), sigs), "Safe tx failed");
        vm.stopBroadcast();
    }

    function _price(int64 price) internal view returns (bytes[] memory u) {
        uint64 t = uint64(vm.getBlockTimestamp());
        u = new bytes[](1);
        u[0] = MockPyth(pyth).createPriceFeedUpdateData(BTC, price, uint64(price) / 10_000, -8, price, 0, t, t - 1);
    }

    function _feeCall() internal view returns (bytes memory) {
        return abi.encodeCall(
            AccessManager.execute,
            (
                address(engine),
                abi.encodeCall(
                    IEngine.setFeeParams,
                    (10, engine.maxSkewFeeBps(), engine.maxFundingRatePerSecond(), engine.executionFee())
                )
            )
        );
    }

    /// @notice The house deposits; a trader gets USDC and approves the engine.
    function fund() external {
        _load();
        uint256 lpKey = vm.envUint("SIM_LP_KEY");
        uint256 traderKey = vm.envUint("SIM_TRADER_KEY");
        vm.startBroadcast(lpKey);
        IMintable(usdc).mint(vm.addr(lpKey), 1_000_000e6);
        IERC20(usdc).approve(address(vault), type(uint256).max);
        vault.deposit(1_000_000e6, vm.addr(lpKey));
        vm.stopBroadcast();
        vm.startBroadcast(traderKey);
        IMintable(usdc).mint(vm.addr(traderKey), 1_000e6);
        IERC20(usdc).approve(address(engine), type(uint256).max);
        vm.stopBroadcast();
        console2.log("SIM fund: house deposit (USDC, 6 dp):", vault.totalAssets());
    }

    /// @notice The trader opens a 10x BTC long (one transaction, so the price it carries is fresh).
    function open() external {
        _load();
        uint256 traderKey = vm.envUint("SIM_TRADER_KEY");
        bytes[] memory update = _price(100_000e8);
        vm.startBroadcast(traderKey);
        engine.openPosition(OpenParams(BTC, true, 100e6, 1_000e6, 0, 0, 0), update);
        vm.stopBroadcast();
        console2.log("SIM open: trader position size (USDC, 6 dp):", engine.getPosition(vm.addr(traderKey), BTC).size);
    }

    /// @notice The Safe schedules an owner call (base fee to 10 bp) on the timelock, at the 48 h minimum.
    function schedule() external {
        _load();
        bytes memory call =
            abi.encodeCall(TimelockController.schedule, (address(manager), 0, _feeCall(), 0, FEE_SALT, 172_800));
        _safeExec(address(timelock), call);
        bytes32 id = timelock.hashOperation(address(manager), 0, _feeCall(), 0, FEE_SALT);
        console2.log("SIM schedule: ready at (unix):", timelock.getTimestamp(id));
        console2.log("SIM schedule: base fee now (bp):", engine.baseFeeBps());
    }

    /// @notice Anyone executes the scheduled owner call (refused until the 48 h have passed).
    function execute() external {
        _load();
        vm.startBroadcast(vm.envUint("SIM_TRADER_KEY"));
        timelock.execute(address(manager), 0, _feeCall(), 0, FEE_SALT);
        vm.stopBroadcast();
        console2.log("SIM execute: base fee now (bp):", engine.baseFeeBps());
    }

    /// @notice The Safe (PAUSER) trips the breaker, with no delay.
    function trip() external {
        _load();
        _safeExec(
            address(manager),
            abi.encodeCall(AccessManager.execute, (address(engine), abi.encodeCall(IEngine.pause, ())))
        );
        console2.log("SIM trip: engine paused:", Pausable(address(engine)).paused());
    }

    /// @notice The Safe tries to lift the breaker itself (refused: an owner call, 48 h).
    function safeUnpause() external {
        _load();
        _safeExec(
            address(manager),
            abi.encodeCall(AccessManager.execute, (address(engine), abi.encodeCall(IEngine.unpause, ())))
        );
    }

    /// @notice A new position while the breaker is tripped (refused).
    function openWhilePaused() external {
        _load();
        bytes[] memory update = _price(100_000e8);
        vm.startBroadcast(vm.envUint("SIM_TRADER_KEY"));
        engine.openPosition(OpenParams(BTC, true, 100e6, 1_000e6, 0, 0, 0), update);
        vm.stopBroadcast();
    }

    /// @notice Exits while the breaker is tripped: the trader closes, the house redeems.
    function exits() external {
        _load();
        uint256 traderKey = vm.envUint("SIM_TRADER_KEY");
        uint256 lpKey = vm.envUint("SIM_LP_KEY");
        address trader = vm.addr(traderKey);
        address lp = vm.addr(lpKey);
        bytes[] memory update = _price(101_000e8);
        uint256 before = IERC20(usdc).balanceOf(trader);
        vm.startBroadcast(traderKey);
        engine.closePosition(BTC, 0, 0, update);
        vm.stopBroadcast();
        console2.log("SIM exits: paused:", Pausable(address(engine)).paused());
        console2.log("SIM exits: trader received (USDC, 6 dp):", IERC20(usdc).balanceOf(trader) - before);
        uint256 shares = vault.maxRedeem(lp);
        vm.startBroadcast(lpKey);
        uint256 assets = vault.redeem(shares, lp, lp);
        vm.stopBroadcast();
        console2.log("SIM exits: house redeemed (USDC, 6 dp):", assets);
    }
}
