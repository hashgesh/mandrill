import path from "node:path";
import { defineConfig } from "vitest/config";

// vitest itself is the root package's. The CLI is read from its source, as no build has put it in app/ yet.
export default defineConfig({
  resolve: { alias: [{ find: /^mandrill-cli\/dist\/(.*)\.js$/, replacement: `${path.resolve(import.meta.dirname, "../src")}/$1.ts` }] },
  test: { include: ["test/**/*.test.ts"] },
});
