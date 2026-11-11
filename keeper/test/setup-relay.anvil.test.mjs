// The set-up relay against the real AgentAccountFactory on a local anvil: a wallet with no gas signs once, the relay
// creates its account, approves the key with its gas and mints the practice dollars; a retry, a front-run, and the
// factory's own errors decoded. The owner signs the factory's own setupMessage, whatever its words. Skipped without
// anvil (Foundry) or contracts/out (`forge build`).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import test from "node:test";
import { createPublicClient, createWalletClient, http, keccak256, parseEther, toHex } from "viem";
import { mnemonicToAccount, privateKeyToAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import { relayFromEnv } from "../src/setup-relay.mjs";

const ANVIL = process.env.ANVIL || `${homedir()}/.foundry/bin/anvil`;
const artifactPath = (file, name) => new URL(`../../contracts/out/${file}/${name}.json`, import.meta.url);
const ready = existsSync(ANVIL) && existsSync(artifactPath("AgentAccount.sol", "AgentAccountFactory")) && existsSync(artifactPath("TestUSDC.sol", "TestUSDC"));
const artifact = (file, name) => JSON.parse(readFileSync(artifactPath(file, name), "utf8"));
const APP = "https://you.github.io";

const freePort = () =>
  new Promise((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

test("against anvil: one signature from a wallet with no gas creates the account, approves the key and funds it", { skip: ready ? false : "needs anvil and contracts/out (forge build)" }, async (t) => {
  const port = await freePort();
  const anvil = spawn(ANVIL, ["--port", String(port), "--chain-id", "31337", "--accounts", "2", "--silent"], { stdio: "ignore" });
  t.after(() => anvil.kill());
  const rpc = `http://127.0.0.1:${port}`;
  const transport = http(rpc, { retryCount: 0 });
  const pub = createPublicClient({ chain: foundry, transport, pollingInterval: 50 });
  for (let i = 0; ; i += 1) {
    try {
      await pub.getBlockNumber();
      break;
    } catch {
      if (i > 100) throw new Error("anvil did not start");
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  // Anvil's well-known development account: local chain only.
  const deployer = createWalletClient({ chain: foundry, transport, account: mnemonicToAccount("test test test test test test test test test test test junk") });
  const deploy = async (file, name, args) => {
    const a = artifact(file, name);
    const hash = await deployer.deployContract({ abi: a.abi, bytecode: a.bytecode.object, args });
    return (await pub.waitForTransactionReceipt({ hash })).contractAddress;
  };
  const usdc = await deploy("TestUSDC.sol", "TestUSDC", []);
  const factory = await deploy("AgentAccount.sol", "AgentAccountFactory", [usdc, deployer.account.address]);
  const factoryAbi = artifact("AgentAccount.sol", "AgentAccountFactory").abi;
  const accountAbi = artifact("AgentAccount.sol", "AgentAccount").abi;
  const usdcAbi = artifact("TestUSDC.sol", "TestUSDC").abi;

  // Throwaway keys from public labels: never fund them anywhere real.
  const relayerKey = keccak256(toHex("dry-powder relay anvil test relayer"));
  const relayer = privateKeyToAccount(relayerKey);
  await pub.waitForTransactionReceipt({ hash: await deployer.sendTransaction({ to: relayer.address, value: parseEther("2") }) });

  const relay = relayFromEnv(
    { RPC_URL: rpc, CHAIN_ID: "31337", AGENT_FACTORY_ADDRESS: factory, USDC_ADDRESS: usdc, COLLATERAL: "test", RELAYER_KEY: relayerKey, ALLOWED_ORIGINS: APP, MIN_FEE_GWEI: "1", RELAY_PER_IP_HOUR: "50", RELAY_RECEIPT_TIMEOUT_MS: "5000" },
    { log: () => undefined },
  );
  const chainNow = async () => Number((await pub.getBlock()).timestamp);
  const sign = async (owner, { agent, expiresIn = 7 * 86_400, deadlineIn = 600, nonce } = {}) => {
    const now = Math.max(await chainNow(), Math.floor(Date.now() / 1000));
    const p = { owner: owner.address, agent, expiry: BigInt(now + expiresIn), maxLeverage: 1000, maxMargin: 10_000_000_000n, deadline: BigInt(now + deadlineIn) };
    const n = nonce ?? (await pub.readContract({ address: factory, abi: factoryAbi, functionName: "nonces", args: [owner.address] }));
    const raw = await pub.readContract({ address: factory, abi: factoryAbi, functionName: "setupMessage", args: [owner.address, agent, p.expiry, p.maxLeverage, p.maxMargin, n, p.deadline] });
    const signature = await owner.signMessage({ message: { raw } });
    return { ...p, expiry: String(p.expiry), maxMargin: String(p.maxMargin), deadline: String(p.deadline), signature };
  };
  const post = async (body) => {
    const res = await relay.handle(new Request("http://relay.test/setup", { method: "POST", headers: { origin: APP, "content-type": "application/json" }, body: JSON.stringify(body) }), { clientIp: "192.0.2.1" });
    return { status: res.status, body: await res.json() };
  };

  const health = await (await relay.handle(new Request("http://relay.test/setup/health"))).json();
  assert.equal(health.ok, true, JSON.stringify(health));
  assert.equal(health.relayer, relayer.address);

  // A new trader: no gas at all.
  const owner = privateKeyToAccount(keccak256(toHex("dry-powder relay anvil test owner")));
  const agent = privateKeyToAccount(keccak256(toHex("dry-powder relay anvil test key"))).address;
  assert.equal(await pub.getBalance({ address: owner.address }), 0n);
  const body = await sign(owner, { agent });
  const r = await post(body);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const account = await pub.readContract({ address: factory, abi: factoryAbi, functionName: "accountOf", args: [owner.address] });
  assert.equal(r.body.account, account);
  const [expiry, maxLeverage, maxMargin] = await pub.readContract({ address: account, abi: accountAbi, functionName: "agents", args: [agent] });
  assert.deepEqual([String(expiry), Number(maxLeverage), String(maxMargin)], [body.expiry, 1000, body.maxMargin]);
  assert.equal(await pub.getBalance({ address: agent }), parseEther("0.02"));
  assert.equal(await pub.readContract({ address: usdc, abi: usdcAbi, functionName: "balanceOf", args: [account] }), 10_000_000_000n);
  assert.equal(await pub.getBalance({ address: owner.address }), 0n, "the trader paid nothing");
  const receipt = await pub.getTransactionReceipt({ hash: r.body.txHash });
  assert.equal(receipt.from.toLowerCase(), relayer.address.toLowerCase());

  // The same request again (a lost answer, a double click): success, nothing sent.
  const sent = await pub.getTransactionCount({ address: relayer.address });
  const again = await post(body);
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal(again.body.alreadyDone, true);
  assert.equal(await pub.getTransactionCount({ address: relayer.address }), sent);

  // Front-run: someone else relays a second key's set-up first, with no gas for it. The relay answers success and
  // sends the key its gas.
  const agent2 = privateKeyToAccount(keccak256(toHex("dry-powder relay anvil test key 2"))).address;
  const body2 = await sign(owner, { agent: agent2 });
  const hash = await deployer.writeContract({ address: factory, abi: factoryAbi, functionName: "createAccountWithAgentBySig", args: [owner.address, agent2, BigInt(body2.expiry), 1000, BigInt(body2.maxMargin), BigInt(body2.deadline), body2.signature] });
  await pub.waitForTransactionReceipt({ hash });
  const front = await post(body2);
  assert.equal(front.status, 200, JSON.stringify(front.body));
  assert.equal(front.body.alreadyDone, true);
  assert.equal(front.body.gas.sent, "0.02");
  assert.equal(await pub.getBalance({ address: agent2 }), parseEther("0.02"));

  // The factory's own checks, decoded. The chain's clock runs 10 minutes ahead of the relay's here, so these pass the
  // relay's own checks and reach the factory: a deadline the chain has passed, then a key expiry it has passed.
  const owner2 = privateKeyToAccount(keccak256(toHex("dry-powder relay anvil test owner 2")));
  const agent3 = privateKeyToAccount(keccak256(toHex("dry-powder relay anvil test key 3"))).address;
  const late = await sign(owner2, { agent: agent3, deadlineIn: 300 });
  const bad = await sign(owner2, { agent: agent3, expiresIn: 300, deadlineIn: 900 });
  await pub.request({ method: "evm_increaseTime", params: [600] });
  await pub.request({ method: "evm_mine", params: [] });
  const expired = await post(late);
  assert.equal(expired.status, 400, JSON.stringify(expired.body));
  assert.equal(expired.body.code, "signature-expired");
  const policy = await post(bad);
  assert.equal(policy.status, 400, JSON.stringify(policy.body));
  assert.equal(policy.body.code, "invalid-policy");
  assert.equal(relay.stats.setups, 1);
});
