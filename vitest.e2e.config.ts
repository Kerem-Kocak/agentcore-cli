import { configDefaults, defineConfig } from "vitest/config";
import { TAGS } from "./e2eTest/constants.ts";

/** The suite of non-Box runtime templates, which only deploys: it takes more concurrent tests. */
const RUNTIME_TEMPLATES = "e2eTest/project/runtimeTemplates.test.ts";

export default defineConfig({
  test: {
    setupFiles: ["./e2eTest/setup.ts"],
    tags: Object.values(TAGS).map((name) => ({ name })),
    reporters: ["verbose"],
    // The tests mostly wait on AWS, so every test file runs at once. The macOS runner has three
    // CPUs, and its box sandboxes, installs and dev servers need them: there, four files at a time.
    maxWorkers: process.platform === "darwin" ? 4 : 8,
    // Every job deploys in one region at the same time, and more stacks at once get
    // CloudFormation's "Rate exceeded" past the CDK's retries. So each file runs at most three
    // concurrent tests, except the runtime templates, which run nothing locally but dev and take five.
    projects: [
      {
        extends: true,
        test: { name: "runtime-templates", include: [RUNTIME_TEMPLATES], maxConcurrency: 5 },
      },
      {
        extends: true,
        test: {
          name: "e2e",
          include: ["e2eTest/**/**.test.ts"],
          exclude: [...configDefaults.exclude, RUNTIME_TEMPLATES],
          maxConcurrency: 3,
        },
      },
    ],
  },
});
