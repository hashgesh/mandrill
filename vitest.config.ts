import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // bench/tasks holds fixture projects with their own node:test files; they are not ours to run.
    include: ["test/**/*.test.ts"],
    // Worktrees go to $XDG_CACHE_HOME, sessions and allowed commands to $XDG_STATE_HOME; keep the tests' out of the real ones.
    // The user's config is read by every loadConfig, so each file gets a $XDG_CONFIG_HOME of its own.
    setupFiles: ["test/setup.ts"],
    env: { XDG_CACHE_HOME: mkdtempSync(path.join(tmpdir(), "mandrill-test-cache-")), XDG_STATE_HOME: mkdtempSync(path.join(tmpdir(), "mandrill-test-state-")) },
  },
});
