import { defineConfig } from "vitest/config";

// vitest itself is the root package's.
export default defineConfig({ test: { include: ["test/**/*.test.ts"] } });
