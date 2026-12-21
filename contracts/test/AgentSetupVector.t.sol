// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";
import {AgentAccount, AgentAccountFactory} from "../src/AgentAccount.sol";
import {MockUSDC} from "./mocks/MockUSDC.sol";
import {SetupSpec} from "./SetupSpec.sol";

/// @notice The shared test vectors of the one-signature set-up, `test/fixtures/agent-setup-vectors.json`: the
///         SDK's and the app's message builders are tested against the same file. Each vector's hash, message,
///         EIP-191 digest and signature come from the factory (and the cheatcode signer), and the factory accepts
///         each signature. `messages` adds the factory's message for pseudo-random keys and policies, from the
///         smallest values to the largest, for the builders to match byte for byte. This test fails when the file
///         and the contract disagree; to regenerate the file after changing the message, run
///         `WRITE_SETUP_VECTORS=true forge test --match-contract AgentSetupVectorTest`
///         and update the SDK (`sdk/src/agent-setup.ts`) and the app (`frontend/src/lib/agent-setup.ts`) to match.
contract AgentSetupVectorTest is Test {
    struct Vector {
        string name;
        uint256 ownerKey;
        address agent;
        uint64 expiry;
        uint16 maxLeverage;
        uint128 maxMargin;
        uint128 perDay;
        uint256 nonce;
        uint256 deadline;
    }

    struct Computed {
        bytes32 hash;
        bytes message;
        bytes32 digest;
        bytes signature;
    }

    /// @dev A set-up whose message only is recorded: nothing is signed or relayed, so any values will do.
    struct Case {
        uint256 chainId;
        address owner;
        address agent;
        uint64 expiry;
        uint16 maxLeverage;
        uint128 maxMargin;
        uint128 perDay;
        uint256 nonce;
        uint256 deadline;
    }

    string internal constant FIXTURE = "test/fixtures/agent-setup-vectors.json";
    uint256 internal constant ARC_TESTNET = 5_042_002;
    uint256 internal constant NOW = 1_760_000_000;
    uint256 internal constant VECTORS = 5;
    uint256 internal constant CASES = 24;

    AgentAccountFactory internal factory;

    function setUp() public {
        vm.chainId(ARC_TESTNET);
        vm.warp(NOW);
        // A fixed factory address, so the vectors do not depend on deployment order. Accounts only store the
        // engine, so a stand-in address does.
        address at = makeAddr("dry-powder vector factory");
        deployCodeTo(
            "AgentAccount.sol:AgentAccountFactory", abi.encode(new MockUSDC(), makeAddr("dry-powder engine")), at
        );
        factory = AgentAccountFactory(at);
    }

    /// @dev Throwaway keys from public labels: never fund them. One owner, so each vector takes the next nonce.
    function _vectors() internal returns (Vector[] memory v) {
        uint256 ownerKey = uint256(keccak256("dry-powder vector owner"));
        v = new Vector[](VECTORS);
        v[0] = Vector({
            name: "first key, new account",
            ownerKey: ownerKey,
            agent: makeAddr("dry-powder vector key 1"),
            expiry: uint64(NOW + 7 days),
            maxLeverage: 50,
            maxMargin: 500e6,
            perDay: 1_000e6,
            nonce: 0,
            deadline: NOW + 30 minutes
        });
        v[1] = Vector({
            name: "second key, existing account, largest values",
            ownerKey: ownerKey,
            agent: makeAddr("dry-powder vector key 2"),
            expiry: type(uint64).max,
            maxLeverage: type(uint16).max,
            maxMargin: type(uint128).max,
            perDay: type(uint128).max,
            nonce: 1,
            deadline: NOW + 1 hours
        });
        v[2] = Vector({
            name: "a fraction of a USDC, until a leap day",
            ownerKey: ownerKey,
            agent: makeAddr("dry-powder vector key 3"),
            expiry: 1_835_481_599, // 2028-02-29 23:59:59 UTC
            maxLeverage: 1,
            maxMargin: 1_500_000,
            perDay: 1,
            nonce: 2,
            deadline: NOW + 1 hours
        });
        v[3] = Vector({
            name: "the smallest margin, until the last minute of 9999",
            ownerKey: ownerKey,
            agent: makeAddr("dry-powder vector key 4"),
            expiry: 253_402_300_799, // 9999-12-31 23:59:59 UTC
            maxLeverage: 1000,
            maxMargin: 1,
            perDay: 1_500_000,
            nonce: 3,
            deadline: NOW + 59 minutes
        });
        v[4] = Vector({
            name: "six decimals, a key with leading zeros, until the first five-digit year",
            ownerKey: ownerKey,
            agent: address(0xC0FFEE),
            expiry: 253_402_300_800, // 10000-01-01 00:00:00 UTC
            maxLeverage: 5000,
            maxMargin: 123_456_789,
            perDay: 987_654_321,
            nonce: 4,
            deadline: NOW + 1 minutes
        });
    }

    /// @dev The same pseudo-random set-ups on every run. Each value has a random number of bits, so small and large
    ///      ones come up, and each margin is rounded down to a random power of ten (1 to 10^12), so whole USDC and
    ///      trailing zeros come up; policies stay valid (leverage and margin at least 1).
    function _cases() internal pure returns (Case[] memory c) {
        c = new Case[](CASES);
        for (uint256 i; i < CASES; ++i) {
            uint256 unit = 10 ** (_draw(i, "round", 8) % 13);
            uint256 margin = _draw(i, "maxMargin", 128) / unit * unit;
            uint256[4] memory chains = [uint256(5042), 5042002, 31337, _draw(i, "chainId", 48)];
            c[i] = Case({
                chainId: chains[i % 4],
                owner: address(uint160(_draw(i, "owner", 160))),
                agent: address(uint160(_draw(i, "agent", 160))),
                expiry: uint64(_draw(i, "expiry", 64)),
                maxLeverage: uint16(1 + _draw(i, "maxLeverage", 16) % type(uint16).max),
                maxMargin: uint128(margin == 0 ? unit : margin),
                perDay: uint128(1 + _draw(i, "perDay", 128) % type(uint128).max),
                nonce: _draw(i, "nonce", 256),
                deadline: _draw(i, "deadline", 256)
            });
        }
    }

    /// @dev A pseudo-random number of 1 to `bits` bits.
    function _draw(uint256 i, string memory label, uint256 bits) internal pure returns (uint256) {
        uint256 seed = uint256(keccak256(abi.encode("dry-powder vector case", i, label)));
        uint256 size = 1 + seed % bits;
        return uint256(keccak256(abi.encode(seed))) >> (256 - size);
    }

    function _compute(Vector memory v) internal view returns (Computed memory c) {
        address owner = vm.addr(v.ownerKey);
        c.hash = factory.setupHash(owner, v.agent, v.expiry, v.maxLeverage, v.maxMargin, v.perDay, v.nonce, v.deadline);
        c.message = factory.setupMessage(
            owner, v.agent, v.expiry, v.maxLeverage, v.maxMargin, v.perDay, v.nonce, v.deadline
        );
        c.digest = MessageHashUtils.toEthSignedMessageHash(c.message);
        (uint8 sv, bytes32 r, bytes32 s) = vm.sign(v.ownerKey, c.digest);
        c.signature = abi.encodePacked(r, s, sv);
    }

    /// @dev The factory's message for `c`, on `c`'s chain.
    function _caseMessage(Case memory c) internal returns (bytes memory m) {
        vm.chainId(c.chainId);
        m = factory.setupMessage(
            c.owner, c.agent, c.expiry, c.maxLeverage, c.maxMargin, c.perDay, c.nonce, c.deadline
        );
        vm.chainId(ARC_TESTNET);
    }

    function _caseHash(Case memory c) internal returns (bytes32 h) {
        vm.chainId(c.chainId);
        h = factory.setupHash(c.owner, c.agent, c.expiry, c.maxLeverage, c.maxMargin, c.perDay, c.nonce, c.deadline);
        vm.chainId(ARC_TESTNET);
    }

    function test_setupVectors_matchTheSharedFixture() public {
        Vector[] memory v = _vectors();
        Computed[] memory c = new Computed[](VECTORS);
        for (uint256 i; i < VECTORS; ++i) {
            c[i] = _compute(v[i]);
        }
        Case[] memory cases = _cases();
        bytes[] memory messages = new bytes[](CASES);
        for (uint256 i; i < CASES; ++i) {
            messages[i] = _caseMessage(cases[i]);
        }
        if (vm.envOr("WRITE_SETUP_VECTORS", false)) vm.writeFile(FIXTURE, _json(v, c, cases, messages));

        string memory json = vm.readFile(FIXTURE);
        assertEq(vm.parseJsonBytes32(json, ".typehash"), factory.SETUP_TYPEHASH(), "typehash");
        assertEq(vm.parseJsonString(json, ".text"), SetupSpec.TEXT, "text");
        assertFalse(vm.keyExistsJson(json, string.concat(".vectors[", vm.toString(VECTORS), "]")), "vectors");
        assertFalse(vm.keyExistsJson(json, string.concat(".messages[", vm.toString(CASES), "]")), "messages");
        for (uint256 i; i < VECTORS; ++i) {
            string memory at = string.concat(".vectors[", vm.toString(i), "]");
            address owner = vm.addr(v[i].ownerKey);
            assertEq(vm.parseJsonString(json, string.concat(at, ".name")), v[i].name, "name");
            assertEq(vm.parseJsonUint(json, string.concat(at, ".chainId")), ARC_TESTNET, "chainId");
            assertEq(vm.parseJsonAddress(json, string.concat(at, ".factory")), address(factory), "factory");
            assertEq(vm.parseJsonAddress(json, string.concat(at, ".owner")), owner, "owner");
            assertEq(uint256(vm.parseJsonBytes32(json, string.concat(at, ".ownerKey"))), v[i].ownerKey, "ownerKey");
            assertEq(vm.parseJsonAddress(json, string.concat(at, ".agent")), v[i].agent, "agent");
            assertEq(vm.parseJsonUint(json, string.concat(at, ".expiry")), v[i].expiry, "expiry");
            assertEq(vm.parseJsonUint(json, string.concat(at, ".maxLeverage")), v[i].maxLeverage, "maxLeverage");
            assertEq(vm.parseJsonUint(json, string.concat(at, ".maxMargin")), v[i].maxMargin, "maxMargin");
            assertEq(vm.parseJsonUint(json, string.concat(at, ".perDay")), v[i].perDay, "perDay");
            assertEq(vm.parseJsonUint(json, string.concat(at, ".nonce")), v[i].nonce, "nonce");
            assertEq(vm.parseJsonUint(json, string.concat(at, ".deadline")), v[i].deadline, "deadline");
            assertEq(vm.parseJsonBytes32(json, string.concat(at, ".hash")), c[i].hash, "hash");
            assertEq(vm.parseJsonString(json, string.concat(at, ".message")), string(c[i].message), "message");
            assertEq(vm.parseJsonBytes(json, string.concat(at, ".messageHex")), c[i].message, "messageHex");
            assertEq(vm.parseJsonBytes32(json, string.concat(at, ".digest")), c[i].digest, "digest");
            assertEq(vm.parseJsonBytes(json, string.concat(at, ".signature")), c[i].signature, "signature");
            assertEq(
                c[i].message,
                SetupSpec.message(
                    ARC_TESTNET,
                    address(factory),
                    v[i].agent,
                    v[i].expiry,
                    v[i].maxLeverage,
                    v[i].maxMargin,
                    v[i].perDay,
                    v[i].deadline,
                    c[i].hash
                ),
                "the message as specified"
            );

            // The factory takes the file's signature, in order: the first creates the account, each later one
            // (the next nonce) adds a key to it.
            factory.createAccountWithAgentBySig(
                owner,
                v[i].agent,
                v[i].expiry,
                v[i].maxLeverage,
                v[i].maxMargin,
                v[i].perDay,
                v[i].deadline,
                vm.parseJsonBytes(json, string.concat(at, ".signature"))
            );
            (uint64 expiry, uint16 maxLeverage, uint128 maxMargin) =
                AgentAccount(factory.accountOf(owner)).agents(v[i].agent);
            assertEq(expiry, v[i].expiry);
            assertEq(maxLeverage, v[i].maxLeverage);
            assertEq(maxMargin, v[i].maxMargin);
            assertEq(factory.nonces(owner), i + 1);
        }
        for (uint256 i; i < CASES; ++i) {
            _checkCase(json, i, cases[i], messages[i]);
        }
    }

    function _checkCase(string memory json, uint256 i, Case memory c, bytes memory message) internal {
        string memory at = string.concat(".messages[", vm.toString(i), "]");
        assertEq(vm.parseJsonUint(json, string.concat(at, ".chainId")), c.chainId, "chainId");
        assertEq(vm.parseJsonAddress(json, string.concat(at, ".factory")), address(factory), "factory");
        assertEq(vm.parseJsonAddress(json, string.concat(at, ".owner")), c.owner, "owner");
        assertEq(vm.parseJsonAddress(json, string.concat(at, ".agent")), c.agent, "agent");
        assertEq(vm.parseJsonUint(json, string.concat(at, ".expiry")), c.expiry, "expiry");
        assertEq(vm.parseJsonUint(json, string.concat(at, ".maxLeverage")), c.maxLeverage, "maxLeverage");
        assertEq(vm.parseJsonUint(json, string.concat(at, ".maxMargin")), c.maxMargin, "maxMargin");
        assertEq(vm.parseJsonUint(json, string.concat(at, ".perDay")), c.perDay, "perDay");
        assertEq(vm.parseJsonUint(json, string.concat(at, ".nonce")), c.nonce, "nonce");
        assertEq(vm.parseJsonUint(json, string.concat(at, ".deadline")), c.deadline, "deadline");
        assertEq(vm.parseJsonString(json, string.concat(at, ".message")), string(message), "message");
        bytes32 hash = _caseHash(c);
        assertEq(
            message,
            SetupSpec.message(
                c.chainId,
                address(factory),
                c.agent,
                c.expiry,
                c.maxLeverage,
                c.maxMargin,
                c.perDay,
                c.deadline,
                hash
            ),
            "the message as specified"
        );
    }

    // ───────────────────────────── Writing the file ─────────────────────────────

    function _json(Vector[] memory v, Computed[] memory c, Case[] memory cases, bytes[] memory messages)
        internal
        view
        returns (string memory json)
    {
        json = string.concat(
            "{\n",
            '  "description": "Test vectors for AgentAccountFactory.createAccountWithAgentBySig, generated from the contract by contracts/test/AgentSetupVector.t.sol (WRITE_SETUP_VECTORS=true forge test --match-contract AgentSetupVectorTest). message is the text the owner signs with personal_sign (EIP-191): text, then the network (AgentAccountFactory.networkName of chainId), the factory and the key (lowercase hex), its leverage cap, its margin cap and daily budget in whole USDC (a fraction only when it is not zero, no trailing zeros), its expiry and the signature deadline as UTC minutes (YYYY-MM-DD HH:MM, the year in full after 9999), then the set-up hash (AgentAccountFactory.setupMessage has the layout); messageHex is its bytes, digest the EIP-191 hash of it, signature the owner key\'s signature, which the factory accepts. messages holds the factory\'s message for pseudo-random keys and policies, for other builders to match byte for byte (nothing there is signed). The owner key is a throwaway key from a public label: never fund it.",\n',
            '  "typehash": "',
            vm.toString(factory.SETUP_TYPEHASH()),
            '",\n',
            '  "text": "',
            _escape(SetupSpec.TEXT),
            '",\n',
            '  "vectors": [\n'
        );
        for (uint256 i; i < v.length; ++i) {
            json = string.concat(json, i == 0 ? "" : ",\n", _vectorJson(v[i], c[i]));
        }
        json = string.concat(json, "\n  ],\n", '  "messages": [\n');
        for (uint256 i; i < cases.length; ++i) {
            json = string.concat(json, i == 0 ? "" : ",\n", _caseJson(cases[i], messages[i]));
        }
        json = string.concat(json, "\n  ]\n}\n");
    }

    function _vectorJson(Vector memory v, Computed memory c) internal view returns (string memory) {
        string memory params = string.concat(
            '      "name": "',
            v.name,
            '",\n      "chainId": ',
            vm.toString(ARC_TESTNET),
            ',\n      "factory": "',
            vm.toString(address(factory)),
            '",\n      "owner": "',
            vm.toString(vm.addr(v.ownerKey)),
            '",\n      "ownerKey": "',
            vm.toString(bytes32(v.ownerKey)),
            '",\n      "agent": "',
            vm.toString(v.agent),
            '",\n'
        );
        string memory policy = string.concat(
            '      "expiry": "',
            vm.toString(uint256(v.expiry)),
            '",\n      "maxLeverage": ',
            vm.toString(uint256(v.maxLeverage)),
            ',\n      "maxMargin": "',
            vm.toString(uint256(v.maxMargin)),
            '",\n      "perDay": "',
            vm.toString(uint256(v.perDay)),
            '",\n      "nonce": "',
            vm.toString(v.nonce),
            '",\n      "deadline": "',
            vm.toString(v.deadline),
            '",\n'
        );
        string memory results = string.concat(
            '      "hash": "',
            vm.toString(c.hash),
            '",\n      "message": "',
            _escape(string(c.message)),
            '",\n      "messageHex": "',
            vm.toString(c.message),
            '",\n      "digest": "',
            vm.toString(c.digest),
            '",\n      "signature": "',
            vm.toString(c.signature),
            '"\n'
        );
        return string.concat("    {\n", params, policy, results, "    }");
    }

    function _caseJson(Case memory c, bytes memory message) internal view returns (string memory) {
        string memory params = string.concat(
            '      "chainId": ',
            vm.toString(c.chainId),
            ',\n      "factory": "',
            vm.toString(address(factory)),
            '",\n      "owner": "',
            vm.toString(c.owner),
            '",\n      "agent": "',
            vm.toString(c.agent),
            '",\n'
        );
        string memory policy = string.concat(
            '      "expiry": "',
            vm.toString(uint256(c.expiry)),
            '",\n      "maxLeverage": ',
            vm.toString(uint256(c.maxLeverage)),
            ',\n      "maxMargin": "',
            vm.toString(uint256(c.maxMargin)),
            '",\n      "perDay": "',
            vm.toString(uint256(c.perDay)),
            '",\n      "nonce": "',
            vm.toString(c.nonce),
            '",\n      "deadline": "',
            vm.toString(c.deadline),
            '",\n'
        );
        return string.concat("    {\n", params, policy, '      "message": "', _escape(string(message)), '"\n', "    }");
    }

    /// @dev JSON-escapes the message text: its only character that needs it is the newline.
    function _escape(string memory s) internal pure returns (string memory) {
        return vm.replace(s, "\n", "\\n");
    }
}
