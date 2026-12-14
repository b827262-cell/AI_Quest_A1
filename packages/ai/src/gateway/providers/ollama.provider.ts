import {
  AiGatewayError,
  type AiGenerateRequest,
  type AiGenerateResult,
  type AiProviderId
} from "../ai-types";
import type { GatewayAiProvider } from "../provider.interface";
import { RagApplicationError } from "../../rag/errors";
import {
  assertConfiguredOllamaUrl,
  createOllamaFetch,
  type OllamaFetch
} from "../ollama-transport";

const PUBLIC_PROVIDER_MESSAGE = "AI 服務目前暫時無法使用，請稍後再試。";
const HEALTH_TIMEOUT_MS = 2000;

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 409 || status === 429 || status >= 500;
}

function failureKindForStatus(status: number): "provider_timeout" | "provider_rate_limit" | "provider_server_error" | "unknown" {
  if (status === 408) return "provider_timeout";
  if (status === 429) return "provider_rate_limit";
  if (status >= 500) return "provider_server_error";
  return "unknown";
}

function tokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

function toGatewayError(err: unknown, signal: AbortSignal | undefined): AiGatewayError {
  if (err instanceof AiGatewayError) return err;
  if (err instanceof RagApplicationError) {
    return new AiGatewayError("AI_PROVIDER_UNAVAILABLE", PUBLIC_PROVIDER_MESSAGE, {
      cause: err,
      internalMessage: `ollama transport rejected request: ${err.reasonCode ?? err.code}`,
      failedProvider: "ollama",
      retryable: false,
      failureKind: "unknown"
    });
  }
  const clientAborted = signal?.aborted === true;
  return new AiGatewayError("AI_PROVIDER_UNAVAILABLE", PUBLIC_PROVIDER_MESSAGE, {
    cause: err,
    internalMessage: clientAborted ? "ollama request aborted by caller" : "ollama request failed",
    failedProvider: "ollama",
    retryable: !clientAborted,
    failureKind: clientAborted ? "client_abort" : "provider_timeout"
  });
}

export type OllamaHealthResult = {
  available: boolean;
  models: string[];
  latencyMs: number;
};

/**
 * Health probe for a locally hosted OLLAMA instance: GET `<base>/api/tags`
 * with a 2 second timeout. Never throws — an offline or malformed upstream
 * simply reports `available: false` so status lights degrade gracefully.
 */
export async function checkOllamaHealth(
  baseUrl: string,
  options?: { fetchImpl?: OllamaFetch; timeoutMs?: number }
): Promise<OllamaHealthResult> {
  const startedAt = Date.now();
  const trimmed = baseUrl.replace(/\/$/, "");
  const endpoint = `${trimmed}/api/tags`;
  const fetchImpl = options?.fetchImpl ?? createOllamaFetch(trimmed);
  const timeoutMs = options?.timeoutMs ?? HEALTH_TIMEOUT_MS;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    assertConfiguredOllamaUrl(endpoint, trimmed);
    const res = await fetchImpl(endpoint, { method: "GET", signal: controller.signal });
    if (!res.ok) {
      await res.text().catch(() => undefined);
      return { available: false, models: [], latencyMs: Date.now() - startedAt };
    }
    const data = (await res.json()) as { models?: Array<{ name?: unknown }> };
    const models = Array.isArray(data?.models)
      ? data.models
          .map((entry) => entry?.name)
          .filter((name): name is string => typeof name === "string")
      : [];
    return { available: true, models, latencyMs: Date.now() - startedAt };
  } catch {
    return { available: false, models: [], latencyMs: Date.now() - startedAt };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * OLLAMA provider speaking the OpenAI-compatible `/v1/chat/completions`
 * surface (R2-D5). No API key is required — availability is governed solely
 * by whether `OLLAMA_BASE_URL` is configured.
 *
 * Loopback/private endpoints are allowed here and ONLY here, through the
 * dedicated `ollama-transport` module which pins every request to the
 * administrator-configured origin. The shared SSRF guard
 * (`assertSafeLlmBaseUrl`) is deliberately not used and remains unchanged.
 */
export class OllamaGatewayProvider implements GatewayAiProvider {
  readonly providerId: AiProviderId = "ollama";
  readonly defaultModel: string;
  private readonly baseUrl: string | undefined;
  private readonly fetchImpl: OllamaFetch | undefined;
  private readonly requestTimeoutMs: number;

  constructor(options?: {
    baseUrl?: string;
    model?: string;
    /** Injectable transport for tests; defaults to the pinned OLLAMA fetch. */
    fetchImpl?: OllamaFetch;
    /** Per-request timeout in milliseconds. Default 30000. */
    requestTimeoutMs?: number;
  }) {
    this.baseUrl = options?.baseUrl;
    this.defaultModel = options?.model ?? "qwen3:0.6b";
    this.fetchImpl = options?.fetchImpl;
    this.requestTimeoutMs = options?.requestTimeoutMs ?? 30000;
  }

  async isAvailable(): Promise<boolean> {
    return Boolean(this.baseUrl);
  }

  async health(): Promise<OllamaHealthResult> {
    if (!this.baseUrl) return { available: false, models: [], latencyMs: 0 };
    return checkOllamaHealth(this.baseUrl, { fetchImpl: this.fetchImpl });
  }

  async generate(request: AiGenerateRequest): Promise<AiGenerateResult> {
    if (!this.baseUrl) {
      throw new AiGatewayError(
        "AI_PROVIDER_UNAVAILABLE",
        PUBLIC_PROVIDER_MESSAGE,
        {
          internalMessage: "ollama provider has no configured base URL",
          failedProvider: "ollama",
          retryable: false
        }
      );
    }
    const startedAt = Date.now();
    const model = request.model ?? this.defaultModel;
    const messages: Array<{ role: string; content: string }> = [];
    if (request.systemPrompt) messages.push({ role: "system", content: request.systemPrompt });
    messages.push({ role: "user", content: request.prompt });

    const trimmedBase = this.baseUrl.replace(/\/$/, "");
    const endpoint = `${trimmedBase}/v1/chat/completions`;
    // Fail closed before any request: the endpoint must stay on the
    // configured origin and base path (no userinfo/query/hash).
    assertConfiguredOllamaUrl(endpoint, trimmedBase);
    const fetchImpl = this.fetchImpl ?? createOllamaFetch(trimmedBase);

    // Merge the per-request timeout with the gateway-owned cancellation
    // signal so either can abort the upstream call.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs);
    const onCallerAbort = () => controller.abort(request.signal?.reason);
    request.signal?.addEventListener("abort", onCallerAbort, { once: true });

    let res: Response;
    try {
      res = await fetchImpl(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model,
          messages,
          temperature: request.temperature ?? 0.4,
          max_tokens: request.maxOutputTokens
        }),
        signal: controller.signal
      });
    } catch (err) {
      throw toGatewayError(err, request.signal);
    } finally {
      clearTimeout(timer);
      request.signal?.removeEventListener("abort", onCallerAbort);
    }

    if (!res.ok) {
      // Consume but never persist/return the upstream body.
      await res.text().catch(() => undefined);
      throw new AiGatewayError("AI_PROVIDER_UNAVAILABLE", PUBLIC_PROVIDER_MESSAGE, {
        internalMessage: `provider HTTP ${res.status}`,
        failedProvider: this.providerId,
        retryable: isRetryableStatus(res.status),
        upstreamStatus: res.status,
        failureKind: failureKindForStatus(res.status)
      });
    }

    let data: {
      choices?: Array<{ message?: { content?: string }; finish_reason?: string }>;
      usage?: {
        prompt_tokens?: unknown;
        completion_tokens?: unknown;
        total_tokens?: unknown;
      };
    };
    try {
      data = (await res.json()) as typeof data;
    } catch (err) {
      throw new AiGatewayError("AI_PROVIDER_UNAVAILABLE", PUBLIC_PROVIDER_MESSAGE, {
        cause: err,
        internalMessage: "provider returned invalid JSON",
        failedProvider: this.providerId,
        retryable: false,
        failureKind: "stream_format"
      });
    }
    const answer = typeof data?.choices?.[0]?.message?.content === "string"
      ? data.choices[0].message.content.trim()
      : "";

    const inputTokens = tokenCount(data.usage?.prompt_tokens);
    const outputTokens = tokenCount(data.usage?.completion_tokens);
    const totalTokens = tokenCount(data.usage?.total_tokens);

    const hasProviderUsage = totalTokens !== undefined;
    return {
      provider: this.providerId,
      model,
      answer,
      inputTokens,
      outputTokens,
      totalTokens,
      usageSource: hasProviderUsage ? "provider_response" : "system_estimated",
      latencyMs: Date.now() - startedAt,
      finishReason: data.choices?.[0]?.finish_reason,
      diagnostics: {
        provider: this.providerId,
        model,
        transport: "json",
        promptTokens: inputTokens,
        completionTokens: outputTokens,
        configuredMaxOutputTokens: request.maxOutputTokens,
        finishReason: data.choices?.[0]?.finish_reason ?? null,
        requestDurationMs: Date.now() - startedAt,
        streamEndedNormally: true,
        lastChunk: null
      }
    };
  }
}
