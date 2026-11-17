import { test } from "node:test";
import assert from "node:assert/strict";
import { fetchUser } from "../src/api/users.js";
import { profileCard } from "../src/services/profile.js";
import { monthlyPrice } from "../src/services/billing.js";

test("services", () => {
  assert.equal(fetchUser(1).name, "Ada");
  assert.equal(profileCard(1), "Ada (pro)");
  assert.equal(monthlyPrice(2), 0);
});
