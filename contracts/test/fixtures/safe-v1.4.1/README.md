# Safe v1.4.1 runtime bytecode (test fixtures)

Deployed (runtime) bytecode of the canonical Safe v1.4.1 contracts, taken from the build artifacts of the npm package
`@safe-global/safe-contracts@1.4.1` (LGPL-3.0-only, © Safe Ecosystem Foundation). Tests and
`scripts/governance-sim.sh` place them at their canonical addresses on a local chain, so the deploy script's Safe
checks run against the real contracts.

| File | Canonical address | keccak256 of the code |
| --- | --- | --- |
| `SafeProxyFactory.runtime.hex` | `0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67` | `0x50c3cdc4074750a7a974204a716c999edd37482f907608d960b2b025ee0b3317` |
| `SafeL2.runtime.hex` | `0x29fcB43b46531BcA003ddC8FCB67FFE91900C762` | `0xb1f926978a0f44a2c0ec8fe822418ae969bd8c3f18d61e5103100339894f81ff` |
| `Safe.runtime.hex` | `0x41675C099F32341bf84BFc5382aF534df5C7461a` | `0x1fe2df852ba3299d6534ef416eefa406e56ced995bca886ab7a553e6d0c5e1c4` |
| `CompatibilityFallbackHandler.runtime.hex` | `0xfd0732Dc9E303f09fCEf3a7388Ad10A83459Ec99` | `0x7c6007a5d711cea8dfd5d91f5940ec29c7f200fe511eb1fc1397b367af3c42f9` |
| `SafeProxy.runtime.hex` | (every Safe made by the factory) | `0xd7d408ebcd99b2b70be43e20253d6d92a8ea8fab29bd3be7f55b10032331fb4c` |

The first four hashes match the `codeHash` that `@safe-global/safe-deployments` (1.37.68) records for the canonical
v1.4.1 deployments, which it lists for Arc Testnet (5042002) and Arc mainnet (5042). The deploy script pins the same
values (`contracts/script/GovernanceHandover.sol`).
