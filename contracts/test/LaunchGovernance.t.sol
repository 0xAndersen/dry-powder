// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test, Vm} from "forge-std/Test.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {AccessManager} from "@openzeppelin/contracts/access/manager/AccessManager.sol";
import {IAccessManager} from "@openzeppelin/contracts/access/manager/IAccessManager.sol";
import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";
import {MockPyth} from "@pythnetwork/pyth-sdk-solidity/MockPyth.sol";

import {Deploy} from "../script/Deploy.s.sol";
import {GovernanceHandover, ISafe, ISafeProxyFactory} from "../script/GovernanceHandover.sol";
import {IEngine} from "../src/interfaces/IEngine.sol";
import {OpenParams} from "../src/Types.sol";
import {MockUSDC} from "./mocks/MockUSDC.sol";

/// @dev Enables a module from inside a Safe's setup (delegatecalled by `setupModules`): the look-alike Safe.
contract ModuleEnabler {
    function enable(address module) external {
        (bool ok,) = address(this).call(abi.encodeWithSignature("enableModule(address)", module));
        require(ok, "enableModule");
    }
}

/// @dev Deploy with someone else executing the hand-over batch between the deployer's schedule and execute.
contract FrontRunDeploy is Deploy {
    address public attacker;

    constructor(address attacker_) {
        attacker = attacker_;
    }

    function _afterHandoverScheduled(Governed memory t, Governance memory g) internal override {
        (, address deployer,) = vm.readCallers();
        vm.stopBroadcast();
        TimelockController tl = g.timelock;
        // The deployer can no longer propose another operation or cancel this one.
        assertFalseOrRevert(tl.hasRole(tl.PROPOSER_ROLE(), deployer) || tl.hasRole(tl.CANCELLER_ROLE(), deployer));
        (address[] memory targets, uint256[] memory values, bytes[] memory calls) = handoverBatch(t, g);
        vm.prank(attacker);
        tl.executeBatch(targets, values, calls, bytes32(0), HANDOVER_SALT);
        vm.startBroadcast(deployer);
    }

    function assertFalseOrRevert(bool b) internal pure {
        require(!b, "deployer still a proposer or canceller");
    }
}

/// @notice The launch governance end to end (records 0200 and 0201): the real deploy script on a chain that looks
///         like Arc mainnet (5042), against the real Safe v1.4.1 bytecode at its canonical addresses.
/// @dev Inputs are passed as a `Deploy.Config`, not through the environment, so these tests run in parallel safely.
contract LaunchGovernanceTest is Test {
    address internal constant ARC_USDC = 0x3600000000000000000000000000000000000000;
    address internal constant ARC_PYTH_CORE = 0x8250f4aF4B972684F7b336503E2D6dFeDeB1487a;
    address internal constant SAFE_FACTORY = 0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67;
    address internal constant SAFE_L2 = 0x29fcB43b46531BcA003ddC8FCB67FFE91900C762;
    address internal constant SAFE_L1 = 0x41675C099F32341bf84BFc5382aF534df5C7461a;
    address internal constant SAFE_HANDLER = 0xfd0732Dc9E303f09fCEf3a7388Ad10A83459Ec99;
    bytes32 internal constant BTC = 0xe62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43;
    uint256 internal constant T0 = 1_760_000_000;
    uint256 internal constant DELAY = 172_800;
    uint64 internal constant PAUSER = 1;

    Deploy internal script;
    address internal deployer;
    address internal keeper = makeAddr("keeper");
    address internal ownerA = makeAddr("safe owner A");
    address internal ownerB = makeAddr("safe owner B");
    address internal ownerC = makeAddr("safe owner C");

    function setUp() public {
        vm.warp(T0);
        vm.chainId(5042);
        _etch(SAFE_FACTORY, "SafeProxyFactory");
        _etch(SAFE_L2, "SafeL2");
        _etch(SAFE_L1, "Safe");
        _etch(SAFE_HANDLER, "CompatibilityFallbackHandler");
        vm.etch(ARC_USDC, address(new MockUSDC()).code);
        vm.etch(ARC_PYTH_CORE, address(new MockPyth(60, 0)).code);
        script = new Deploy();
        deployer = DEFAULT_SENDER;
    }

    function _etch(address at, string memory name) internal {
        vm.etch(at, vm.parseBytes(vm.readFile(string.concat("./test/fixtures/safe-v1.4.1/", name, ".runtime.hex"))));
    }

    function _owners() internal view returns (address[] memory o) {
        o = new address[](3);
        (o[0], o[1], o[2]) = (ownerC, ownerA, ownerB); // any order: the Safe's owners are a set
    }

    function _config() internal view returns (Deploy.Config memory c) {
        c.oracleMode = "pyth";
        c.collateral = "usdc";
        c.usdc = ARC_USDC;
        c.usdcSet = true;
        c.pyth = ARC_PYTH_CORE;
        c.keeper = keeper;
        c.keeperSet = true;
        c.withdrawLock = 1 hours;
        c.epoch = 1 days;
        c.stream = 1 days;
        c.maxPriceAge = 10;
        c.handover = true;
        c.safe = GovernanceHandover.SafeSpec(_owners(), 2, SAFE_L2);
    }

    function _deploy() internal returns (Deploy.Deployment memory) {
        return script.deploy(_config());
    }

    function _spec() internal view returns (GovernanceHandover.SafeSpec memory) {
        return GovernanceHandover.SafeSpec(_owners(), 2, SAFE_L2);
    }

    // ───────────────────────────── End state ─────────────────────────────

    /// @dev Every role and ownership the deployment ever granted, read back from its logs: each one still held is
    ///      held by a contract (the Safe, the timelock, the AccessManager) or is the timelock's open executor.
    ///      The one key left with anything is the keeper, as guardian, whose power is checked in
    ///      `test_guardian_isTheOnlyKeyAndCanOnlyTighten`.
    function test_endState_noEoaRoleAnywhere() public {
        vm.recordLogs();
        Deploy.Deployment memory d = _deploy();
        Vm.Log[] memory logs = vm.getRecordedLogs();
        TimelockController tl = TimelockController(payable(d.timelock));
        AccessManager am = AccessManager(d.accessManager);

        bytes32 ownershipTransferred = keccak256("OwnershipTransferred(address,address)");
        bytes32 ownershipStarted = keccak256("OwnershipTransferStarted(address,address)");
        bytes32 roleGranted = keccak256("RoleGranted(bytes32,address,address)");
        bytes32 managerRoleGranted = keccak256("RoleGranted(uint64,address,uint32,uint48,bool)");
        uint256 checked;
        for (uint256 i; i < logs.length; ++i) {
            Vm.Log memory l = logs[i];
            if (l.topics.length == 0) continue;
            if (l.topics[0] == ownershipTransferred || l.topics[0] == ownershipStarted) {
                (, bytes memory owner) = l.emitter.staticcall(abi.encodeWithSignature("owner()"));
                (, bytes memory pending) = l.emitter.staticcall(abi.encodeWithSignature("pendingOwner()"));
                address o = abi.decode(owner, (address));
                assertGt(o.code.length, 0, "an owner is a plain key");
                assertEq(abi.decode(pending, (address)), address(0), "an ownership is still on offer");
                ++checked;
            } else if (l.topics[0] == roleGranted) {
                assertEq(l.emitter, d.timelock);
                address account = address(uint160(uint256(l.topics[2])));
                if (tl.hasRole(l.topics[1], account)) {
                    assertTrue(
                        account.code.length > 0 || (account == address(0) && l.topics[1] == tl.EXECUTOR_ROLE()),
                        "a timelock role is on a plain key"
                    );
                }
                ++checked;
            } else if (l.topics[0] == managerRoleGranted) {
                assertEq(l.emitter, d.accessManager);
                address account = address(uint160(uint256(l.topics[2])));
                (bool member,) = am.hasRole(uint64(uint256(l.topics[1])), account);
                if (member) assertGt(account.code.length, 0, "a manager role is on a plain key");
                ++checked;
            }
        }
        assertGt(checked, 10);

        // And contract by contract: whatever answers owner() is owned by a contract.
        address[15] memory all = [
            address(d.oracle),
            address(d.vault),
            address(d.rewardToken),
            address(d.engine),
            address(d.engineExt),
            address(d.lens),
            address(d.agentFactory),
            address(d.trailingStops),
            address(d.twapOrders),
            address(d.strategies),
            address(d.agentRegistry),
            address(d.prizes),
            d.safe,
            d.timelock,
            d.accessManager
        ];
        for (uint256 i; i < all.length; ++i) {
            (bool ok, bytes memory ret) = all[i].staticcall(abi.encodeWithSignature("owner()"));
            if (ok && ret.length == 32) assertGt(abi.decode(ret, (address)).code.length, 0, "owner is a plain key");
        }
        assertEq(d.engine.owner(), d.accessManager);
        assertEq(IEngine(address(d.engineExt)).owner(), d.timelock);
        assertEq(d.prizes.owner(), d.timelock);
        assertEq(d.guardian, keeper);

        // The deployer: no role in the timelock or the manager, and every owner call refused.
        assertFalse(tl.hasRole(tl.PROPOSER_ROLE(), deployer));
        assertFalse(tl.hasRole(tl.CANCELLER_ROLE(), deployer));
        assertFalse(tl.hasRole(tl.DEFAULT_ADMIN_ROLE(), deployer));
        (bool isAdmin,) = am.hasRole(0, deployer);
        assertFalse(isAdmin);
        vm.startPrank(deployer);
        vm.expectRevert();
        d.engine.pause();
        vm.expectRevert();
        d.engine.setGuardian(deployer);
        vm.expectRevert();
        am.execute(address(d.engine), abi.encodeCall(IEngine.pause, ()));
        vm.stopPrank();

        // The Safe is the clean one: the three owners, two signatures, no module.
        ISafe safe = ISafe(d.safe);
        assertEq(safe.getThreshold(), 2);
        assertEq(safe.getOwners().length, 3);
        assertTrue(safe.isOwner(ownerA) && safe.isOwner(ownerB) && safe.isOwner(ownerC));
        script.checkSafe(_spec(), d.safe);

        string memory json = vm.readFile("./deployments/5042.json");
        assertEq(vm.parseJsonString(json, ".governance"), "handover");
        assertEq(vm.parseJsonAddress(json, ".timelock"), d.timelock);
        assertEq(vm.parseJsonAddress(json, ".owner"), d.timelock);
    }

    /// @dev The keeper's guardian role can only tighten, for an hour at most: it cannot raise a market's leverage,
    ///      pause, or touch any setting.
    function test_guardian_isTheOnlyKeyAndCanOnlyTighten() public {
        Deploy.Deployment memory d = _deploy();
        bytes32 btc = d.marketIds[0];
        vm.startPrank(keeper);
        d.engine.setLeverageGuard(btc, 10, 1 hours);
        vm.expectRevert(bytes4(keccak256("InvalidParam()")));
        d.engine.setLeverageGuard(btc, 1000, 1 hours); // never at or above the market's maximum
        vm.expectRevert(bytes4(keccak256("InvalidParam()")));
        d.engine.setLeverageGuard(btc, 10, 1 hours + 1); // never longer than an hour
        vm.expectRevert();
        d.engine.setMarket(btc, true, 2000, 1, 1);
        vm.expectRevert();
        d.engine.pause();
        vm.expectRevert();
        d.engine.setGuardian(keeper);
        d.engine.clearLeverageGuard(btc);
        vm.stopPrank();
    }

    // ───────────────────────────── PAUSER ─────────────────────────────

    function test_pauserCanOnlyTripTheBreaker() public {
        Deploy.Deployment memory d = _deploy();
        AccessManager am = AccessManager(d.accessManager);
        address engine = address(d.engine);

        // The Safe reaches exactly one engine function without the timelock: pause.
        bytes4[] memory sels = script.engineOwnerSelectors();
        for (uint256 i; i < sels.length; ++i) {
            (bool immediate, uint32 delay) = am.canCall(d.safe, engine, sels[i]);
            assertEq(immediate, sels[i] == IEngine.pause.selector);
            assertEq(delay, 0);
        }
        vm.startPrank(d.safe);
        vm.expectRevert(
            abi.encodeWithSelector(
                IAccessManager.AccessManagerUnauthorizedCall.selector, d.safe, engine, IEngine.unpause.selector
            )
        );
        am.execute(engine, abi.encodeCall(IEngine.unpause, ()));
        vm.expectRevert();
        am.execute(engine, abi.encodeCall(IEngine.setGuardian, (d.safe)));
        vm.expectRevert();
        am.execute(engine, abi.encodeCall(IEngine.setFeeParams, (10, 10, 0, 0)));
        vm.expectRevert();
        d.engine.pause(); // not the owner itself
        vm.expectRevert();
        am.grantRole(PAUSER, ownerA, 0); // cannot hand the role on
        vm.expectRevert();
        am.setTargetFunctionRole(engine, sels, PAUSER); // nor widen it
        vm.expectRevert();
        am.execute(address(d.prizes), abi.encodeWithSignature("closeSeason(uint256,uint256)", 1, 2));

        // It trips the breaker.
        am.execute(engine, abi.encodeCall(IEngine.pause, ()));
        vm.stopPrank();
        assertTrue(Pausable(engine).paused());

        // Nobody else can.
        address[3] memory others = [deployer, keeper, ownerA];
        for (uint256 i; i < others.length; ++i) {
            (bool can,) = am.canCall(others[i], engine, IEngine.pause.selector);
            assertFalse(can);
        }

        // Lifting it is an owner call: 48 h through the timelock.
        TimelockController tl = TimelockController(payable(d.timelock));
        bytes memory lift = abi.encodeCall(AccessManager.execute, (engine, abi.encodeCall(IEngine.unpause, ())));
        vm.prank(d.safe);
        tl.schedule(d.accessManager, 0, lift, bytes32(0), bytes32(0), DELAY);
        skip(DELAY);
        tl.execute(d.accessManager, 0, lift, bytes32(0), bytes32(0));
        assertFalse(Pausable(engine).paused());
    }

    /// @dev The breaker stops new risk only: closes, liquidations, top-ups, order cancels, claims and vault
    ///      withdrawals all go through while it is tripped.
    function test_breakerNeverStopsAnExit() public {
        Deploy.Deployment memory d = _deploy();
        MockUSDC usdc = MockUSDC(ARC_USDC);
        address lp = makeAddr("lp");
        address alice = makeAddr("alice");
        address bob = makeAddr("bob");
        address carol = makeAddr("carol");
        bytes32 btc = d.marketIds[0];

        usdc.mint(lp, 1_000_000e6);
        vm.startPrank(lp);
        usdc.approve(address(d.vault), type(uint256).max);
        d.vault.deposit(1_000_000e6, lp);
        vm.stopPrank();
        address[3] memory traders = [alice, bob, carol];
        for (uint256 i; i < 3; ++i) {
            usdc.mint(traders[i], 10_000e6);
            vm.prank(traders[i]);
            usdc.approve(address(d.engine), type(uint256).max);
        }
        uint64 t = uint64(vm.getBlockTimestamp());
        bytes[] memory update = _price(100_000e8, t);
        vm.prank(alice);
        d.engine.openPosition(_open(btc, 100e6, 1_000e6), update);
        vm.prank(bob);
        d.engine.openPosition(_open(btc, 10e6, 1_000e6), new bytes[](0)); // 100x
        vm.prank(carol);
        d.engine.openPosition(_open(btc, 100e6, 1_000e6), new bytes[](0));

        // Trip.
        vm.prank(d.safe);
        AccessManager(d.accessManager).execute(address(d.engine), abi.encodeCall(IEngine.pause, ()));
        skip(2);
        t = uint64(vm.getBlockTimestamp());

        // New risk is refused.
        update = _price(100_000e8, t);
        vm.prank(carol);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        d.engine.openPosition(_open(btc, 100e6, 1_000e6), update);

        // A close goes through, and pays.
        uint256 before = usdc.balanceOf(alice);
        vm.prank(alice);
        d.engine.closePosition(btc, 0, 0, update);
        assertGt(usdc.balanceOf(alice), before);
        assertEq(d.engine.getPosition(alice, btc).size, 0);

        // A top-up goes through.
        vm.prank(carol);
        d.engine.addMargin(btc, 50e6);

        // A liquidation goes through: BTC falls 2%, bob's 100x position is gone.
        skip(1);
        bytes32[] memory keys = new bytes32[](1);
        keys[0] = d.engine.positionKey(bob, btc);
        assertEq(d.engine.liquidateBatch(keys, _price(98_000e8, uint64(vm.getBlockTimestamp()))), 1);
        assertEq(d.engine.getPosition(bob, btc).size, 0);

        // A payment that USDC refused (blocklist) is parked and claimed while paused.
        usdc.setBlocklisted(carol, true);
        skip(1);
        update = _price(98_000e8, uint64(vm.getBlockTimestamp()));
        vm.prank(carol);
        d.engine.closePosition(btc, 0, 0, update);
        uint256 owed = d.engine.claimable(carol);
        assertGt(owed, 0);
        usdc.setBlocklisted(carol, false);
        vm.prank(carol);
        d.engine.claim();
        assertEq(d.engine.claimable(carol), 0);

        // The house withdraws.
        skip(1 hours);
        uint256 shares = d.vault.maxRedeem(lp);
        assertGt(shares, 0);
        vm.prank(lp);
        d.vault.redeem(shares, lp, lp);
        assertTrue(Pausable(address(d.engine)).paused());
    }

    // ───────────────────────────── Timelock ─────────────────────────────

    function test_timelockDelaysEveryOwnerCall() public {
        Deploy.Deployment memory d = _deploy();
        TimelockController tl = TimelockController(payable(d.timelock));
        AccessManager am = AccessManager(d.accessManager);
        address engine = address(d.engine);
        assertEq(tl.getMinDelay(), DELAY);

        // Every owner function of the engine: only the timelock reaches it, and only through a 48 h operation. The
        // breaker is the Safe's alone (the timelock could only grant itself PAUSER, which is itself a 48 h change).
        bytes4[] memory sels = script.engineOwnerSelectors();
        for (uint256 i; i < sels.length; ++i) {
            (bool immediate,) = am.canCall(d.timelock, engine, sels[i]);
            assertEq(immediate, sels[i] != IEngine.pause.selector);
            assertEq(am.getTargetFunctionRole(engine, sels[i]), sels[i] == IEngine.pause.selector ? PAUSER : 0);
            (bool can,) = am.canCall(deployer, engine, sels[i]);
            assertFalse(can);
        }
        // The manager's own settings: the timelock only.
        assertEq(am.getTargetFunctionRole(d.accessManager, AccessManager.grantRole.selector), 0);

        // An owner call, start to end.
        bytes memory call = abi.encodeCall(
            AccessManager.execute, (engine, abi.encodeCall(IEngine.setFeeParams, (10, 10, 0, d.engine.executionFee())))
        );
        vm.prank(someone());
        vm.expectRevert(); // only the Safe proposes
        tl.schedule(d.accessManager, 0, call, bytes32(0), bytes32(0), DELAY);
        vm.prank(d.safe);
        vm.expectRevert(); // never below 48 h
        tl.schedule(d.accessManager, 0, call, bytes32(0), bytes32(0), DELAY - 1);
        vm.prank(d.safe);
        tl.schedule(d.accessManager, 0, call, bytes32(0), bytes32(0), DELAY);
        skip(DELAY - 1);
        vm.expectRevert();
        tl.execute(d.accessManager, 0, call, bytes32(0), bytes32(0));
        skip(1);
        vm.prank(someone()); // anyone executes a ready operation
        tl.execute(d.accessManager, 0, call, bytes32(0), bytes32(0));
        assertEq(d.engine.baseFeeBps(), 10);

        // The same holds for the contracts the timelock owns directly, and for the delay itself.
        vm.prank(d.safe);
        vm.expectRevert();
        d.prizes.closeSeason(1, 2);
        vm.prank(d.safe);
        vm.expectRevert();
        tl.updateDelay(0);

        // The Safe can cancel a scheduled change during its delay.
        vm.prank(d.safe);
        tl.schedule(d.accessManager, 0, call, bytes32(0), bytes32(uint256(1)), DELAY);
        bytes32 id = tl.hashOperation(d.accessManager, 0, call, bytes32(0), bytes32(uint256(1)));
        vm.prank(d.safe);
        tl.cancel(id);
        assertFalse(tl.isOperation(id));
    }

    function someone() internal returns (address) {
        return makeAddr("someone");
    }

    // ───────────────────────────── Front-running the hand-over ─────────────────────────────

    function test_frontRunOfTheHandoverBatch_leavesTheDeployerNoRole() public {
        address attacker = makeAddr("attacker");
        FrontRunDeploy s = new FrontRunDeploy(attacker);
        Deploy.Deployment memory d = s.deploy(_config()); // checkHandover passes inside
        TimelockController tl = TimelockController(payable(d.timelock));
        assertEq(d.engine.owner(), d.accessManager);
        assertFalse(tl.hasRole(tl.PROPOSER_ROLE(), deployer));
        assertFalse(tl.hasRole(tl.CANCELLER_ROLE(), deployer));
        assertFalse(tl.hasRole(tl.PROPOSER_ROLE(), attacker));
        (bool attackerPauser,) = AccessManager(d.accessManager).hasRole(PAUSER, attacker);
        assertFalse(attackerPauser);
        assertTrue(tl.hasRole(tl.PROPOSER_ROLE(), d.safe));
        assertEq(tl.getMinDelay(), DELAY);
    }

    // ───────────────────────────── Safe checks ─────────────────────────────

    function test_safe_isCreatedAtItsDeterministicAddress_andAcceptedWhenPresent() public {
        address predicted = script.predictSafe(_spec());
        (address at, bool exists) = script.checkSafe(_spec(), address(0));
        assertEq(at, predicted);
        assertFalse(exists);

        // Owner order does not matter.
        address[] memory sorted = script.sortedOwners(_owners());
        assertEq(script.predictSafe(GovernanceHandover.SafeSpec(sorted, 2, SAFE_L2)), predicted);
        // The other v1.4.1 singleton gives another address, and is accepted.
        address l1 = script.predictSafe(GovernanceHandover.SafeSpec(sorted, 2, SAFE_L1));
        assertTrue(l1 != predicted);

        // Someone creates the clean Safe first: the deploy accepts it.
        address made = ISafeProxyFactory(SAFE_FACTORY)
            .createProxyWithNonce(
                SAFE_L2, script.safeInitializer(_owners(), 2), uint256(keccak256("dry-powder/governance/safe/v1"))
            );
        assertEq(made, predicted);
        (, exists) = script.checkSafe(_spec(), predicted);
        assertTrue(exists);
        Deploy.Deployment memory d = _deploy();
        assertEq(d.safe, predicted);

        // With the non-L2 singleton it deploys too, at its own address.
        Deploy.Config memory c = _config();
        c.safe.singleton = SAFE_L1;
        d = script.deploy(c);
        assertEq(d.safe, l1);
        assertEq(address(uint160(uint256(vm.load(l1, 0)))), SAFE_L1);
    }

    function test_safe_lookAlikeWithAHiddenModule_isRefused() public {
        // Same owners and threshold, but its setup enables a module: a different initializer, a different address.
        address module = makeAddr("module");
        ModuleEnabler enabler = new ModuleEnabler();
        bytes memory setup = abi.encodeWithSignature(
            "setup(address[],uint256,address,bytes,address,address,uint256,address)",
            script.sortedOwners(_owners()),
            uint256(2),
            address(enabler),
            abi.encodeCall(ModuleEnabler.enable, (module)),
            SAFE_HANDLER,
            address(0),
            uint256(0),
            address(0)
        );
        address lookAlike = ISafeProxyFactory(SAFE_FACTORY).createProxyWithNonce(SAFE_L2, setup, 0);
        (address[] memory modules,) = ISafe(lookAlike).getModulesPaginated(address(1), 10);
        assertEq(modules.length, 1);
        assertEq(ISafe(lookAlike).getThreshold(), 2);

        Deploy.Config memory c = _config();
        c.safeAddress = lookAlike;
        vm.expectRevert(bytes("Deploy: SAFE_ADDRESS is not the Safe these owners give"));
        script.deploy(c);
        // Nor any other address.
        c.safeAddress = ownerA;
        vm.expectRevert(bytes("Deploy: SAFE_ADDRESS is not the Safe these owners give"));
        script.deploy(c);
    }

    /// @dev A Safe at the right address whose owners changed it since: refused, whatever changed.
    function test_safe_changedSinceCreation_isRefused() public {
        GovernanceHandover.SafeSpec memory spec = _spec();
        bytes memory init = script.safeInitializer(_owners(), 2);
        uint256 salt = uint256(keccak256("dry-powder/governance/safe/v1"));
        address safe = ISafeProxyFactory(SAFE_FACTORY).createProxyWithNonce(SAFE_L2, init, salt);
        uint256 snap = vm.snapshotState();

        vm.prank(safe);
        (bool ok,) = safe.call(abi.encodeWithSignature("enableModule(address)", makeAddr("module")));
        assertTrue(ok);
        vm.expectRevert(bytes("Deploy: the Safe has a module"));
        script.checkSafe(spec, address(0));
        vm.revertToState(snap);

        vm.prank(safe);
        (ok,) = safe.call(abi.encodeWithSignature("addOwnerWithThreshold(address,uint256)", makeAddr("extra"), 2));
        assertTrue(ok);
        vm.expectRevert(bytes("Deploy: the Safe's owners changed"));
        script.checkSafe(spec, address(0));
        vm.revertToState(snap);

        vm.prank(safe);
        (ok,) = safe.call(abi.encodeWithSignature("changeThreshold(uint256)", 3));
        assertTrue(ok);
        vm.expectRevert(bytes("Deploy: the Safe's threshold changed"));
        script.checkSafe(spec, address(0));
        vm.revertToState(snap);

        vm.store(safe, 0x4a204f620c8c5ccdca3fd54d003badd85ba500436a431f0cbda4f558c93c34c8, bytes32(uint256(0xbad)));
        vm.expectRevert(bytes("Deploy: the Safe has a guard"));
        script.checkSafe(spec, address(0));
        vm.revertToState(snap);

        vm.store(safe, 0x6c9a6c4a39284e37ed1cf53d337577d14212a4870fb976a4366c693b939918d5, bytes32(uint256(0xbad)));
        vm.expectRevert(bytes("Deploy: the Safe's fallback handler changed"));
        script.checkSafe(spec, address(0));
        vm.revertToState(snap);

        vm.store(safe, bytes32(0), bytes32(uint256(uint160(SAFE_L1))));
        vm.expectRevert(bytes("Deploy: the Safe's singleton moved"));
        script.checkSafe(spec, address(0));
        vm.revertToState(snap);

        vm.etch(safe, address(new ModuleEnabler()).code);
        vm.expectRevert(bytes("Deploy: the Safe's code is not a Safe v1.4.1 proxy"));
        script.checkSafe(spec, address(0));
        vm.revertToState(snap);

        (, bool exists) = script.checkSafe(spec, address(0)); // unchanged: accepted
        assertTrue(exists);
    }

    function test_safe_inputChecks() public {
        Deploy.Config memory c = _config();
        c.safe.owners = new address[](0); // SAFE_OWNERS unset
        vm.expectRevert(bytes("Deploy: SAFE_OWNERS needs at least 3 owners"));
        script.deploy(c);

        address[] memory two = new address[](2);
        (two[0], two[1]) = (ownerA, ownerB);
        c.safe.owners = two;
        vm.expectRevert(bytes("Deploy: SAFE_OWNERS needs at least 3 owners"));
        script.deploy(c);

        c = _config();
        c.safe.threshold = 1;
        vm.expectRevert(bytes("Deploy: SAFE_THRESHOLD out of range"));
        script.deploy(c);
        c.safe.threshold = 4;
        vm.expectRevert(bytes("Deploy: SAFE_THRESHOLD out of range"));
        script.deploy(c);

        c = _config();
        c.safe.owners[1] = c.safe.owners[0];
        vm.expectRevert(bytes("Deploy: SAFE_OWNERS holds a duplicate"));
        script.deploy(c);
        c.safe.owners[1] = address(0);
        vm.expectRevert(bytes("Deploy: SAFE_OWNERS holds an invalid address"));
        script.deploy(c);

        c = _config();
        c.safe.singleton = makeAddr("singleton");
        vm.expectRevert(bytes("Deploy: SAFE_SINGLETON is not a Safe v1.4.1 singleton"));
        script.deploy(c);

        // A singleton or factory at the right address with other code is refused.
        c = _config();
        uint256 snap = vm.snapshotState();
        vm.etch(SAFE_L2, address(new ModuleEnabler()).code);
        vm.expectRevert(bytes("Deploy: SAFE_SINGLETON is not a Safe v1.4.1 singleton"));
        script.deploy(c);
        vm.revertToState(snap);
        vm.etch(SAFE_FACTORY, address(new ModuleEnabler()).code);
        vm.expectRevert(bytes("Deploy: no Safe v1.4.1 factory on this chain"));
        script.deploy(c);
        vm.revertToState(snap);
        vm.etch(SAFE_HANDLER, "");
        vm.expectRevert(bytes("Deploy: no Safe v1.4.1 fallback handler on this chain"));
        script.deploy(c);
    }

    // ───────────────────────────── Mainnet inputs ─────────────────────────────

    function test_mainnet_inputChecks() public {
        Deploy.Config memory c = _config();
        c.pyth = address(0);
        vm.expectRevert(bytes("Deploy: set PYTH_ADDRESS"));
        script.deploy(c);
        c.pyth = 0x2880aB155794e7179c9eE2e38200202908C17B43; // the testnet Pyth: not Pyth Core
        vm.expectRevert(bytes("Deploy: PYTH_ADDRESS is not Pyth Core"));
        script.deploy(c);

        c = _config();
        c.usdcSet = false;
        vm.expectRevert(bytes("Deploy: set USDC_ADDRESS"));
        script.deploy(c);

        c = _config();
        c.keeperSet = false;
        c.keeper = address(0);
        vm.expectRevert(bytes("Deploy: set KEEPER_ADDRESS"));
        script.deploy(c);
        c.keeperSet = true;
        vm.expectRevert(bytes("Deploy: KEEPER_ADDRESS is zero"));
        script.deploy(c);
        c.keeper = deployer;
        vm.expectRevert(bytes("Deploy: the keeper must not be the deployer"));
        script.deploy(c);

        c = _config();
        c.oracleMode = "publisher";
        vm.expectRevert(bytes("Deploy: the publisher oracle is for test chains only"));
        script.deploy(c);
        c = _config();
        c.collateral = "test";
        vm.expectRevert(bytes("Deploy: test collateral is for test chains only"));
        script.deploy(c);

        c = _config();
        c.handover = false;
        vm.expectRevert(bytes("Deploy: off test chains the hand-over is required"));
        script.deploy(c);
        c = _config();
        c.owner = ownerA;
        vm.expectRevert(bytes("Deploy: OWNER_ADDRESS conflicts with the hand-over"));
        script.deploy(c);

        // KEEPER_ADDRESS=0 is refused on a test chain too.
        vm.chainId(31337);
        c = _config();
        c.keeper = address(0);
        vm.expectRevert(bytes("Deploy: KEEPER_ADDRESS is zero"));
        script.deploy(c);
    }

    // ───────────────────────────── Manager check, pending settings ─────────────────────────────

    /// @dev VAULT-SETTINGS (pending the vault branch): HouseVault.setMarkRules and HouseVault.setReleasePeriod join
    ///      here once they exist: each must be on ADMIN (timelock, 48 h) and unreachable for the PAUSER.
    function test_managerCheck_vaultSettings() public {
        Deploy.Deployment memory d = _deploy();
        AccessManager am = AccessManager(d.accessManager);
        bytes4[2] memory pending = [bytes4(keccak256("setMarkRules()")), bytes4(keccak256("setReleasePeriod(uint256)"))];
        // Placeholder selectors until the real signatures land: they default to ADMIN, out of the PAUSER's reach.
        for (uint256 i; i < pending.length; ++i) {
            assertEq(am.getTargetFunctionRole(address(d.vault), pending[i]), 0);
            (bool can,) = am.canCall(d.safe, address(d.vault), pending[i]);
            assertFalse(can);
        }
    }

    // ───────────────────────────── Helpers ─────────────────────────────

    function _open(bytes32 id, uint256 margin, uint256 size) internal pure returns (OpenParams memory) {
        return OpenParams({
            priceId: id, isLong: true, margin: margin, size: size, acceptablePrice: 0, takeProfit: 0, stopLoss: 0
        });
    }

    function _price(int64 price, uint64 t) internal view returns (bytes[] memory u) {
        u = new bytes[](1);
        u[0] = MockPyth(ARC_PYTH_CORE)
            .createPriceFeedUpdateData(BTC, price, uint64(uint256(int256(price)) / 10_000), -8, price, 0, t, t - 1);
    }
}
