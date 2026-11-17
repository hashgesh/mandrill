import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { getUser, fetchUser } from "../src/api/users.js";
import { profileCard } from "../src/services/profile.js";
import { monthlyPrice } from "../src/services/billing.js";
import { syncAll } from "../src/jobs/sync.js";
import { show } from "../src/cli/show.js";

function files(dir) {
  return readdirSync(dir).flatMap((f) => {
    const p = path.join(dir, f);
    return statSync(p).isDirectory() ? files(p) : [p];
  });
}

test("getUser works and fetchUser delegates", () => {
  assert.equal(getUser(1).name, "Ada");
  assert.deepEqual(fetchUser(2), getUser(2));
  assert.throws(() => getUser(99));
});

test("callers still work", () => {
  assert.equal(profileCard(1), "Ada (pro)");
  assert.equal(monthlyPrice(1), 20);
  assert.deepEqual(syncAll([2, 1]), ["Linus", "Ada"]);
  assert.equal(JSON.parse(show(1)).id, 1);
});

test("nothing in the repository uses fetchUser any more", () => {
  const offenders = [...files("src"), ...files("test")]
    .filter((f) => !f.endsWith(path.join("api", "users.js")))
    .filter((f) => /\bfetchUser\b/.test(readFileSync(f, "utf8")));
  assert.deepEqual(offenders, []);
});
