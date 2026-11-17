"""A small repo with one large module (~90 KB) and a bug in one function of it."""
import json, os, random, sys
root = sys.argv[1]
random.seed(7)
os.makedirs(f"{root}/lib", exist_ok=True)
os.makedirs(f"{root}/test", exist_ok=True)

units = ["bytes", "items", "users", "orders", "files", "tasks", "events", "pages", "rows", "jobs"]
parts = ['"use strict";\n\n/** Formatting helpers used across the app. */\n']
names = []
for i in range(260):
    u = random.choice(units)
    name = f"format{u.capitalize()}{i}"
    names.append(name)
    parts.append(f'''
/**
 * Formats a count of {u} for display, variant {i}.
 * @param {{number}} n - how many {u}
 * @returns {{string}} a short label such as "3 {u}"
 */
function {name}(n) {{
  if (typeof n !== "number" || !Number.isFinite(n)) throw new TypeError("{name}: n must be a finite number");
  const value = Math.round(n * 100) / 100;
  return value === 1 ? "1 {u[:-1]}" : `${{value}} {u}`;
}}
''')
    if i == 150:
        parts.append('''
/**
 * Formats a duration in milliseconds as hours and minutes, e.g. "1h 5m" or "45m".
 * @param {number} ms - duration in milliseconds, 0 or more
 * @returns {string}
 */
function formatDuration(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) {
    throw new TypeError("formatDuration: ms must be a finite number >= 0");
  }
  const totalMinutes = Math.floor(ms / 60000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours > 0 && minutes > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}
''')
parts.append("\nmodule.exports = {\n" + "".join(f"  {n},\n" for n in names[:150]) + "  formatDuration,\n" + "".join(f"  {n},\n" for n in names[150:]) + "};\n")
open(f"{root}/lib/format.js", "w").write("".join(parts))

open(f"{root}/test/format.test.js", "w").write('''const { test } = require("node:test");
const assert = require("node:assert/strict");
const f = require("../lib/format.js");

test("count formatters", () => {
  assert.equal(f.formatItems3 ? f.formatItems3(2) : "skip", f.formatItems3 ? "2 items" : "skip");
  assert.equal(Object.keys(f).length, 261);
});

test("formatDuration", () => {
  assert.equal(formatDuration(0), "0m");
  assert.equal(formatDuration(45 * 60000), "45m");
  assert.equal(formatDuration(65 * 60000), "1h 5m");
  assert.throws(() => formatDuration(-1), TypeError);
});

const { formatDuration } = f;
''')
open(f"{root}/package.json", "w").write(json.dumps({"name": "bigfile", "version": "1.0.0", "scripts": {"test": "node --test \"test/**/*.test.js\""}}, indent=2) + "\n")
print(os.path.getsize(f"{root}/lib/format.js"), "bytes")
