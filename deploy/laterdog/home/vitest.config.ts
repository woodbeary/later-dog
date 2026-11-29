import { join } from "node:path";
import { defineConfig } from "vitest/config";

const SAVE_ENGINE = join(import.meta.dirname, "..", "home-save", "target", "release", "laterdog-save");
const SAVING_TESTS = ["test/sync.test.ts", "test/restore-points.test.ts", "test/restore-engine.test.ts", "test/restore-until-done.test.ts"];

export default defineConfig({
  test: {
    environment: "node",
    globalSetup: ["test/restore-engine-setup.ts"],
    projects: [
      { extends: true, test: { name: "home", include: ["test/**/*.test.ts"] } },
      { extends: true, test: { name: "home, saved by the Rust saver", include: SAVING_TESTS, env: { LATERDOG_SAVE_ENGINE: process.env.LATERDOG_SAVE_ENGINE_BINARY || SAVE_ENGINE } } },
    ],
  },
});
