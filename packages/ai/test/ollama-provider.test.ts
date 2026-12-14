import { afterEach, describe, expect, it, vi } from "vitest";
import { OllamaGatewayProvider, checkOllamaHealth } from "../src/gateway/providers/ollama.provider";
import type { OllamaFetch } from "../src/gateway/ollama-transport";
import { AiGatewayError } from "../src/gateway/ai-types";

const BASE = "http://127.0.0.1:11434";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" }
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("OllamaGatewayProvider", () => {
  it("maps a successful OpenAI-compatible response (answer, usage, finishReason)", async () => {
    const fetchMock: OllamaFetch = vi.fn(async (url, init) => {
      expect(url).toBe(`${BASE}/v1/chat/completions`);
      expect(init.method).toBe("POST");
      // Ollama needs no API key: no Authorization header is ever sent.
      expect(init.headers?.Authorization).toBeUndefined();
      const body = JSON.parse(String(init.body)) as {
        model: string;
        messages: Array<{ role: string; content: string }>;
        temperature: number;
        max_tokens: number;
      };
      expect(body.model).toBe("qwen3:0.6b");
      expect(body.messages).toEqual([{ role: "user", content: "hi" }]);
      expect(body.temperature).toBe(0.4);
      expect(body.max_tokens).toBe(64);
      return jsonResponse({
        choices: [{ message: { content: "  本地回答  " }, finish_reason: "stop" }],
        usage: { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 }
      });
    });
    const provider = new OllamaGatewayProvider({ baseUrl: BASE, fetchImpl: fetchMock });
    const result = await provider.generate({ requestId: "r1", prompt: "hi", maxOutputTokens: 64 });
    expect(result).toMatchObject({
      provider: "ollama",
      model: "qwen3:0.6b",
      answer: "本地回答",
      inputTokens: 5,
      outputTokens: 7,
      totalTokens: 12,
      usageSource: "provider_response",
      finishReason: "stop"
    });
    expect(result.diagnostics?.transport).toBe("json");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("is available with only a base URL configured (no API key required)", async () => {
    const provider = new OllamaGatewayProvider({ baseUrl: BASE });
    expect(await provider.isAvailable()).toBe(true);
  });

  it("reports unavailable and throws AI_PROVIDER_UNAVAILABLE when baseUrl is unset", async () => {
    const provider = new OllamaGatewayProvider({});
    expect(await provider.isAvailable()).toBe(false);
    await expect(provider.generate({ requestId: "r2", prompt: "hi" })).rejects.toMatchObject({
      code: "AI_PROVIDER_UNAVAILABLE",
      failedProvider: "ollama",
      retryable: false
    });
    await expect(
      provider.generate({ requestId: "r2", prompt: "hi" })
    ).rejects.toBeInstanceOf(AiGatewayError);
  });

  it("classifies non-2xx responses and timeouts as AI_PROVIDER_UNAVAILABLE with correct retryable", async () => {
    const serverError = new OllamaGatewayProvider({
      baseUrl: BASE,
      fetchImpl: async () => new Response("boom", { status: 503 })
    });
    await expect(serverError.generate({ requestId: "r3", prompt: "hi" })).rejects.toMatchObject({
      code: "AI_PROVIDER_UNAVAILABLE",
      failedProvider: "ollama",
      retryable: true,
      upstreamStatus: 503
    });

    const clientError = new OllamaGatewayProvider({
      baseUrl: BASE,
      fetchImpl: async () => new Response("bad", { status: 400 })
    });
    await expect(clientError.generate({ requestId: "r4", prompt: "hi" })).rejects.toMatchObject({
      code: "AI_PROVIDER_UNAVAILABLE",
      retryable: false,
      upstreamStatus: 400
    });

    // A fetch that never resolves on its own: the provider's own timeout
    // (AbortController) must abort it and classify as retryable timeout.
    const hangingFetch: OllamaFetch = (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener("abort", () =>
          reject(new DOMException("The operation was aborted.", "AbortError"))
        );
      });
    const slow = new OllamaGatewayProvider({
      baseUrl: BASE,
      fetchImpl: hangingFetch,
      requestTimeoutMs: 30
    });
    await expect(slow.generate({ requestId: "r5", prompt: "hi" })).rejects.toMatchObject({
      code: "AI_PROVIDER_UNAVAILABLE",
      failedProvider: "ollama",
      retryable: true,
      failureKind: "provider_timeout"
    });
  });

  it("health() reports online models and degrades to unavailable when offline", async () => {
    // health() goes through the real ollama transport (global fetch), so the
    // global is stubbed here rather than injecting fetchImpl.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({ models: [{ name: "qwen3:0.6b" }, { name: "llama3.2:1b" }] })
      )
    );
    const online = new OllamaGatewayProvider({ baseUrl: BASE });
    const health = await online.health();
    expect(health.available).toBe(true);
    expect(health.models).toEqual(["qwen3:0.6b", "llama3.2:1b"]);
    expect(health.latencyMs).toBeGreaterThanOrEqual(0);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("connection refused");
      })
    );
    const offline = new OllamaGatewayProvider({ baseUrl: BASE });
    const dead = await offline.health();
    expect(dead).toMatchObject({ available: false, models: [] });

    // No base URL at all: unavailable without any I/O.
    const unconfigured = new OllamaGatewayProvider({});
    expect(await unconfigured.health()).toMatchObject({ available: false, models: [] });
  });

  it("checkOllamaHealth accepts an injected fetch and a custom timeout", async () => {
    const fetchImpl: OllamaFetch = async (url, init) => {
      expect(url).toBe(`${BASE}/api/tags`);
      expect(init.method).toBe("GET");
      return jsonResponse({ models: [{ name: "qwen3:0.6b" }] });
    };
    const health = await checkOllamaHealth(BASE, { fetchImpl, timeoutMs: 500 });
    expect(health).toMatchObject({ available: true, models: ["qwen3:0.6b"] });

    const failing: OllamaFetch = async () => new Response("nope", { status: 500 });
    const bad = await checkOllamaHealth(BASE, { fetchImpl: failing });
    expect(bad).toMatchObject({ available: false, models: [] });
  });
});
