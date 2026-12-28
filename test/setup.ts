import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.XDG_CONFIG_HOME = mkdtempSync(path.join(tmpdir(), "mandrill-test-config-"));
