# Mainnet values to confirm

Values the mainnet deploy depends on that this repository cannot verify by itself. The owner confirms each against
its official source before the mainnet run, and ticks it here in the same commit as any change.

## Governance (G6, records 0200 and 0201)

- [ ] **Pyth Core on Arc mainnet (5042) is `0x8250f4aF4B972684F7b336503E2D6dFeDeB1487a`.** `Deploy.s.sol` refuses any
      other `PYTH_ADDRESS` on chain 5042 (`ARC_PYTH_CORE`). Confirm on Pyth's official contract-address list. This
      branch's base carries no other copy of it (no `config/risk-params.json` here), so the constant is the one place
      to change if it differs.
- [ ] **Native USDC on Arc mainnet is `0x3600000000000000000000000000000000000000`** (docs/ARC_NOTES.md). The deploy
      requires `USDC_ADDRESS` explicitly off test chains.
- [ ] **Safe v1.4.1 is deployed canonically on Arc mainnet**: factory `0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67`,
      SafeL2 `0x29fcB43b46531BcA003ddC8FCB67FFE91900C762`, Safe `0x41675C099F32341bf84BFc5382aF534df5C7461a`, fallback
      handler `0xfd0732Dc9E303f09fCEf3a7388Ad10A83459Ec99`. `@safe-global/safe-deployments` 1.37.68 lists them for
      5042; the deploy checks their code hashes and refuses to run without them.
- [ ] **The Safe's owners (`SAFE_OWNERS`, at least 3) and threshold (`SAFE_THRESHOLD`, at least 2).** Decide who holds
      the keys, on which devices, and that no one person controls two of them. The deploy creates the Safe from these
      (or accepts the same clean Safe if it already exists) at a fixed address; check that address in the dry run.
- [ ] **SafeL2 or Safe** (`SAFE_SINGLETON`, default SafeL2, record 0201). SafeL2 emits an event per transaction, which
      Safe's tools and monitoring index; keep the default unless there is a reason not to.
- [ ] **The keeper key (`KEEPER_ADDRESS`)**, the engine's guardian: a key separate from the deployer (the deploy
      refuses the deployer) and from the Safe owners. It can only cap leverage, for an hour at a time.
- [ ] **The 48 h delay** (`TIMELOCK_DELAY` = 172,800 s). Every owner change, including lifting the breaker, waits this
      long. Changing it later is itself a 48 h operation.
- [ ] **Who watches the timelock.** Every proposal emits `CallScheduled` 48 h before it can run. Name who reads them,
      and who can get the Safe to `cancel` one in time.
- [ ] **The deployer key holds no funds or roles after the run.** The script checks the roles; move any USDC left for
      gas out of it.
