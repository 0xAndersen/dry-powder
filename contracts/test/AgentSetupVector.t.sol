// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";
import {AgentAccount, AgentAccountFactory} from "../src/AgentAccount.sol";
import {IEngine} from "../src/interfaces/IEngine.sol";
import {MockUSDC} from "./mocks/MockUSDC.sol";

/// @notice The shared test vectors of the one-signature set-up, `test/fixtures/agent-setup-vectors.json`: the
///         SDK's and the app's message builders are tested against the same file. Each vector's hash, message,
///         EIP-191 digest and signature come from the factory (and the cheatcode signer), and the factory accepts
///         each signature. This test fails when the file and the contract disagree; to regenerate the file after
///         changing the message, run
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
        uint256 nonce;
        uint256 deadline;
    }

    struct Computed {
        bytes32 hash;
        bytes message;
        bytes32 digest;
        bytes signature;
    }

    string internal constant FIXTURE = "test/fixtures/agent-setup-vectors.json";
    string internal constant TEXT =
        "Dry Powder\nLet a trading key on this device trade for you. It can never withdraw.\n\nApproval ";
    uint256 internal constant ARC_TESTNET = 5_042_002;
    uint256 internal constant NOW = 1_760_000_000;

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

    /// @dev Throwaway keys from public labels: never fund them.
    function _vectors() internal returns (Vector[2] memory v) {
        uint256 ownerKey = uint256(keccak256("dry-powder vector owner"));
        v[0] = Vector({
            name: "first key, new account",
            ownerKey: ownerKey,
            agent: makeAddr("dry-powder vector key 1"),
            expiry: uint64(NOW + 7 days),
            maxLeverage: 50,
            maxMargin: 500e6,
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
            nonce: 1,
            deadline: type(uint256).max
        });
    }

    function _compute(Vector memory v) internal view returns (Computed memory c) {
        address owner = vm.addr(v.ownerKey);
        c.hash = factory.setupHash(owner, v.agent, v.expiry, v.maxLeverage, v.maxMargin, v.nonce, v.deadline);
        c.message = factory.setupMessage(owner, v.agent, v.expiry, v.maxLeverage, v.maxMargin, v.nonce, v.deadline);
        c.digest = MessageHashUtils.toEthSignedMessageHash(c.message);
        (uint8 sv, bytes32 r, bytes32 s) = vm.sign(v.ownerKey, c.digest);
        c.signature = abi.encodePacked(r, s, sv);
    }

    function test_setupVectors_matchTheSharedFixture() public {
        Vector[2] memory v = _vectors();
        Computed[2] memory c;
        c[0] = _compute(v[0]);
        c[1] = _compute(v[1]);
        if (vm.envOr("WRITE_SETUP_VECTORS", false)) vm.writeFile(FIXTURE, _json(v, c));

        string memory json = vm.readFile(FIXTURE);
        assertEq(vm.parseJsonBytes32(json, ".typehash"), factory.SETUP_TYPEHASH(), "typehash");
        assertEq(vm.parseJsonString(json, ".text"), TEXT, "text");
        for (uint256 i; i < 2; ++i) {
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
            assertEq(vm.parseJsonUint(json, string.concat(at, ".nonce")), v[i].nonce, "nonce");
            assertEq(vm.parseJsonUint(json, string.concat(at, ".deadline")), v[i].deadline, "deadline");
            assertEq(vm.parseJsonBytes32(json, string.concat(at, ".hash")), c[i].hash, "hash");
            assertEq(vm.parseJsonString(json, string.concat(at, ".message")), string(c[i].message), "message");
            assertEq(vm.parseJsonBytes(json, string.concat(at, ".messageHex")), c[i].message, "messageHex");
            assertEq(vm.parseJsonBytes32(json, string.concat(at, ".digest")), c[i].digest, "digest");
            assertEq(vm.parseJsonBytes(json, string.concat(at, ".signature")), c[i].signature, "signature");
            assertEq(c[i].message, bytes(string.concat(TEXT, vm.toString(c[i].hash))), "text, then the hash");

            // The factory takes the file's signature, in order: the first creates the account, the second (nonce
            // 1) adds a key to it.
            factory.createAccountWithAgentBySig(
                owner,
                v[i].agent,
                v[i].expiry,
                v[i].maxLeverage,
                v[i].maxMargin,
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
    }

    // ───────────────────────────── Writing the file ─────────────────────────────

    function _json(Vector[2] memory v, Computed[2] memory c) internal view returns (string memory) {
        return string.concat(
            "{\n",
            '  "description": "Test vectors for AgentAccountFactory.createAccountWithAgentBySig, generated from the contract by contracts/test/AgentSetupVector.t.sol (WRITE_SETUP_VECTORS=true forge test --match-contract AgentSetupVectorTest). message is the text the owner signs with personal_sign (EIP-191), messageHex its bytes, digest the EIP-191 hash of it, signature the owner key\'s signature, which the factory accepts. The owner key is a throwaway key from a public label: never fund it.",\n',
            '  "typehash": "',
            vm.toString(factory.SETUP_TYPEHASH()),
            '",\n',
            '  "text": "',
            _escape(TEXT),
            '",\n',
            '  "vectors": [\n',
            _vectorJson(v[0], c[0]),
            ",\n",
            _vectorJson(v[1], c[1]),
            "\n  ]\n}\n"
        );
    }

    function _vectorJson(Vector memory v, Computed memory c) internal view returns (string memory) {
        string memory params = string.concat(
            '      "name": "',
            v.name,
            '",\n      "chainId": ',
            vm.toString(block.chainid),
            ',\n      "factory": "',
            vm.toString(address(factory)),
            '",\n      "owner": "',
            vm.toString(vm.addr(v.ownerKey)),
            '",\n      "ownerKey": "',
            vm.toString(bytes32(v.ownerKey)),
            '",\n      "agent": "',
            vm.toString(v.agent),
            '",\n      "expiry": "',
            vm.toString(uint256(v.expiry)),
            '",\n      "maxLeverage": ',
            vm.toString(uint256(v.maxLeverage)),
            ',\n      "maxMargin": "',
            vm.toString(uint256(v.maxMargin)),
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
        return string.concat("    {\n", params, results, "    }");
    }

    /// @dev JSON-escapes the message text: its only character that needs it is the newline.
    function _escape(string memory s) internal pure returns (string memory) {
        return vm.replace(s, "\n", "\\n");
    }
}
