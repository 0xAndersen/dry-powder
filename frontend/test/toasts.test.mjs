// The toast store (src/lib/toasts.ts): which toast the lane shows, how many are kept, and pausing while one is read.
// Run from frontend/ with: node --test test/toasts.test.mjs
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { toast, toastStore, topToast } from "../src/lib/toasts.ts";

const clear = () => {
  for (const t of toastStore.get()) toastStore.dismiss(t.id);
};

test("the lane shows the most serious toast, then the newest", () => {
  const t = (id, tone) => ({ id, tone, title: String(id), expires: 0 });
  assert.equal(topToast([]), null);
  assert.equal(topToast([t(1, "ok"), t(2, "ok")]).id, 2);
  assert.equal(topToast([t(1, "error"), t(2, "ok"), t(3, "info")]).id, 1);
  assert.equal(topToast([t(1, "warn"), t(2, "error"), t(3, "warn")]).id, 2);
  assert.equal(topToast([t(1, "info"), t(2, "ok")]).id, 2);
});

test("five are kept, the oldest go first, and each leaves after its time", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  try {
    clear();
    for (let i = 0; i < 7; i += 1) toast("ok", `t${i}`, undefined, 1_000 + i);
    assert.deepEqual(toastStore.get().map((t) => t.title), ["t2", "t3", "t4", "t5", "t6"]);
    mock.timers.tick(1_004);
    assert.deepEqual(toastStore.get().map((t) => t.title), ["t5", "t6"]);
    mock.timers.tick(10);
    assert.equal(toastStore.get().length, 0);
  } finally {
    mock.timers.reset();
  }
});

test("a toast held (focused, or opened to read) stays, and gets its remaining time back after", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 2_000_000 });
  try {
    clear();
    toast("warn", "read me", "a long message", 5_000);
    const id = toastStore.get()[0].id;
    mock.timers.tick(3_000);
    toastStore.hold(id, true);
    mock.timers.tick(60_000);
    assert.equal(toastStore.get().length, 1, "it stays while held");
    toastStore.hold(id, false);
    mock.timers.tick(1_999);
    assert.equal(toastStore.get().length, 1, "2 s were left when it was held");
    mock.timers.tick(2);
    assert.equal(toastStore.get().length, 0);
    // Holding a toast already gone does nothing.
    toastStore.hold(id, true);
    toastStore.hold(id, false);
    assert.equal(toastStore.get().length, 0);
  } finally {
    mock.timers.reset();
  }
});
