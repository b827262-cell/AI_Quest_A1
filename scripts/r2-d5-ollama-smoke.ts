/**
 * R2-D5 t1b: independent local-Ollama smoke (backup / experiment / verification).
 *
 * Direct checks (always run):
 *   1. GET  <base>/api/tags                  — server online + configured model present
 *   2. POST <base>/v1/chat/completions       — OpenAI-compatible chat answer
 *
 * Optional gateway check (--gateway / --with-gateway, or env
 * R2_D5_OLLAMA_SMOKE_GATEWAY=1, or AI_DEFAULT_PROVIDER=ollama):
 *   loads the gateway config + registry from packages/ai with
 *   OLLAMA_BASE_URL / OLLAMA_MODEL / AI_DEFAULT_PROVIDER=ollama forced, then
 *   runs one AiGateway request with mock fallback disabled so a silent mock
 *   answer can never masquerade as an ollama answer. If the registry has no
 *   ollama provider yet (t17/t15 not landed), this step reports BLOCKED.
 *
 * Env overrides:
 *   OLLAMA_BASE_URL  (default http://127.0.0.1:11434)
 *   OLLAMA_MODEL     (default qwen3:0.6b)
 *   OLLAMA_SMOKE_PROMPT / OLLAMA_SMOKE_TIMEOUT_MS (defaults "Reply with only: OK" / 120000)
 *
 * Run (from repo root):
 *   node --import ./apps/AI-adm-D1/node_modules/tsx/dist/loader.mjs scripts/r2-d5-ollama-smoke.ts
 *   node --import ./apps/AI-adm-D1/node_modules/tsx/dist/loader.mjs scripts/r2-d5-ollama-smoke.ts --gateway
 *
 * Exit codes: 0 = all executed checks PASS, 2 = no FAIL but gateway BLOCKED
 * (provider not landed yet), 1 = at least one FAIL.
 */

type CheckState = "PASS" | "FAIL" | "BLOCKED" | "SKIP";
type Check = { name: string; state: CheckState; detail?: string };

const checks: Check[] = [];

function record(name: string, state: CheckState, detail?: string): void {
  checks.push({ name, state, detail });
  const suffix = detail ? ` — ${detail}` : "";
  console.log(`[${state}] ${name}${suffix}`);
}

const baseUrl = (process.env.OLLAMA_BASE_URL || "http://127.0.0.1:11434").replace(/\/+$/, "");
const model = process.env.OLLAMA_MODEL || "qwen3:0.6b";
const prompt = process.env.OLLAMA_SMOKE_PROMPT || "Reply with only: OK";
const chatTimeoutMs = Number(process.env.OLLAMA_SMOKE_TIMEOUT_MS || 120000);
const argv = process.argv.slice(2);
const gatewayRequested =
  argv.includes("--gateway") ||
  argv.includes("--with-gateway") ||
  process.env.R2_D5_OLLAMA_SMOKE_GATEWAY === "1" ||
  (process.env.AI_DEFAULT_PROVIDER || "").toLowerCase() === "ollama";

function preview(text: string, max = 200): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number
): Promise<{ response: Response; text: string; latencyMs: number }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const started = Date.now();
  try {
    const response = await fetch(url, { ...init, signal: controller.signal });
    const text = await response.text();
    return { response, text, latencyMs: Date.now() - started };
  } finally {
    clearTimeout(timer);
  }
}

function errorDetail(err: unknown): string {
  if (err instanceof Error) return err.name === "AbortError" ? "timeout/aborted" : err.message;
  return String(err);
}

async function checkTags(): Promise<boolean> {
  const started = Date.now();
  try {
    const { response, text } = await fetchWithTimeout(`${baseUrl}/api/tags`, { method: "GET" }, 5000);
    if (!response.ok) {
      record("GET /api/tags", "FAIL", `status=${response.status} body=${preview(text, 120)}`);
      return false;
    }
    const parsed = JSON.parse(text) as { models?: Array<{ name?: string }> };
    const names = (parsed.models ?? []).map((m) => m.name ?? "").filter(Boolean);
    const latencyMs = Date.now() - started;
    if (names.includes(model)) {
      record("GET /api/tags", "PASS", `models=[${names.join(", ")}] latencyMs=${latencyMs}`);
      return true;
    }
    record("GET /api/tags", "FAIL", `model "${model}" not in tags; models=[${names.join(", ")}]`);
    return false;
  } catch (err) {
    record("GET /api/tags", "FAIL", `${errorDetail(err)} (baseUrl=${baseUrl})`);
    return false;
  }
}

async function checkChatCompletions(): Promise<boolean> {
  const started = Date.now();
  try {
    const { response, text } = await fetchWithTimeout(
      `${baseUrl}/v1/chat/completions`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model,
          messages: [{ role: "user", content: prompt }],
          temperature: 0,
          max_tokens: 512,
          stream: false
        })
      },
      chatTimeoutMs
    );
    const latencyMs = Date.now() - started;
    if (!response.ok) {
      record("POST /v1/chat/completions", "FAIL", `status=${response.status} body=${preview(text, 200)}`);
      return false;
    }
    const parsed = JSON.parse(text) as {
      choices?: Array<{ message?: { content?: string }; finish_reason?: string }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
    };
    const content = parsed.choices?.[0]?.message?.content ?? "";
    const usage = parsed.usage;
    const usageDetail = usage
      ? ` prompt=${usage.prompt_tokens ?? "?"} completion=${usage.completion_tokens ?? "?"} total=${usage.total_tokens ?? "?"}`
      : "";
    if (content.trim().length === 0) {
      record(
        "POST /v1/chat/completions",
        "FAIL",
        `empty content finish=${parsed.choices?.[0]?.finish_reason ?? "?"} latencyMs=${latencyMs}${usageDetail}`
      );
      return false;
    }
    record(
      "POST /v1/chat/completions",
      "PASS",
      `finish=${parsed.choices?.[0]?.finish_reason ?? "?"} latencyMs=${latencyMs}${usageDetail} answer="${preview(content)}"`
    );
    return true;
  } catch (err) {
    record("POST /v1/chat/completions", "FAIL", `${errorDetail(err)} (timeoutMs=${chatTimeoutMs})`);
    return false;
  }
}

type SmokeGatewayModule = {
  loadGatewayConfig?: (env: NodeJS.ProcessEnv) => {
    defaultProvider: string;
    requestTimeoutMs: number;
    maxRetries: number;
    maxInputChars: number;
  };
  buildProviderRegistry?: (config: never) => Map<
    string,
    {
      providerId: string;
      defaultModel: string;
      isAvailable: () => Promise<boolean>;
      health?: () => Promise<{ available: boolean; models: string[]; latencyMs: number }>;
    }
  >;
  AiGateway?: new (config: Record<string, unknown>) => {
    run: (input: Record<string, unknown>) => Promise<{
      result: { provider: string; model: string; answer: string; totalTokens?: number; actualCostMicroUsd?: number };
    }>;
  };
};

async function checkGateway(): Promise<void> {
  if (!gatewayRequested) {
    record("gateway (AI_DEFAULT_PROVIDER=ollama)", "SKIP", "not requested; pass --gateway to enable");
    return;
  }

  let mod: SmokeGatewayModule;
  try {
    mod = (await import("../packages/ai/src/index.ts")) as unknown as SmokeGatewayModule;
  } catch (err) {
    record("gateway import packages/ai", "BLOCKED", `import failed: ${errorDetail(err)}`);
    return;
  }

  if (typeof mod.loadGatewayConfig !== "function" || typeof mod.buildProviderRegistry !== "function" || typeof mod.AiGateway !== "function") {
    record("gateway API (loadGatewayConfig/buildProviderRegistry/AiGateway)", "BLOCKED", "not exported by packages/ai yet");
    return;
  }

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    OLLAMA_BASE_URL: baseUrl,
    OLLAMA_MODEL: model,
    AI_DEFAULT_PROVIDER: "ollama"
  };
  const config = mod.loadGatewayConfig(env);
  if (config.defaultProvider !== "ollama") {
    record("gateway config AI_DEFAULT_PROVIDER=ollama", "FAIL", `parsed defaultProvider=${config.defaultProvider}`);
    return;
  }
  record("gateway config AI_DEFAULT_PROVIDER=ollama", "PASS", "defaultProvider=ollama");

  const registry = mod.buildProviderRegistry(config as never);
  const provider = registry.get("ollama");
  if (!provider) {
    record("gateway registry ollama provider", "BLOCKED", "registry has no ollama provider yet (t17 pending)");
    return;
  }
  record("gateway registry ollama provider", "PASS", `providerId=${provider.providerId} defaultModel=${provider.defaultModel}`);

  const available = await provider.isAvailable();
  record("gateway ollama isAvailable()", available ? "PASS" : "FAIL", `available=${available}`);
  if (!available) return;

  if (typeof provider.health === "function") {
    const health = await provider.health();
    record(
      "gateway ollama health()",
      health.available ? "PASS" : "FAIL",
      `available=${health.available} models=[${health.models.join(", ")}] latencyMs=${health.latencyMs}`
    );
  }

  const gateway = new mod.AiGateway({
    providers: registry,
    forceProvider: "ollama",
    requestTimeoutMs: Math.max(config.requestTimeoutMs, chatTimeoutMs),
    maxRetries: 0,
    maxOutputTokens: 512,
    maxInputChars: config.maxInputChars,
    allowMockFallback: false
  });

  const started = Date.now();
  try {
    const output = await gateway.run({
      requestId: `r2-d5-smoke-${Date.now()}`,
      prompt,
      requestSource: "internal",
      scopeKey: "r2-d5-smoke"
    });
    const result = output.result;
    const ok = result.provider === "ollama" && result.answer.trim().length > 0;
    record(
      "gateway run via AiGateway (mock fallback off)",
      ok ? "PASS" : "FAIL",
      `provider=${result.provider} model=${result.model} totalTokens=${result.totalTokens ?? "?"} costMicroUsd=${result.actualCostMicroUsd ?? "?"} latencyMs=${Date.now() - started} answer="${preview(result.answer)}"`
    );
  } catch (err) {
    record("gateway run via AiGateway (mock fallback off)", "FAIL", errorDetail(err));
  }
}

async function main(): Promise<void> {
  console.log("=== R2-D5 Ollama Smoke (t1b) ===");
  console.log(`baseUrl=${baseUrl} model=${model} gatewayRequested=${gatewayRequested}`);
  console.log(`prompt="${prompt}"`);

  await checkTags();
  await checkChatCompletions();
  await checkGateway();

  const counts = { PASS: 0, FAIL: 0, BLOCKED: 0, SKIP: 0 } as Record<CheckState, number>;
  for (const check of checks) counts[check.state] += 1;
  console.log("");
  console.log(`Summary: ${counts.PASS} PASS, ${counts.FAIL} FAIL, ${counts.BLOCKED} BLOCKED, ${counts.SKIP} SKIP`);
  if (counts.FAIL > 0) {
    console.log("Result: FAIL");
    process.exitCode = 1;
  } else if (counts.BLOCKED > 0) {
    console.log("Result: BLOCKED (direct checks passed; gateway provider not landed yet)");
    process.exitCode = 2;
  } else {
    console.log("Result: PASS");
    process.exitCode = 0;
  }
}

main().catch((err) => {
  console.error(`r2-d5-ollama-smoke crashed: ${errorDetail(err)}`);
  process.exitCode = 1;
});
