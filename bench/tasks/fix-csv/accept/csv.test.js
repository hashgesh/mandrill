import { test } from "node:test";
import assert from "node:assert/strict";
import { parseCsv } from "../src/csv.js";

test("cases that already worked", () => {
  assert.deepEqual(parseCsv("a,b,c\n1,2,3\n"), [["a", "b", "c"], ["1", "2", "3"]]);
  assert.deepEqual(parseCsv("a,,c"), [["a", "", "c"]]);
  assert.deepEqual(parseCsv(""), []);
});

test("commas inside quotes", () => {
  assert.deepEqual(parseCsv('name,city\n"Doe, Jane","Paris, FR"\n'), [["name", "city"], ["Doe, Jane", "Paris, FR"]]);
});

test("doubled quotes", () => {
  assert.deepEqual(parseCsv('"He said ""hi""",x'), [['He said "hi"', "x"]]);
  assert.deepEqual(parseCsv('""""'), [['"']]);
});

test("CRLF line endings", () => {
  assert.deepEqual(parseCsv("a,b\r\n1,2\r\n"), [["a", "b"], ["1", "2"]]);
  assert.deepEqual(parseCsv('"q, r",s\r\nt,u'), [["q, r", "s"], ["t", "u"]]);
});
