// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script} from "forge-std/Script.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {AccessManager} from "@openzeppelin/contracts/access/manager/AccessManager.sol";
import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";

import {IEngine} from "../src/interfaces/IEngine.sol";

/// @dev The Safe v1.4.1 calls the checks use.
interface ISafe {
    function getOwners() external view returns (address[] memory);
    function isOwner(address owner) external view returns (bool);
    function getThreshold() external view returns (uint256);
    function getModulesPaginated(address start, uint256 pageSize)
        external
        view
        returns (address[] memory array, address next);
}

interface ISafeProxyFactory {
    function createProxyWithNonce(address singleton, bytes memory initializer, uint256 saltNonce)
        external
        returns (address proxy);
    function proxyCreationCode() external pure returns (bytes memory);
}

/// @notice The launch governance (decision records 0200 and 0201, docs/mainnet/governance.md): a Safe v1.4.1
///         multisig, an OpenZeppelin TimelockController with a 48 h delay, and an AccessManager in front of the
///         engine. After the hand-over:
///  - the timelock owns every contract with an owner (the engine through the AccessManager, whose only admin it is);
///  - the Safe is the timelock's only proposer and canceller; anyone may execute a ready operation;
///  - the Safe holds PAUSER in the AccessManager, which reaches one function: the engine's breaker (`pause`), which
///    stops new risk and never a close, a liquidation, a margin top-up or a withdrawal. Lifting it waits 48 h;
///  - the deployer holds nothing.
/// The hand-over is one timelock batch scheduled at zero delay; the deployer renounces PROPOSER and CANCELLER right
/// after scheduling it, so whoever executes the batch (the deployer, or anyone first) leaves the same end state.
///
/// The Safe is accepted only at the address a clean setup gives (sorted owners, threshold, the canonical fallback
/// handler, no modules, no guard, `SAFE_SALT_NONCE`, the pinned factory and singleton), and only while it is still in
/// that state: owners as a set, threshold, no module, no guard, same handler and singleton, the proxy's code hash.
abstract contract GovernanceHandover is Script {
    // ───────────────────── Safe v1.4.1, canonical deployment (same address on Arc Testnet and Arc) ─────────────────────
    address internal constant SAFE_FACTORY = 0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67;
    address internal constant SAFE_L2_SINGLETON = 0x29fcB43b46531BcA003ddC8FCB67FFE91900C762;
    address internal constant SAFE_SINGLETON = 0x41675C099F32341bf84BFc5382aF534df5C7461a;
    address internal constant SAFE_FALLBACK_HANDLER = 0xfd0732Dc9E303f09fCEf3a7388Ad10A83459Ec99;
    bytes32 internal constant SAFE_FACTORY_CODEHASH =
        0x50c3cdc4074750a7a974204a716c999edd37482f907608d960b2b025ee0b3317;
    bytes32 internal constant SAFE_L2_SINGLETON_CODEHASH =
        0xb1f926978a0f44a2c0ec8fe822418ae969bd8c3f18d61e5103100339894f81ff;
    bytes32 internal constant SAFE_SINGLETON_CODEHASH =
        0x1fe2df852ba3299d6534ef416eefa406e56ced995bca886ab7a553e6d0c5e1c4;
    bytes32 internal constant SAFE_FALLBACK_HANDLER_CODEHASH =
        0x7c6007a5d711cea8dfd5d91f5940ec29c7f200fe511eb1fc1397b367af3c42f9;
    /// @dev The runtime code of every proxy the factory makes (the singleton lives in storage slot 0, not in code).
    bytes32 internal constant SAFE_PROXY_CODEHASH = 0xd7d408ebcd99b2b70be43e20253d6d92a8ea8fab29bd3be7f55b10032331fb4c;
    /// @dev Safe storage: `keccak256("fallback_manager.handler.address")` and `keccak256("guard_manager.guard.address")`.
    bytes32 internal constant SAFE_HANDLER_SLOT = 0x6c9a6c4a39284e37ed1cf53d337577d14212a4870fb976a4366c693b939918d5;
    bytes32 internal constant SAFE_GUARD_SLOT = 0x4a204f620c8c5ccdca3fd54d003badd85ba500436a431f0cbda4f558c93c34c8;
    address internal constant SAFE_SENTINEL = address(0x1);
    /// @dev The fixed salt: one Safe per (owners, threshold, singleton), the same on every chain.
    uint256 internal constant SAFE_SALT_NONCE = uint256(keccak256("dry-powder/governance/safe/v1"));

    // ───────────────────────────── Timelock and AccessManager ─────────────────────────────
    uint256 internal constant TIMELOCK_DELAY = 172_800; // 48 h
    uint64 internal constant PAUSER_ROLE = 1;
    bytes32 internal constant HANDOVER_SALT = keccak256("dry-powder/governance/handover/v1");

    /// @dev Who the multisig is: owners (any order, a set), threshold, singleton (SafeL2 or Safe, both v1.4.1).
    struct SafeSpec {
        address[] owners;
        uint256 threshold;
        address singleton;
    }

    /// @dev Everything with an owner that the hand-over moves. `publisherOracle` is zero outside publisher mode.
    struct Governed {
        address engine; // PerpEngine: owned by the AccessManager
        address engineExt; // PerpEngineExt's own (unused) owner slot: owned by the timelock
        address prizes; // PrizeDistributor: owned by the timelock
        address publisherOracle; // test chains only
    }

    struct Governance {
        address safe;
        TimelockController timelock;
        AccessManager manager;
        bytes32 handoverId;
    }

    // ───────────────────────────── Role map (record 0201) ─────────────────────────────

    /// @notice The breaker: the only engine functions the PAUSER (the Safe) may call without the timelock. `pause`
    ///         blocks opens, increases, margin removal and new or filled open orders; closes, triggers, top-ups,
    ///         liquidations, claims and vault withdrawals keep working. `unpause` is an owner call (48 h).
    function breakerSelectors() public pure returns (bytes4[] memory s) {
        s = new bytes4[](1);
        s[0] = IEngine.pause.selector;
    }

    /// @notice Every engine function only the owner may call. Through the AccessManager they need ADMIN, which only
    ///         the timelock holds, so each waits 48 h. (`setLeverageGuard` and `clearLeverageGuard` also accept the
    ///         guardian; `pause` also the PAUSER.)
    function engineOwnerSelectors() public pure returns (bytes4[] memory s) {
        s = new bytes4[](18);
        s[0] = IEngine.addMarket.selector;
        s[1] = IEngine.setMarket.selector;
        s[2] = IEngine.setMarketFeeMode.selector;
        s[3] = IEngine.setFeeParams.selector;
        s[4] = IEngine.setRiskParams.selector;
        s[5] = IEngine.setMaxProfitMultiple.selector;
        s[6] = IEngine.setProfitShare.selector;
        s[7] = IEngine.setReferralParams.selector;
        s[8] = IEngine.setLeverageBands.selector;
        s[9] = IEngine.setMaxPositionSize.selector;
        s[10] = IEngine.setGuardian.selector;
        s[11] = IEngine.setLeverageGuard.selector;
        s[12] = IEngine.clearLeverageGuard.selector;
        s[13] = IEngine.pause.selector;
        s[14] = IEngine.unpause.selector;
        s[15] = Ownable2Step.transferOwnership.selector;
        s[16] = Ownable2Step.acceptOwnership.selector;
        s[17] = bytes4(keccak256("renounceOwnership()"));
    }

    // VAULT-SETTINGS (pending the vault branch): HouseVault.setMarkRules and HouseVault.setReleasePeriod arrive there.
    // When they do, the vault gets the AccessManager as its authority (or the timelock as its owner), both selectors
    // stay on ADMIN (timelocked, 48 h; never PAUSER), the hand-over batch accepts the vault's ownership if it has one,
    // and LaunchGovernance.t.sol's `test_managerCheck_vaultSettings` lists them. See record 0201, "Pending".

    // ───────────────────────────── Safe ─────────────────────────────

    /// @notice The owners sorted ascending, after checking them: none zero or the sentinel, no duplicates.
    function sortedOwners(address[] memory owners) public pure returns (address[] memory s) {
        s = new address[](owners.length);
        for (uint256 i; i < owners.length; ++i) {
            address o = owners[i];
            require(o != address(0) && o != SAFE_SENTINEL, "Deploy: SAFE_OWNERS holds an invalid address");
            uint256 j = i;
            while (j > 0 && s[j - 1] > o) {
                s[j] = s[j - 1];
                --j;
            }
            s[j] = o;
        }
        for (uint256 i = 1; i < s.length; ++i) {
            require(s[i] != s[i - 1], "Deploy: SAFE_OWNERS holds a duplicate");
        }
    }

    /// @notice The clean setup: sorted owners, threshold, no module call, the canonical fallback handler, no payment.
    function safeInitializer(address[] memory owners, uint256 threshold) public pure returns (bytes memory) {
        return abi.encodeWithSignature(
            "setup(address[],uint256,address,bytes,address,address,uint256,address)",
            sortedOwners(owners),
            threshold,
            address(0),
            bytes(""),
            SAFE_FALLBACK_HANDLER,
            address(0),
            uint256(0),
            address(0)
        );
    }

    /// @notice Where the factory puts the clean Safe of `spec`. Checks the factory's code first.
    function predictSafe(SafeSpec memory spec) public view returns (address) {
        require(SAFE_FACTORY.codehash == SAFE_FACTORY_CODEHASH, "Deploy: no Safe v1.4.1 factory on this chain");
        bytes32 salt =
            keccak256(abi.encodePacked(keccak256(safeInitializer(spec.owners, spec.threshold)), SAFE_SALT_NONCE));
        bytes memory code =
            abi.encodePacked(ISafeProxyFactory(SAFE_FACTORY).proxyCreationCode(), uint256(uint160(spec.singleton)));
        return vm.computeCreate2Address(salt, keccak256(code), SAFE_FACTORY);
    }

    /// @notice Checks the multisig before anything is broadcast and returns its address and whether it exists.
    ///         `given` (SAFE_ADDRESS, zero if unset) must be the deterministic address. A Safe already there must
    ///         still be exactly the clean one: proxy code, singleton, owners as a set, threshold, no module, no
    ///         guard, the canonical fallback handler.
    function checkSafe(SafeSpec memory spec, address given) public view returns (address safe, bool exists) {
        require(spec.owners.length >= 3, "Deploy: SAFE_OWNERS needs at least 3 owners");
        require(spec.threshold >= 2 && spec.threshold <= spec.owners.length, "Deploy: SAFE_THRESHOLD out of range");
        require(
            (spec.singleton == SAFE_L2_SINGLETON && spec.singleton.codehash == SAFE_L2_SINGLETON_CODEHASH)
                || (spec.singleton == SAFE_SINGLETON && spec.singleton.codehash == SAFE_SINGLETON_CODEHASH),
            "Deploy: SAFE_SINGLETON is not a Safe v1.4.1 singleton"
        );
        require(
            SAFE_FALLBACK_HANDLER.codehash == SAFE_FALLBACK_HANDLER_CODEHASH,
            "Deploy: no Safe v1.4.1 fallback handler on this chain"
        );
        safe = predictSafe(spec);
        require(given == address(0) || given == safe, "Deploy: SAFE_ADDRESS is not the Safe these owners give");
        if (safe.code.length == 0) return (safe, false);

        require(safe.codehash == SAFE_PROXY_CODEHASH, "Deploy: the Safe's code is not a Safe v1.4.1 proxy");
        require(address(uint160(uint256(vm.load(safe, 0)))) == spec.singleton, "Deploy: the Safe's singleton moved");
        ISafe s = ISafe(safe);
        require(s.getThreshold() == spec.threshold, "Deploy: the Safe's threshold changed");
        require(s.getOwners().length == spec.owners.length, "Deploy: the Safe's owners changed");
        for (uint256 i; i < spec.owners.length; ++i) {
            require(s.isOwner(spec.owners[i]), "Deploy: the Safe's owners changed");
        }
        (address[] memory modules,) = s.getModulesPaginated(SAFE_SENTINEL, 1);
        require(modules.length == 0, "Deploy: the Safe has a module");
        require(vm.load(safe, SAFE_GUARD_SLOT) == bytes32(0), "Deploy: the Safe has a guard");
        require(
            address(uint160(uint256(vm.load(safe, SAFE_HANDLER_SLOT)))) == SAFE_FALLBACK_HANDLER,
            "Deploy: the Safe's fallback handler changed"
        );
        return (safe, true);
    }

    /// @dev Broadcasts the Safe's creation (first, so a front-run creation costs a rerun before anything else exists).
    function _createSafe(SafeSpec memory spec, address expected) internal returns (address safe) {
        safe = ISafeProxyFactory(SAFE_FACTORY)
            .createProxyWithNonce(spec.singleton, safeInitializer(spec.owners, spec.threshold), SAFE_SALT_NONCE);
        require(safe == expected, "Deploy: the Safe is not at its deterministic address");
    }

    // ───────────────────────────── Timelock, manager, hand-over ─────────────────────────────

    /// @dev The timelock (delay 0 for now, the deployer its only proposer and canceller, anyone may execute, no admin
    ///      but itself) and the AccessManager (the timelock its only admin). The batch raises the delay to 48 h.
    function _createGovernance(address deployer, address safe) internal returns (Governance memory g) {
        g.safe = safe;
        address[] memory proposers = new address[](1);
        proposers[0] = deployer;
        address[] memory executors = new address[](1); // address(0): anyone may execute a ready operation
        g.timelock = new TimelockController(0, proposers, executors, address(0));
        g.manager = new AccessManager(address(g.timelock));
    }

    /// @notice The hand-over batch, which the timelock runs as itself.
    function handoverBatch(Governed memory t, Governance memory g)
        public
        pure
        returns (address[] memory targets, uint256[] memory values, bytes[] memory calls)
    {
        uint256 n = t.publisherOracle != address(0) ? 10 : 9;
        targets = new address[](n);
        values = new uint256[](n);
        calls = new bytes[](n);
        address manager = address(g.manager);
        address timelock = address(g.timelock);
        uint256 i;
        // Ownership: the engine to the manager (accepted through it), the rest to the timelock.
        (targets[i], calls[i++]) =
        (manager, abi.encodeCall(AccessManager.execute, (t.engine, abi.encodeCall(Ownable2Step.acceptOwnership, ()))));
        (targets[i], calls[i++]) = (t.engineExt, abi.encodeCall(Ownable2Step.acceptOwnership, ()));
        (targets[i], calls[i++]) = (t.prizes, abi.encodeCall(Ownable2Step.acceptOwnership, ()));
        if (t.publisherOracle != address(0)) {
            (targets[i], calls[i++]) = (t.publisherOracle, abi.encodeCall(Ownable2Step.acceptOwnership, ()));
        }
        // PAUSER: the Safe, for the breaker only. Every other engine function stays on ADMIN (the timelock).
        (targets[i], calls[i++]) = (manager, abi.encodeCall(AccessManager.labelRole, (PAUSER_ROLE, "PAUSER")));
        (targets[i], calls[i++]) =
        (manager, abi.encodeCall(AccessManager.setTargetFunctionRole, (t.engine, breakerSelectors(), PAUSER_ROLE)));
        (targets[i], calls[i++]) = (manager, abi.encodeCall(AccessManager.grantRole, (PAUSER_ROLE, g.safe, 0)));
        // The Safe proposes and cancels; then the delay goes to 48 h.
        (targets[i], calls[i++]) =
        (timelock, abi.encodeWithSignature("grantRole(bytes32,address)", keccak256("PROPOSER_ROLE"), g.safe));
        (targets[i], calls[i++]) =
        (timelock, abi.encodeWithSignature("grantRole(bytes32,address)", keccak256("CANCELLER_ROLE"), g.safe));
        // (targets[i], calls[i++]) VAULT-SETTINGS: accept HouseVault's ownership here once it has one (record 0201).
        (targets[i], calls[i++]) = (timelock, abi.encodeCall(TimelockController.updateDelay, (TIMELOCK_DELAY)));
        assert(i == n);
    }

    /// @dev Offers every ownership, schedules the batch at zero delay, and renounces PROPOSER and CANCELLER at once.
    function _scheduleHandover(Governed memory t, Governance memory g, address deployer) internal {
        Ownable2Step(t.engine).transferOwnership(address(g.manager));
        Ownable2Step(t.engineExt).transferOwnership(address(g.timelock));
        Ownable2Step(t.prizes).transferOwnership(address(g.timelock));
        if (t.publisherOracle != address(0)) Ownable2Step(t.publisherOracle).transferOwnership(address(g.timelock));
        (address[] memory targets, uint256[] memory values, bytes[] memory calls) = handoverBatch(t, g);
        g.handoverId = g.timelock.hashOperationBatch(targets, values, calls, bytes32(0), HANDOVER_SALT);
        g.timelock.scheduleBatch(targets, values, calls, bytes32(0), HANDOVER_SALT, 0);
        g.timelock.renounceRole(g.timelock.PROPOSER_ROLE(), deployer);
        g.timelock.renounceRole(g.timelock.CANCELLER_ROLE(), deployer);
    }

    /// @dev Test seam: runs between scheduling and executing the batch (LaunchGovernance front-runs it here).
    function _afterHandoverScheduled(Governed memory, Governance memory) internal virtual {}

    /// @dev Executes the batch unless someone already has (the outcome is the same either way).
    function _executeHandover(Governed memory t, Governance memory g) internal {
        if (g.timelock.isOperationDone(g.handoverId)) return;
        (address[] memory targets, uint256[] memory values, bytes[] memory calls) = handoverBatch(t, g);
        g.timelock.executeBatch(targets, values, calls, bytes32(0), HANDOVER_SALT);
    }

    /// @notice The end state, checked after the hand-over (the script reverts, so nothing is broadcast, if it fails).
    function checkHandover(Governed memory t, Governance memory g, address deployer) public view {
        TimelockController tl = g.timelock;
        address timelock = address(tl);
        require(tl.isOperationDone(g.handoverId), "Governance: hand-over not executed");
        require(tl.getMinDelay() == TIMELOCK_DELAY, "Governance: delay");
        require(Ownable2Step(t.engine).owner() == address(g.manager), "Governance: engine owner");
        require(Ownable2Step(t.engine).pendingOwner() == address(0), "Governance: engine pending owner");
        require(Ownable2Step(t.engineExt).owner() == timelock, "Governance: extension owner");
        require(Ownable2Step(t.engineExt).pendingOwner() == address(0), "Governance: extension pending owner");
        require(Ownable2Step(t.prizes).owner() == timelock, "Governance: prizes owner");
        require(Ownable2Step(t.prizes).pendingOwner() == address(0), "Governance: prizes pending owner");
        if (t.publisherOracle != address(0)) {
            require(Ownable2Step(t.publisherOracle).owner() == timelock, "Governance: publisher oracle owner");
            require(Ownable2Step(t.publisherOracle).pendingOwner() == address(0), "Governance: oracle pending owner");
        }
        bytes32[4] memory roles = [tl.DEFAULT_ADMIN_ROLE(), tl.PROPOSER_ROLE(), tl.CANCELLER_ROLE(), tl.EXECUTOR_ROLE()];
        for (uint256 i; i < 4; ++i) {
            require(!tl.hasRole(roles[i], deployer), "Governance: the deployer keeps a timelock role");
        }
        require(tl.hasRole(roles[0], timelock), "Governance: timelock admin");
        require(tl.hasRole(roles[1], g.safe) && tl.hasRole(roles[2], g.safe), "Governance: Safe roles");
        require(tl.hasRole(roles[3], address(0)), "Governance: open executor");
        (bool deployerAdmin,) = g.manager.hasRole(0, deployer);
        (bool deployerPauser,) = g.manager.hasRole(PAUSER_ROLE, deployer);
        require(!deployerAdmin && !deployerPauser, "Governance: the deployer keeps a manager role");
        (bool timelockAdmin, uint32 adminDelay) = g.manager.hasRole(0, timelock);
        require(timelockAdmin && adminDelay == 0, "Governance: manager admin");
        (bool safePauser,) = g.manager.hasRole(PAUSER_ROLE, g.safe);
        require(safePauser, "Governance: PAUSER");
        bytes4[] memory sels = engineOwnerSelectors();
        bytes4[] memory breaker = breakerSelectors();
        for (uint256 i; i < sels.length; ++i) {
            uint64 role = g.manager.getTargetFunctionRole(t.engine, sels[i]);
            bool isBreaker;
            for (uint256 j; j < breaker.length; ++j) {
                if (sels[i] == breaker[j]) isBreaker = true;
            }
            require(role == (isBreaker ? PAUSER_ROLE : 0), "Governance: an engine function has the wrong role");
        }
    }
}
