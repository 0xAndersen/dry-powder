// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {console2} from "forge-std/console2.sol";
import {Vm} from "forge-std/Vm.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC1271} from "@openzeppelin/contracts/interfaces/IERC1271.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";
import {Base} from "./Base.t.sol";
import {SetupSpec} from "./SetupSpec.sol";
import {AgentAccount, AgentAccountFactory} from "../src/AgentAccount.sol";

/// @notice A smart wallet with one signing key (ERC-1271), standing in for a Safe or a smart account.
contract OneKeyWallet is IERC1271 {
    address public immutable key;

    constructor(address key_) {
        key = key_;
    }

    function isValidSignature(bytes32 hash, bytes memory signature) external view returns (bytes4) {
        (address signer, ECDSA.RecoverError err,) = ECDSA.tryRecover(hash, signature);
        return err == ECDSA.RecoverError.NoError && signer == key ? IERC1271.isValidSignature.selector : bytes4(0);
    }
}

/// @notice Has no way to take native value, like a key contract that cannot take its gas.
contract RefusesGas {}

/// @notice The one-signature set-up: `AgentAccountFactory.createAccountWithAgentBySig`, relayed by someone who
///         pays the gas, and the factory-only hook it uses on the account. Signatures here are made over the
///         message as specified, rebuilt without the factory's code ({_specMessage}, {SetupSpec}), so every
///         accepted signature also checks the factory against the specification.
contract AgentAccountBySigTest is Base {
    struct Setup {
        address owner;
        address agent;
        uint64 expiry;
        uint16 maxLeverage;
        uint128 maxMargin;
        uint128 perDay;
        uint256 deadline;
    }

    /// @dev Bytes after the "Signature valid until" line: "\n\n", then "Approval 0x" and the hash's 64 hex digits.
    uint256 internal constant HASH_LINES = 77;
    bytes32 internal constant TYPEHASH = keccak256(
        "DryPowderAgentSetup(uint256 chainId,address factory,address owner,address agent,uint64 expiry,uint16 maxLeverage,uint128 maxMargin,uint128 perDay,uint256 nonce,uint256 deadline)"
    );
    uint256 internal constant SECP256K1_N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;

    AgentAccountFactory internal factory;
    address internal trader;
    uint256 internal traderKey;
    address internal agent = makeAddr("agent");
    address internal relayer = makeAddr("relayer");
    address internal stranger = makeAddr("stranger");

    function setUp() public override {
        super.setUp();
        factory = new AgentAccountFactory(IERC20(address(usdc)), engine);
        // A new trader: no account, no gas.
        (trader, traderKey) = makeAddrAndKey("trader");
        vm.deal(relayer, 10 ether);
    }

    // ───────────────────────────── Helpers ─────────────────────────────

    /// @dev A one-week key with a half-hour signature. (Time comes from the cheatcode: under via-IR a function may
    ///      reuse a `block.timestamp` read from before a `vm.warp`.)
    function _setup() internal view returns (Setup memory) {
        uint256 now_ = vm.getBlockTimestamp();
        return Setup({
            owner: trader,
            agent: agent,
            expiry: uint64(now_ + 7 days),
            maxLeverage: 50,
            maxMargin: 500e6,
            perDay: 1_000e6,
            deadline: now_ + 30 minutes
        });
    }

    function _copy(Setup memory s) internal pure returns (Setup memory) {
        return Setup(s.owner, s.agent, s.expiry, s.maxLeverage, s.maxMargin, s.perDay, s.deadline);
    }

    /// @dev The set-up hash as specified, for factory `f` on chain `chainId`.
    function _specHash(Setup memory s, uint256 nonce, address f, uint256 chainId) internal pure returns (bytes32) {
        return keccak256(
            abi.encode(
                TYPEHASH,
                chainId,
                f,
                s.owner,
                s.agent,
                s.expiry,
                s.maxLeverage,
                s.maxMargin,
                s.perDay,
                nonce,
                s.deadline
            )
        );
    }

    /// @dev The set-up message as specified: the text, the key and its policy, then the hash as 0x-prefixed
    ///      lowercase hex.
    function _specMessage(Setup memory s, uint256 nonce, address f, uint256 chainId)
        internal
        pure
        returns (bytes memory)
    {
        return SetupSpec.message(
            chainId,
            f,
            s.agent,
            s.expiry,
            s.maxLeverage,
            s.maxMargin,
            s.perDay,
            s.deadline,
            _specHash(s, nonce, f, chainId)
        );
    }

    /// @dev What a wallet shows above the hash line of `s`'s message: the text, the key and its policy.
    function _shown(Setup memory s) internal view returns (bytes memory text) {
        bytes memory message =
            factory.setupMessage(s.owner, s.agent, s.expiry, s.maxLeverage, s.maxMargin, s.perDay, 0, s.deadline);
        text = new bytes(message.length - HASH_LINES);
        for (uint256 i; i < text.length; ++i) {
            text[i] = message[i];
        }
    }

    /// @dev What `personal_sign` returns for the message: r, s, v (27 or 28) over its EIP-191 digest.
    function _signFor(uint256 key, Setup memory s, uint256 nonce, address f, uint256 chainId)
        internal
        pure
        returns (bytes memory)
    {
        (uint8 v, bytes32 r, bytes32 sv) =
            vm.sign(key, MessageHashUtils.toEthSignedMessageHash(_specMessage(s, nonce, f, chainId)));
        return abi.encodePacked(r, sv, v);
    }

    /// @dev The owner's signature for this factory on this chain.
    function _sign(uint256 key, Setup memory s, uint256 nonce) internal view returns (bytes memory) {
        return _signFor(key, s, nonce, address(factory), block.chainid);
    }

    /// @dev `vm.lastCallGas().gasTotalUsed`, read from the raw return: this forge-std's `Gas` struct has one field
    ///      more than the installed forge returns, and the leading fields are the same in both.
    function _lastCallGas() internal view returns (uint256 used) {
        (bool ok, bytes memory ret) = address(vm).staticcall(abi.encodeWithSignature("lastCallGas()"));
        require(ok && ret.length >= 64, "lastCallGas");
        assembly ("memory-safe") {
            used := mload(add(ret, 0x40))
        }
    }

    function _relay(Setup memory s, bytes memory signature, uint256 value) internal returns (address) {
        vm.prank(relayer);
        return factory.createAccountWithAgentBySig{value: value}(
            s.owner, s.agent, s.expiry, s.maxLeverage, s.maxMargin, s.perDay, s.deadline, signature
        );
    }

    function _assertPolicy(address account, address key, Setup memory s) internal view {
        (uint64 e, uint16 lev, uint128 maxM) = AgentAccount(account).agents(key);
        assertEq(e, s.expiry, "expiry");
        assertEq(lev, s.maxLeverage, "maxLeverage");
        assertEq(maxM, s.maxMargin, "maxMargin");
        (uint128 perDay,,) = AgentAccount(account).budgets(key);
        assertEq(perDay, s.perDay, "perDay");
    }

    // ───────────────────────────── The message ─────────────────────────────

    function test_setupMessage_spellsOutTheKeyAndThePolicy_thenTheHash() public view {
        Setup memory s = _setup();
        s.agent = address(0xC0FFEE);
        s.expiry = 1_794_441_599; // 2026-11-11 23:59:59 UTC
        s.maxMargin = 1_500_000;
        bytes32 hash = factory.setupHash(trader, s.agent, s.expiry, s.maxLeverage, s.maxMargin, s.perDay, 7, s.deadline);
        assertEq(hash, _specHash(s, 7, address(factory), block.chainid));
        assertEq(factory.SETUP_TYPEHASH(), TYPEHASH);

        bytes memory message =
            factory.setupMessage(trader, s.agent, s.expiry, s.maxLeverage, s.maxMargin, s.perDay, 7, s.deadline);
        assertEq(
            string(message),
            string.concat(
                "Dry Powder\nLet this trading key trade for you. It can never withdraw.\n\n",
                "Network: a local test chain (chain 31337), Practice: test money\n",
                string.concat("Factory: ", vm.toLowercase(vm.toString(address(factory))), "\n"),
                "Key: 0x0000000000000000000000000000000000c0ffee\n",
                "Up to 50x and 1.5 USDC an order\n",
                "Daily budget: 1000 USDC\n",
                "Until 2026-11-11 23:59 UTC\n",
                string.concat("Signature valid until ", SetupSpec.utcMinute(s.deadline), " UTC\n\n"),
                "Approval ",
                vm.toString(hash)
            )
        );
        assertEq(message, _specMessage(s, 7, address(factory), block.chainid));
        for (uint256 i = message.length - 64; i < message.length; ++i) {
            bytes1 c = message[i];
            assertTrue((c >= "0" && c <= "9") || (c >= "a" && c <= "f"), "lowercase hex");
        }
        // What the text leaves out (here the nonce) still changes the hash.
        assertNotEq(
            factory.setupHash(trader, s.agent, s.expiry, s.maxLeverage, s.maxMargin, s.perDay, 8, s.deadline), hash
        );
    }

    /// @dev The finding this text answers: with a fixed sentence and a hash, a page could ask for its own key under
    ///      the widest policy and the wallet showed the same words. Now the key and every cap read differently.
    function test_setupMessage_anotherKeyUnderTheWidestPolicy_readsDifferently() public view {
        Setup memory honest = _setup();
        Setup memory phish = _copy(honest);
        phish.agent = stranger;
        phish.expiry = type(uint64).max;
        phish.maxLeverage = type(uint16).max;
        phish.maxMargin = type(uint128).max;
        phish.perDay = type(uint128).max;
        assertEq(
            string(_shown(phish)),
            string.concat(
                SetupSpec.TEXT,
                SetupSpec.where(block.chainid, address(factory)),
                "Key: ",
                vm.toLowercase(vm.toString(stranger)),
                "\nUp to 65535x and 340282366920938463463374607431768.211455 USDC an order",
                "\nDaily budget: 340282366920938463463374607431768.211455 USDC",
                "\nUntil 584554051223-11-09 07:00 UTC",
                string.concat("\nSignature valid until ", SetupSpec.utcMinute(phish.deadline), " UTC")
            )
        );
        assertNotEq(_shown(phish), _shown(honest));
    }

    /// @dev Any other key, leverage cap, margin cap, or expiry in another minute changes what the wallet shows above
    ///      the hash, not only the hash.
    function testFuzz_setupMessage_anyOtherKeyOrPolicyChangesTheText(uint8 field, uint256 change) public view {
        Setup memory s = _setup();
        Setup memory t = _copy(s);
        field = uint8(bound(field, 0, 4));
        if (field == 0) t.agent = address(uint160(s.agent) ^ uint160(bound(change, 1, type(uint160).max)));
        if (field == 1) {
            t.expiry = uint64(bound(change, 0, type(uint64).max));
            vm.assume(t.expiry / 60 != s.expiry / 60);
        }
        if (field == 2) t.maxLeverage = s.maxLeverage ^ uint16(bound(change, 1, type(uint16).max));
        if (field == 3) t.maxMargin = s.maxMargin ^ uint128(bound(change, 1, type(uint128).max));
        if (field == 4) t.perDay = s.perDay ^ uint128(bound(change, 1, type(uint128).max));
        assertNotEq(_shown(t), _shown(s));
    }

    // ───────────────────────────── A valid signature ─────────────────────────────

    function test_bySig_createsTheAccount_approvesTheKey_forwardsTheGas() public {
        Setup memory s = _setup();
        bytes memory signature = _sign(traderKey, s, 0);
        address predicted = factory.predictAccount(trader);
        uint256 relayerBefore = relayer.balance;

        vm.expectEmit(address(factory));
        emit AgentAccountFactory.AccountCreated(trader, predicted);
        vm.expectEmit(address(factory));
        emit AgentAccountFactory.AgentSetBySig(trader, predicted, agent, relayer, 0);
        vm.expectEmit(predicted);
        emit AgentAccount.AgentSet(agent, s.expiry, s.maxLeverage, s.maxMargin);
        address account = _relay(s, signature, 0.05 ether);

        assertEq(account, predicted);
        assertEq(factory.accountOf(trader), account);
        assertEq(AgentAccount(account).owner(), trader);
        _assertPolicy(account, agent, s);
        assertEq(factory.nonces(trader), 1);
        assertEq(agent.balance, 0.05 ether, "the relayer's value is the key's gas");
        assertEq(relayer.balance, relayerBefore - 0.05 ether);
        assertEq(account.balance, 0);
        assertEq(trader.balance, 0, "the owner never needed gas");
        assertEq(usdc.allowance(account, address(engine)), type(uint256).max);

        // The key trades the account once it holds collateral, and can never withdraw.
        usdc.mint(account, 1_000e6);
        vm.prank(agent);
        uint256 id = AgentAccount(account).createLimitOrder(_limit(BTC, true, 100e6, 1_000e6, 90_000e18));
        assertEq(engine.getOrder(id).trader, account);
        vm.prank(agent);
        vm.expectRevert(AgentAccount.NotOwner.selector);
        AgentAccount(account).withdraw(IERC20(address(usdc)), agent, 1);
    }

    function test_bySig_whenSomeoneElseCreatedTheAccount() public {
        vm.prank(stranger);
        address account = factory.createAccount(trader);
        Setup memory s = _setup();
        bytes memory signature = _sign(traderKey, s, 0);

        vm.recordLogs();
        assertEq(_relay(s, signature, 0), account);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) {
            assertTrue(logs[i].topics[0] != AgentAccountFactory.AccountCreated.selector, "no second account");
        }
        _assertPolicy(account, agent, s);
        assertEq(factory.nonces(trader), 1);
    }

    function test_bySig_addsAKeyBesideOtherAgents_andRenewsOne() public {
        address account = factory.createAccount(trader);
        Setup memory first = _setup();
        first.agent = makeAddr("first key");
        first.maxLeverage = 5;
        vm.prank(trader);
        AgentAccount(account)
            .setAgentWithBudget(first.agent, first.expiry, first.maxLeverage, first.maxMargin, first.perDay);

        Setup memory s = _setup();
        _relay(s, _sign(traderKey, s, 0), 0);
        _assertPolicy(account, agent, s);
        _assertPolicy(account, first.agent, first);

        // A later signature, with the next nonce, replaces a key's policy: renewal without a transaction.
        Setup memory renewal = _setup();
        renewal.expiry = uint64(block.timestamp + 30 days);
        renewal.maxLeverage = 10;
        renewal.maxMargin = 50e6;
        renewal.perDay = 200e6;
        _relay(renewal, _sign(traderKey, renewal, 1), 0);
        _assertPolicy(account, agent, renewal);
        _assertPolicy(account, first.agent, first);
        assertEq(factory.nonces(trader), 2);
    }

    function test_bySig_smartWalletOwner_throughErc1271() public {
        (address walletKey, uint256 walletPk) = makeAddrAndKey("wallet key");
        OneKeyWallet wallet = new OneKeyWallet(walletKey);
        Setup memory s = _setup();
        s.owner = address(wallet);

        bytes memory wrong = _sign(traderKey, s, 0);
        vm.expectRevert(AgentAccountFactory.InvalidSignature.selector);
        _relay(s, wrong, 0);

        address account = _relay(s, _sign(walletPk, s, 0), 0.01 ether);
        assertEq(account, factory.predictAccount(address(wallet)));
        assertEq(AgentAccount(account).owner(), address(wallet));
        _assertPolicy(account, agent, s);
        assertEq(agent.balance, 0.01 ether);
        assertEq(factory.nonces(address(wallet)), 1);
    }

    function test_bySig_ownerKeyCountsWhenTheOwnerHasCode_eip7702() public {
        // An EOA with an EIP-7702 delegation has code (0xef0100 then the delegate) that need not answer ERC-1271:
        // the signature of its own key still counts. SignatureChecker alone would ask the code and refuse it.
        vm.etch(trader, abi.encodePacked(hex"ef0100", address(0xDE1E6A7E)));
        Setup memory s = _setup();
        bytes memory other = _sign(uint256(keccak256("someone else")), s, 0);
        vm.expectRevert(AgentAccountFactory.InvalidSignature.selector);
        _relay(s, other, 0);

        address account = _relay(s, _sign(traderKey, s, 0), 0);
        _assertPolicy(account, agent, s);
    }

    // ───────────────────────────── Refusals ─────────────────────────────

    function test_bySig_replayReverts_evenAfterTheOwnerRevokesTheKey() public {
        Setup memory s = _setup();
        bytes memory signature = _sign(traderKey, s, 0);
        address account = _relay(s, signature, 0);

        vm.expectRevert(AgentAccountFactory.InvalidSignature.selector);
        _relay(s, signature, 0);

        // The owner revokes the key; the old signature cannot bring it back.
        vm.prank(trader);
        AgentAccount(account).revokeAgent(agent);
        vm.expectRevert(AgentAccountFactory.InvalidSignature.selector);
        _relay(s, signature, 0);
        (uint64 e,,) = AgentAccount(account).agents(agent);
        assertEq(e, 0, "still revoked");
        assertEq(factory.nonces(trader), 1 + factory.NONCE_JUMP(), "the revocation also jumped the nonce");
    }

    function test_bySig_pastTheDeadline_reverts_usableAtTheDeadline() public {
        Setup memory s = _setup();
        bytes memory signature = _sign(traderKey, s, 0);
        vm.warp(s.deadline + 1);
        vm.expectRevert(abi.encodeWithSelector(AgentAccountFactory.SignatureExpired.selector, s.deadline));
        _relay(s, signature, 0);

        Setup memory fresh = _setup();
        bytes memory freshSignature = _sign(traderKey, fresh, 0);
        vm.warp(fresh.deadline);
        _relay(fresh, freshSignature, 0);
        _assertPolicy(factory.accountOf(trader), agent, fresh);
    }

    function test_bySig_wrongSigner_reverts() public {
        Setup memory s = _setup();
        bytes memory good = _sign(traderKey, s, 0);
        (uint8 v, bytes32 r, bytes32 sv) = (uint8(good[64]), bytes32(0), bytes32(0));
        assembly ("memory-safe") {
            r := mload(add(good, 0x20))
            sv := mload(add(good, 0x40))
        }

        bytes[] memory bad = new bytes[](6);
        bad[0] = _sign(uint256(keccak256("not the owner")), s, 0);
        bad[1] = _sign(uint256(keccak256("agent")), s, 0); // the key approving itself
        bad[2] = "";
        bad[3] = hex"c0ffee";
        bad[4] = abi.encodePacked(r, bytes32(SECP256K1_N - uint256(sv)), v == 27 ? uint8(28) : uint8(27)); // high s
        bad[5] = abi.encodePacked(r, sv, v - 27); // v must be 27 or 28, as wallets return it
        assertEq(vm.addr(uint256(keccak256("agent"))), agent);
        for (uint256 i; i < bad.length; ++i) {
            vm.expectRevert(AgentAccountFactory.InvalidSignature.selector);
            _relay(s, bad[i], 0);
        }
        assertEq(factory.nonces(trader), 0);
        assertEq(factory.accountOf(trader), address(0));
        _relay(s, good, 0);
    }

    function test_bySig_changedParameters_otherFactoryOrChain_revert() public {
        Setup memory s = _setup();
        bytes memory signature = _sign(traderKey, s, 0);
        Setup[] memory t = new Setup[](6);
        for (uint256 i; i < t.length; ++i) {
            t[i] = _copy(s);
        }
        t[0].owner = bob;
        t[1].agent = stranger;
        t[2].expiry += 1;
        t[3].maxLeverage += 1;
        t[4].maxMargin += 1;
        t[5].deadline += 1;
        for (uint256 i; i < t.length; ++i) {
            vm.expectRevert(AgentAccountFactory.InvalidSignature.selector);
            _relay(t[i], signature, 0);
        }

        // Signed for another factory: refused here, accepted there.
        AgentAccountFactory other = new AgentAccountFactory(IERC20(address(usdc)), engine);
        bytes memory forOther = _signFor(traderKey, s, 0, address(other), block.chainid);
        vm.expectRevert(AgentAccountFactory.InvalidSignature.selector);
        _relay(s, forOther, 0);
        vm.prank(relayer);
        other.createAccountWithAgentBySig(
            s.owner, s.agent, s.expiry, s.maxLeverage, s.maxMargin, s.perDay, s.deadline, forOther
        );

        // Signed for another chain: refused here, accepted there.
        uint256 chain = vm.getChainId();
        bytes memory forOtherChain = _signFor(traderKey, s, 0, address(factory), chain + 1);
        vm.expectRevert(AgentAccountFactory.InvalidSignature.selector);
        _relay(s, forOtherChain, 0);
        uint256 snapshot = vm.snapshotState();
        vm.chainId(chain + 1);
        _relay(s, forOtherChain, 0);
        _assertPolicy(factory.accountOf(trader), agent, s);
        vm.revertToState(snapshot);
        vm.chainId(chain);

        assertEq(factory.nonces(trader), 0);
        _relay(s, signature, 0);
        assertEq(factory.nonces(trader), 1);
    }

    function test_bySig_refusesWhatSetAgentRefuses_andUsesNoNonce() public {
        Setup[] memory bad = new Setup[](6);
        bytes4[] memory errors = new bytes4[](6);
        for (uint256 i; i < bad.length; ++i) {
            bad[i] = _setup();
            errors[i] = AgentAccount.InvalidPolicy.selector;
        }
        bad[0].agent = trader; // the owner as its own agent
        bad[1].expiry = uint64(block.timestamp);
        bad[2].maxLeverage = 0;
        bad[3].maxMargin = 0;
        bad[4].agent = address(0);
        errors[4] = AgentAccount.ZeroAddress.selector;
        bad[5].perDay = 0; // 0157: a set-up always carries a daily budget
        for (uint256 i; i < bad.length; ++i) {
            bytes memory signature = _sign(traderKey, bad[i], 0);
            vm.expectRevert(errors[i]);
            _relay(bad[i], signature, 0);
        }
        // A key that cannot take the gas sent with it.
        Setup memory refuses = _setup();
        refuses.agent = address(new RefusesGas());
        bytes memory refusesSignature = _sign(traderKey, refuses, 0);
        vm.expectRevert(AgentAccount.GasTopUpFailed.selector);
        _relay(refuses, refusesSignature, 1);

        // Nothing happened: no nonce used, no account; a valid set-up still takes nonce 0.
        assertEq(factory.nonces(trader), 0);
        assertEq(factory.accountOf(trader), address(0));
        Setup memory s = _setup();
        _relay(s, _sign(traderKey, s, 0), 0);
        assertEq(factory.nonces(trader), 1);
    }

    function test_setAgentFromFactory_onlyTheFactoryThatDeployedTheAccount() public {
        address account = factory.createAccount(trader);
        AgentAccountFactory other = new AgentAccountFactory(IERC20(address(usdc)), engine);
        uint64 expiry = uint64(block.timestamp + 1 days);
        address[4] memory callers = [trader, agent, stranger, address(other)];
        for (uint256 i; i < callers.length; ++i) {
            vm.prank(callers[i]);
            vm.expectRevert(AgentAccount.NotFactory.selector);
            AgentAccount(account).setAgentFromFactory(stranger, expiry, 5, 1e6, 1e6);
        }

        // Nor through a batch: multicall keeps the caller, agent or owner.
        vm.prank(trader);
        AgentAccount(account).setAgent(agent, expiry, 10, 100e6);
        bytes[] memory calls = new bytes[](1);
        calls[0] = abi.encodeCall(AgentAccount.setAgentFromFactory, (stranger, expiry, 5, 1e6, 1e6));
        vm.prank(agent);
        vm.expectRevert(AgentAccount.NotFactory.selector);
        AgentAccount(account).multicall(calls);
        vm.prank(trader);
        vm.expectRevert(AgentAccount.NotFactory.selector);
        AgentAccount(account).multicall(calls);

        // The factory may: it does only after checking the owner's signature.
        vm.prank(address(factory));
        AgentAccount(account).setAgentFromFactory(stranger, expiry, 5, 1e6, 1e6);
        (uint64 e,,) = AgentAccount(account).agents(stranger);
        assertEq(e, expiry);
    }

    // ───────────────────────────── Fuzz ─────────────────────────────

    function testFuzz_bySig_anyValidPolicyAndGas(
        uint256 keySeed,
        uint64 expiry,
        uint16 maxLeverage,
        uint128 maxMargin,
        uint256 deadline,
        uint256 gas
    ) public {
        address key = vm.addr(boundPrivateKey(keySeed));
        vm.assume(key != trader);
        Setup memory s = Setup({
            owner: trader,
            agent: key,
            expiry: uint64(bound(expiry, block.timestamp + 1, type(uint64).max)),
            maxLeverage: uint16(bound(maxLeverage, 1, type(uint16).max)),
            maxMargin: uint128(bound(maxMargin, 1, type(uint128).max)),
            perDay: uint128(bound(maxMargin >> 1, 1, type(uint128).max)),
            deadline: bound(deadline, block.timestamp, block.timestamp + 1 hours)
        });
        gas = bound(gas, 0, 5 ether);

        assertEq(
            factory.setupMessage(s.owner, s.agent, s.expiry, s.maxLeverage, s.maxMargin, s.perDay, 0, s.deadline),
            _specMessage(s, 0, address(factory), block.chainid)
        );
        address account = _relay(s, _sign(traderKey, s, 0), gas);
        assertEq(account, factory.predictAccount(trader));
        _assertPolicy(account, key, s);
        assertEq(key.balance, gas);
        assertEq(factory.nonces(trader), 1);
    }

    function testFuzz_bySig_anyChangedParameterReverts(uint8 field, uint256 change) public {
        Setup memory s = _setup();
        bytes memory signature = _sign(traderKey, s, 0);
        Setup memory t = _copy(s);
        field = uint8(bound(field, 0, 6));
        if (field == 0) t.owner = address(uint160(s.owner) ^ uint160(bound(change, 1, type(uint160).max)));
        if (field == 1) t.agent = address(uint160(s.agent) ^ uint160(bound(change, 1, type(uint160).max)));
        if (field == 2) t.expiry = s.expiry ^ uint64(bound(change, 1, type(uint64).max));
        if (field == 3) t.maxLeverage = s.maxLeverage ^ uint16(bound(change, 1, type(uint16).max));
        if (field == 4) t.maxMargin = s.maxMargin ^ uint128(bound(change, 1, type(uint128).max));
        if (field == 5) t.deadline = s.deadline + bound(change, 1, 30 minutes); // still within the hour
        if (field == 6) t.perDay = s.perDay ^ uint128(bound(change, 1, type(uint128).max));
        vm.expectRevert(AgentAccountFactory.InvalidSignature.selector);
        _relay(t, signature, 0);
    }

    // ───────────────────────────── Gas ─────────────────────────────

    /// @dev Gas of each way to set up a key, each sending 0.05 (native USDC) of gas to a new key. Plain
    ///      `forge test` reports execution gas; `forge test --isolate` whole transactions (intrinsic gas and
    ///      calldata included).
    function test_gas_setUpAKey() public {
        Setup memory s = _setup();
        uint256 value = 0.05 ether;

        // The owner's own transaction (the owner needs gas), for comparison.
        address aliceKey = makeAddr("alice key");
        vm.prank(alice);
        factory.createAccountWithAgent{value: value}(aliceKey, s.expiry, s.maxLeverage, s.maxMargin, s.perDay);
        uint256 ownerNew = _lastCallGas();

        // One signature, a new account.
        bytes memory signature = _sign(traderKey, s, 0);
        _relay(s, signature, value);
        uint256 bySigNew = _lastCallGas();

        // One signature, an account that exists: a second key.
        Setup memory second = _setup();
        second.agent = makeAddr("second key");
        signature = _sign(traderKey, second, 1);
        _relay(second, signature, value);
        uint256 bySigExisting = _lastCallGas();

        // The owner approving a key on an existing account, for comparison.
        address account = factory.accountOf(trader);
        address thirdKey = makeAddr("third key");
        vm.deal(trader, 1 ether);
        vm.prank(trader);
        AgentAccount(account).setAgent{value: value}(thirdKey, s.expiry, s.maxLeverage, s.maxMargin);
        uint256 ownerExisting = _lastCallGas();

        console2.log("new account, owner's transaction (createAccountWithAgent):", ownerNew);
        console2.log("new account, one signature (createAccountWithAgentBySig): ", bySigNew);
        console2.log("existing account, owner's transaction (setAgent):         ", ownerExisting);
        console2.log("existing account, one signature (BySig):                  ", bySigExisting);
        // The signature costs the relayer some tens of thousands of gas over the owner's own transaction, most of it
        // the text that shows the wallet the network, the factory, the key, its policy and the deadline (the two
        // addresses' hex the largest part).
        assertLt(bySigNew, ownerNew + 110_000);
        assertLt(bySigExisting, ownerExisting + 110_000);
    }

    // ───────────────────────────── AUD-C-8: short-lived, cancellable, named set-ups ─────────────────────────────

    function test_audC8_aDeadlineMoreThanAnHourAheadIsRefused() public {
        Setup memory s = _setup();
        s.deadline = block.timestamp + 1 hours + 1;
        bytes memory signature = _sign(traderKey, s, 0);
        vm.expectRevert(
            abi.encodeWithSelector(
                AgentAccountFactory.DeadlineTooFar.selector, s.deadline, block.timestamp + factory.MAX_SETUP_WINDOW()
            )
        );
        _relay(s, signature, 0);
        // A second later it is within the window.
        skip(1);
        _relay(s, signature, 0);
    }

    function test_audC8_revokingAKeyCancelsSetUpsSignedAndNotRelayed() public {
        Setup memory s = _setup();
        address account = _relay(s, _sign(traderKey, s, 0), 0);
        // The owner signs a set-up for a second key, then revokes the first before anyone relays it.
        Setup memory second = _setup();
        second.agent = stranger;
        bytes memory pending = _sign(traderKey, second, 1);
        vm.expectEmit(true, false, false, true, address(factory));
        emit AgentAccountFactory.SetupsCancelled(trader, 1 + factory.NONCE_JUMP());
        vm.prank(trader);
        AgentAccount(account).revokeAgent(agent);
        vm.expectRevert(AgentAccountFactory.InvalidSignature.selector);
        _relay(second, pending, 0);
        // A set-up signed ahead for a later nonce is past too.
        bytes memory ahead = _sign(traderKey, second, 2);
        vm.expectRevert(AgentAccountFactory.InvalidSignature.selector);
        _relay(second, ahead, 0);
    }

    function test_audC8_onlyTheOwnerOrItsAccountCancels() public {
        address account = factory.createAccount(trader);
        vm.prank(stranger);
        vm.expectRevert(AgentAccountFactory.NotAllowed.selector);
        factory.cancelSetupsFor(trader);
        vm.prank(trader);
        factory.cancelSetupsFor(trader);
        vm.prank(account);
        factory.cancelSetupsFor(trader);
        assertEq(factory.nonces(trader), 2 * factory.NONCE_JUMP());
    }

    function test_audC8_theCancelNeverBlocksARevocation_butAGasFloorKeepsEstimatesHonest() public {
        // An account whose deployer has no cancelSetupsFor: the revocation goes through all the same.
        vm.prank(stranger);
        AgentAccount odd = new AgentAccount(IERC20(address(usdc)), engine, trader);
        vm.etch(stranger, address(new RefusesGas()).code); // a deployer with code that refuses the call
        vm.prank(trader);
        odd.setAgent(agent, uint64(block.timestamp + 1 days), 10, 100e6);
        vm.prank(trader);
        odd.revokeAgent(agent);
        (uint64 e,,) = odd.agents(agent);
        assertEq(e, 0);

        // Too little gas to try the cancel: refused whole, so the key stays until a properly funded revoke.
        Setup memory s = _setup();
        address account = _relay(s, _sign(traderKey, s, 0), 0);
        vm.prank(trader);
        vm.expectRevert(AgentAccount.InsufficientGas.selector);
        AgentAccount(account).revokeAgent{gas: 50_000}(agent);
        (e,,) = AgentAccount(account).agents(agent);
        assertEq(e, s.expiry, "nothing changed");
    }

    function test_audC8_theMessageNamesTheNetwork() public {
        assertEq(factory.networkName(5042), "Arc mainnet (chain 5042), Live: real USDC");
        assertEq(factory.networkName(5042002), "Arc Testnet (chain 5042002), Practice: test money");
        assertEq(factory.networkName(31337), "a local test chain (chain 31337), Practice: test money");
        assertEq(factory.networkName(1), "chain 1");
        Setup memory s = _setup();
        vm.chainId(5042);
        bytes memory live =
            factory.setupMessage(trader, s.agent, s.expiry, s.maxLeverage, s.maxMargin, s.perDay, 0, s.deadline);
        assertEq(live, _specMessage(s, 0, address(factory), 5042));
        vm.chainId(5042002);
        bytes memory practice =
            factory.setupMessage(trader, s.agent, s.expiry, s.maxLeverage, s.maxMargin, s.perDay, 0, s.deadline);
        assertNotEq(live, practice);
    }
}
