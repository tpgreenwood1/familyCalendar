import { defineConfig } from "vitest/config";
import path from "node:path";

// Live-API tests (lib/assistant/*.integration.test.ts) -- excluded from `npm test`.
export default defineConfig({
  test: { environment: "node", include: ["**/*.integration.test.ts"], exclude: ["node_modules/**", ".next/**"], testTimeout: 60_000 },
  resolve: { alias: { "@": path.resolve(__dirname, ".") } },
});
