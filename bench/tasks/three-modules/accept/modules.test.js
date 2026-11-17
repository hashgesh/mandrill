import { test } from "node:test";
import assert from "node:assert/strict";
import { clamp } from "../src/numbers.js";
import { isLeapYear } from "../src/dates.js";
import * as api from "../src/index.js";

test("clamp", () => {
  assert.equal(clamp(5, 0, 10), 5);
  assert.equal(clamp(-3, 0, 10), 0);
  assert.equal(clamp(42, 0, 10), 10);
  assert.equal(clamp(7, 7, 7), 7);
  assert.throws(() => clamp("5", 0, 10), TypeError);
  assert.throws(() => clamp(NaN, 0, 10), TypeError);
  assert.throws(() => clamp(1, 0, Infinity), TypeError);
  assert.throws(() => clamp(1, 10, 0), RangeError);
});

test("isLeapYear", () => {
  assert.equal(isLeapYear(2024), true);
  assert.equal(isLeapYear(2023), false);
  assert.equal(isLeapYear(1900), false);
  assert.equal(isLeapYear(2000), true);
  assert.throws(() => isLeapYear(2024.5), TypeError);
  assert.throws(() => isLeapYear("2024"), TypeError);
});

test("index re-exports everything", () => {
  for (const name of ["capitalize", "clamp", "isLeapYear"]) assert.equal(typeof api[name], "function", name);
});
