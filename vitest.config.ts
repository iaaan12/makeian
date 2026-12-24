import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts", "web/src/**/*.test.ts", "web/src/**/*.test.tsx"],
    testTimeout: 10_000,
  },
});
