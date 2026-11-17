import { test } from "node:test";
import assert from "node:assert/strict";
import { slugify, capitalize } from "../src/strings.js";

test("slugify basics", () => {
  assert.equal(slugify("Hello, World!"), "hello-world");
  assert.equal(slugify("---a---b---"), "a-b");
  assert.equal(slugify("Version 2.0 release"), "version-2-0-release");
  assert.equal(slugify(""), "");
  assert.equal(slugify("!!!"), "");
});

test("slugify Turkish letters", () => {
  assert.equal(slugify("  Çok Güzel Şey  "), "cok-guzel-sey");
  assert.equal(slugify("İstanbul'da 2 gün"), "istanbul-da-2-gun");
  assert.equal(slugify("ĞÜŞİÖÇ ğüşıöç"), "gusioc-gusioc");
});

test("slugify rejects non-strings", () => {
  assert.throws(() => slugify(42), TypeError);
  assert.throws(() => slugify(null), TypeError);
});

test("existing behavior kept", () => {
  assert.equal(capitalize("hi"), "Hi");
});
