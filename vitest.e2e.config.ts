import { defineConfig } from "vitest/config";
import { TAGS } from "./e2eTest/constants.ts";

export default defineConfig({
  test: {
    include: ["e2eTest/**/**.test.ts"],
    setupFiles: ["./e2eTest/setup.ts"],
    tags: Object.values(TAGS).map((name) => ({ name })),
    reporters: ["verbose"],
    // The tests mostly wait on AWS, so every test file runs at once. The macOS runner has three
    // CPUs, and its box sandboxes, installs and dev servers need them: there, three files at a time.
    maxWorkers: process.platform === "darwin" ? 3 : 8,
    // At most three concurrent tests per file. Every job deploys in one region at the same time,
    // and more stacks at once get CloudFormation's "Rate exceeded" past the CDK's retries.
    maxConcurrency: 3,
  },
});
