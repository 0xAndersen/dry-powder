// "Try it without a wallet" (practice deployments only): an owner key made in this browser and kept the way the
// trading key is (localStorage), which signs its own one-signature set-up, so a visitor reaches a practice trade with
// no wallet and no prompt. Practice money only. Connecting a wallet later starts that wallet's own account; nothing
// moves over from this one.
import type { Address, Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createLocalStore } from "./storage";

export type PracticeOwner = { chainId: number; factory: Address; address: Address; key: Hex; createdAt: number };

const isAddr = (v: unknown): v is Address => typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v);
const isKey = (v: unknown): v is Hex => typeof v === "string" && /^0x[0-9a-fA-F]{64}$/.test(v);

export const practiceOwners = createLocalStore<PracticeOwner[]>("dp:practice-owners:v1", [], (stored) => {
  if (!Array.isArray(stored)) return null;
  return (stored as Partial<PracticeOwner>[])
    .filter((p): p is PracticeOwner => !!p && isAddr(p.factory) && isAddr(p.address) && isKey(p.key))
    .map((p) => ({ chainId: Number(p.chainId) || 0, factory: p.factory, address: p.address, key: p.key, createdAt: Number(p.createdAt) || 0 }))
    .slice(-10);
});

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** This browser's practice owner for a deployment, if it made one. */
export function findPracticeOwner(list: readonly PracticeOwner[], chainId: number, factory: Address | null): PracticeOwner | null {
  if (!factory) return null;
  return list.find((p) => p.chainId === chainId && same(p.factory, factory)) ?? null;
}

/** The practice owner for a deployment: the one this browser has, else a new one, saved before it signs anything. */
export function practiceOwnerFor(chainId: number, factory: Address): PracticeOwner {
  const found = findPracticeOwner(practiceOwners.get(), chainId, factory);
  if (found) return found;
  const key = generatePrivateKey();
  const owner: PracticeOwner = { chainId, factory, address: privateKeyToAccount(key).address, key, createdAt: Math.floor(Date.now() / 1000) };
  practiceOwners.set((list) => [...list.filter((p) => !(p.chainId === chainId && same(p.factory, factory))), owner]);
  return owner;
}

/** Signs a set-up message as the practice owner: in this page, no prompt. */
export const practiceSigner = (owner: PracticeOwner) => (message: string) => privateKeyToAccount(owner.key).signMessage({ message });
