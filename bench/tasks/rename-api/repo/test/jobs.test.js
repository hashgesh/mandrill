import { test } from "node:test";
import assert from "node:assert/strict";
import { syncAll } from "../src/jobs/sync.js";
import { show } from "../src/cli/show.js";

test("jobs and cli", () => {
  assert.deepEqual(syncAll([1, 2]), ["Ada", "Linus"]);
  assert.equal(JSON.parse(show(2)).name, "Linus");
});
