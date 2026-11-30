import { describe, expect, test } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import z from "zod";
import { E2E_PREFIX, TAGS } from "../constants";
import { CliRunner, parseResult } from "../helpers/run";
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
