import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    // Гейты не должны зависеть от сети, токенов и локального .env.
    clearMocks: true,
    reporters: "default",
  },
});
