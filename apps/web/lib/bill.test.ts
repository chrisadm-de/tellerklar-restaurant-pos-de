import assert from "node:assert/strict";
import { test } from "node:test";
import { discountSummary, nextGuestShare, parseMoney, planPayment, splitShares } from "./bill.ts";

test("a blank entry pays the whole balance", () => {
  const p = planPayment({ remaining: 180, entered: null, method: "UPI" });
  assert.deepEqual(p, { valid: true, applied: 180, tendered: undefined, change: 0, balanceAfter: 0, partial: false, clamped: false });
});

test("cash above the balance becomes change", () => {
  const p = planPayment({ remaining: 180, entered: 200, method: "CASH" });
  assert.equal(p.applied, 180);
  assert.equal(p.tendered, 200);
  assert.equal(p.change, 20);
  assert.equal(p.partial, false);
});

test("a smaller amount is a part payment with the rest still due", () => {
  const p = planPayment({ remaining: 180, entered: 100, method: "CASH" });
  assert.equal(p.applied, 100);
  assert.equal(p.balanceAfter, 80);
  assert.equal(p.partial, true);
  assert.equal(p.change, 0);
});

test("card and UPI cannot be over-tendered: capped, and flagged", () => {
  const p = planPayment({ remaining: 100, entered: 150, method: "CARD" });
  assert.equal(p.applied, 100);
  assert.equal(p.change, 0);
  assert.equal(p.clamped, true);
});

test("zero, negative or junk is not recordable while money is owed", () => {
  for (const entered of [0, -5, Number.NaN]) {
    assert.equal(planPayment({ remaining: 100, entered, method: "CASH" }).valid, false);
  }
});

test("a bill already covered (points / gift card) needs no payment", () => {
  const p = planPayment({ remaining: 0, entered: null, method: "CASH" });
  assert.equal(p.valid, true);
  assert.equal(p.partial, false);
});

test("cents survive float arithmetic", () => {
  const p = planPayment({ remaining: 0.3, entered: 0.1, method: "CASH" });
  assert.equal(p.balanceAfter, 0.2);
});

test("discount shows percentage and amount together", () => {
  const f = (n: number) => `Rs ${n.toFixed(2)}`;
  assert.equal(discountSummary(12.5, 25, f, (n) => n.toLocaleString("pt-BR") + "%"), "12,5% (Rs 25.00)");
  assert.equal(discountSummary(10, 20, f), "10% (Rs 20.00)");
  assert.equal(discountSummary(12.5, 25, f), "12.50% (Rs 25.00)");
});

test("money input parsing", () => {
  assert.equal(parseMoney(""), null);
  assert.equal(parseMoney("  "), null);
  assert.equal(parseMoney("12.345"), 12.35);
  assert.ok(Number.isNaN(parseMoney("abc")));
});

test("cash above the bill is change to return: $20 on a $12 bill, 500 on a 300 bill", () => {
  const usd = planPayment({ remaining: 12, entered: 20, method: "CASH" });
  assert.equal(usd.change, 8);
  assert.equal(usd.balanceAfter, 0);
  const inr = planPayment({ remaining: 300, entered: 500, method: "CASH" });
  assert.equal(inr.change, 200);
  assert.equal(inr.tendered, 500);
});

test("equal shares add up to the bill exactly, odd cents going to the last guests", () => {
  assert.deepEqual(splitShares(36.37, 2), [18.18, 18.19]);
  assert.deepEqual(splitShares(10, 3), [3.33, 3.33, 3.34]);
  assert.deepEqual(splitShares(60, 3), [20, 20, 20]);
  const shares = splitShares(0.05, 3);
  assert.equal(Math.round(shares.reduce((a, b) => a + b, 0) * 100), 5);
});

test("the next prefill follows the guests already paid and keeps the odd cent for the last", () => {
  // 36.37 split by two: the first guest is prefilled 18.18, the second 18.19.
  assert.equal(nextGuestShare(36.37, 2, 0, 36.37), 18.18);
  assert.equal(nextGuestShare(36.37, 2, 18.18, 18.19), 18.19);
  assert.equal(nextGuestShare(10, 3, 6.66, 3.34), 3.34);
  // Never suggest more than the balance still due.
  assert.equal(nextGuestShare(60, 3, 0, 20), 20);
});
