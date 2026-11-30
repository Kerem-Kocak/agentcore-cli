import { describe, expect, test } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import z from "zod";
import { E2E_PREFIX, TAGS } from "../constants";
import { CliRunner, parseResult } from "../helpers/run";
import { retry } from "../helpers/retry";
import {
  BOX_CDK,
  BOX_DEPLOYS,
  BOX_DEV_PORTS,
  CREATED_RUNTIME_NAME,
  DeployResponseSchema,
  JsonObjectSchema,
  getSessionId,
  runCommand,
  tearDown,
  withDevPort,
} from "./templates-test-support";
import { TIMEOUT_MS } from "../timeouts";

// The model choices of the interactive create wizard, through the flags that `agentcore create`
// takes for them: for each template the wizard asks a model provider of, each provider, with a
// model ID, an API key (a test value) and, for OpenAICompatible, a base URL. Each test creates the
// project and checks what the wizard's answer must leave in it: the runtime's model provider in
// agentcore.json, the key as a project credential and never in agentcore.json, and the model ID in
// the agent's code. Nothing deploys. Run them with `bun run test:e2e -- --tagsFilter='tui'`.

/** The templates whose create wizard asks for a model provider. */
const MODEL_TEMPLATES = [
  { template: "agent-python-strands" },
  { template: "agent-python-strands-container" },
  { template: "agent-typescript-strands" },
  { template: "a2a-python-strands" },
  { template: "agui-python-strands" },
  { template: "agent-python-strands-box", box: true },
  { template: "agent-python-strands-box-container", box: true },
  { template: "a2a-python-strands-box", box: true },
  { template: "agui-python-strands-box", box: true },
] as const;

/** The providers the wizard offers, and the flags their answer takes. */
const PROVIDERS = [
  { provider: "Bedrock", key: false },
  { provider: "Anthropic", key: true },
  { provider: "OpenAI", key: true },
  { provider: "OpenAICompatible", key: true, apiBase: "https://models.example.com/v1" },
  { provider: "Gemini", key: true },
  { provider: "LiteLLM", key: true },
] as const;

/** Whether a `box` runs from PATH; create checks for it for a CodeZip box template. */
const BOX_ON_PATH = spawnSync("box", ["--version"], { stdio: "ignore" }).status === 0;

const CreatedSchema = z.object({ project: z.object({ path: z.string() }) });

/** Every file under `dir`, for the model ID check, without `.venv` and `node_modules`. */
async function filesUnder(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const nested = await Promise.all(
    entries
      .filter((entry) => entry.name !== ".venv" && entry.name !== "node_modules")
      .map((entry) =>
        entry.isDirectory() ? filesUnder(join(dir, entry.name)) : [join(dir, entry.name)],
      ),
  );
  return nested.flat();
}

describe("create with the model choices of the create wizard", { tags: [TAGS.TUI] }, () => {
  const cli = new CliRunner();
  // The wizard offers LiteLLM only for Python templates, as create's flags allow.
  const cases = MODEL_TEMPLATES.flatMap((t) =>
    PROVIDERS.filter((p) => !(p.provider === "LiteLLM" && t.template.includes("typescript"))).map(
      (p) => ({ ...t, ...p, name: `${t.template} with ${p.provider}` }),
    ),
  );

  test.concurrent.each(cases)("$name", { timeout: TIMEOUT_MS.PROJECT_CREATE }, async (c) => {
    if ("box" in c && c.box && !BOX_ON_PATH) return;
    const parent = await mkdtemp(join(tmpdir(), "agentcore-e2e-tui-"));
    const projectName = `${E2E_PREFIX}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    const modelId = `e2e-model-${c.provider.toLowerCase()}`;
    const secret = `e2e-test-key-${Math.random().toString(36).slice(2, 10)}`;
    const keyFile = join(parent, "key.txt");
    await writeFile(keyFile, secret);
    const created = parseResult(
      CreatedSchema,
      await cli.run(
        [
          "create",
          "--name",
          projectName,
          "--template",
          c.template,
          "--model-provider",
          c.provider,
          "--model-id",
          modelId,
          ...(c.key ? ["--api-key", `file://${keyFile}`] : []),
          ...("apiBase" in c ? ["--api-base", c.apiBase] : []),
          "--skip-install",
          "--skip-git",
          "--json",
        ],
        parent,
      ),
    );
    const root = created.project.path;
    const specText = await readFile(join(root, "agentcore", "agentcore.json"), "utf8");
    const spec = JSON.parse(specText) as {
      runtimes: { modelProvider?: string }[];
      credentials?: unknown[];
    };
    expect(spec.runtimes[0]?.modelProvider).toBe(c.provider);
    expect(specText).not.toContain(secret);
    expect((spec.credentials ?? []).length).toBe(c.key ? 1 : 0);
    const code = await Promise.all(
      (await filesUnder(join(root, "app"))).map((file) => readFile(file, "utf8").catch(() => "")),
    );
    expect(code.some((text) => text.includes(modelId))).toBe(true);
  });
});

// The Box template on each model provider the create wizard offers but Bedrock, which the other
// suites cover, through dev, build, deploy and invoke. CI has no keys for these providers, so each
// project takes a test key, and the test expects the provider's own refusal of it: that shows the
// agent's model call left the box through its egress route, with the key, and reached the provider.
// "blocked by egress control" or no refusal at all fails the test. OpenAICompatible points at the
// OpenAI API, so its refusal is OpenAI's. They need box on PATH and the AGENTCORE_E2E_BOX_CDK opt-in.

/** What a provider answers to a key it does not know, in the words each one uses. */
const INVALID_KEY =
  /invalid[^\n]{0,40}api[ _-]?key|incorrect api key|api key not valid|authentication_?error|invalid_api_key|unauthori[sz]ed|\b401\b/i;

const DEPLOY_PROVIDERS = [
  { provider: "Anthropic" },
  { provider: "OpenAI" },
  { provider: "OpenAICompatible", apiBase: "https://api.openai.com/v1", modelId: "gpt-4o-mini" },
  { provider: "Gemini" },
  { provider: "LiteLLM" },
] as const;

/** Runs `agentcore dev` on the box port, invokes it once, and returns all that both printed. */
async function devInvokeOutput(cli: CliRunner, projectDir: string): Promise<string> {
  const port = BOX_DEV_PORTS.HTTP;
  return withDevPort(port, async () => {
    let output = "";
    let agentPort: number | undefined;
    const dev = cli.start(["dev", "--mode", "headless", "--port", String(port)], projectDir);
    const capture = (chunk: Buffer) => {
      const text = chunk.toString();
      output += text;
      const match = /Agent '([^']+)' is running on port (\d+)\./.exec(output);
      if (match?.[1] === CREATED_RUNTIME_NAME) agentPort = Number(match[2]);
    };
    dev.stdout?.on("data", capture);
    dev.stderr?.on("data", capture);
    try {
      const deadline = Date.now() + TIMEOUT_MS.PROJECT_DEV;
      while (agentPort === undefined) {
        if (dev.exitCode !== null) throw new Error(`agentcore dev exited.\n${output}`);
        if (Date.now() > deadline) throw new Error(`agentcore dev did not start.\n${output}`);
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
      // Dev reports the agent once box's ingress listens, which can be before the agent's own
      // server answers behind it, so the invoke retries while the server cannot be reached.
      const invokeLocal = () =>
        cli.run(
          [
            "invoke",
            "--runtime",
            CREATED_RUNTIME_NAME,
            "--local",
            "--port",
            String(agentPort),
            "--session-id",
            getSessionId("tui-dev"),
            "--payload",
            JSON.stringify({ prompt: "Reply with a short greeting." }),
            "--json",
          ],
          projectDir,
        );
      let invoked = await invokeLocal();
      for (
        let attempt = 1;
        attempt < 20 && /Could not reach local dev server/.test(invoked.stderr);
        attempt++
      ) {
        await new Promise((resolve) => setTimeout(resolve, 3000));
        invoked = await invokeLocal();
      }
      // The agent logs the model's refusal through dev's output a moment after it answers.
      await new Promise((resolve) => setTimeout(resolve, 3000));
      return `${invoked.stdout}\n${invoked.stderr}\n${output}`;
    } finally {
      if (dev.exitCode === null) {
        dev.kill("SIGTERM");
        await new Promise<void>((resolve) => dev.once("close", resolve));
      }
    }
  });
}

describe.skipIf(!BOX_DEPLOYS)(
  "dev, build, deploy, invoke the Box template with each model provider and a test key",
  { tags: [TAGS.TUI] },
  () => {
    const cli = new CliRunner();

    test.concurrent.each(DEPLOY_PROVIDERS)(
      "$provider",
      {
        timeout:
          TIMEOUT_MS.PROJECT_CREATE +
          5 * (TIMEOUT_MS.PROJECT_DEV + TIMEOUT_MS.PROJECT_INVOKE) +
          3 * TIMEOUT_MS.PROJECT_INVOKE +
          2 * TIMEOUT_MS.PROJECT_DEPLOY +
          TIMEOUT_MS.PROJECT_REMOVE,
      },
      async (c) => {
        const parent = await mkdtemp(join(tmpdir(), "agentcore-e2e-tui-"));
        const keyFile = join(parent, "key.txt");
        await writeFile(keyFile, `e2e-invalid-key-${Math.random().toString(36).slice(2, 10)}`);
        const projectName = `${E2E_PREFIX}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
        const created = parseResult(
          CreatedSchema,
          await cli.run(
            [
              "create",
              "--name",
              projectName,
              "--template",
              "agent-python-strands-box",
              "--model-provider",
              c.provider,
              "--api-key",
              `file://${keyFile}`,
              ...("apiBase" in c ? ["--api-base", c.apiBase] : []),
              ...("modelId" in c ? ["--model-id", c.modelId] : []),
              "--skip-git",
              "--json",
            ],
            parent,
          ),
        );
        const projectDir = created.project.path;
        const installed = await runCommand(
          "npm",
          ["install", "--no-audit", "--no-fund", `@aws/agentcore-cdk@${BOX_CDK}`],
          join(projectDir, "agentcore", "cdk"),
        );
        expect(installed.exitCode).toBe(0);

        const dev = await devInvokeOutput(cli, projectDir);
        expect(dev).not.toMatch(/blocked by egress control/);
        expect(dev).toMatch(INVALID_KEY);

        let scenarioCompleted = false;
        try {
          // The key is stored as a credential by the first deploy, so build runs after it.
          const deployment = parseResult(
            DeployResponseSchema,
            await cli.run(["deploy", "--yes", "--json"], projectDir),
          );
          expect(deployment.message).toContain("deployed project");
          parseResult(JsonObjectSchema, await cli.run(["build", "--json"], projectDir));

          await retry(
            async () => {
              const invoked = await cli.run(
                [
                  "invoke",
                  "--runtime",
                  CREATED_RUNTIME_NAME,
                  "--session-id",
                  getSessionId(`tui-${c.provider.toLowerCase()}`),
                  "--payload",
                  JSON.stringify({ prompt: "Reply with a short greeting." }),
                  "--json",
                ],
                projectDir,
              );
              const logs = await cli.run(
                ["logs", "runtime", "--name", CREATED_RUNTIME_NAME, "--since", "30m"],
                projectDir,
              );
              const text = `${invoked.stdout}\n${invoked.stderr}\n${logs.stdout}`;
              expect(text).not.toMatch(/blocked by egress control/);
              expect(text).toMatch(INVALID_KEY);
            },
            3 * TIMEOUT_MS.PROJECT_INVOKE,
            30 * 1000,
          );
          scenarioCompleted = true;
        } finally {
          await tearDown(cli, projectDir, scenarioCompleted);
        }
      },
    );
  },
);
