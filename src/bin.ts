#!/usr/bin/env node
import module from "node:module";
import { homedir } from "node:os";
import path from "node:path";

// Node keeps what it compiled, so that every later start, and each turn is one, need not do it again. It has to be on
// before the rest is loaded, so that comes after.
try {
  module.enableCompileCache?.(path.join(process.env.XDG_CACHE_HOME || path.join(homedir(), ".cache"), "mandrill", "compiled"));
} catch {
  // Slower, no more than that.
}
await import("./cli.js");
