import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertConfiguredOllamaUrl,
  createOllamaFetch
} from "../../src/gateway/ollama-transport";
import { assertSafeLlmBaseUrl } from "../../src/rag/safe-url";

/**
 * R2-D5 t18: the OLLAMA transport is the ONLY loopback-capable entry point and
 * it must only ever dial the administrator-configured origin. The global SSRF
 * guard (`assertSafeLlmBaseUrl`) must stay untouched and keep rejecting
 * loopback URLs — see the last test in this file.
 */

const CONFIGURED_BASE = "http://127.0.0.1:11434";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("assertConfiguredOllamaUrl", () => {
  it("allows an endpoint on the configured loopback origin", () => {
    const url = assertConfiguredOllamaUrl("http://127.0.0.1:11434/v1/chat/completions", CONFIGURED_BASE);
    expect(url.origin).toBe("http://127.0.0.1:11434");
    expect(url.pathname).toBe("/v1/chat/completions");
  });

  it("rejects the same host on a different port", () => {
    expect(() =>
      assertConfiguredOllamaUrl("http://127.0.0.1:11500/v1/chat/completions", CONFIGURED_BASE)
    ).toThrowError(expect.objectContaining({ reasonCode: "unsafe_base_url:origin_mismatch" }));
  });

  it("labels transport rejections with the ollama provider", () => {
    let thrown: unknown;
    try {
      assertConfiguredOllamaUrl("http://127.0.0.1:11500/v1/chat/completions", CONFIGURED_BASE);
    } catch (error) {
      thrown = error;
    }
    expect((thrown as { provider?: string } | undefined)?.provider).toBe("ollama");
  });

  it("rejects a different host and external URLs", () => {
    for (const url of [
      "http://localhost:11434/v1/chat/completions",
      "http://[::1]:11434/v1/chat/completions",
      "https://evil.example.com/v1/chat/completions",
      "http://10.0.0.5:11434/v1/chat/completions"
    ]) {
      expect(() => assertConfiguredOllamaUrl(url, CONFIGURED_BASE)).toThrowError(
        expect.objectContaining({ code: "RAG_PROVIDER_UNAVAILABLE" })
      );
    }
  });

  it("rejects userinfo, query strings and fragments", () => {
    for (const url of [
      "http://user:pass@127.0.0.1:11434/v1/chat/completions",
      "http://127.0.0.1:11434/v1/chat/completions?api-key=leak",
      "http://127.0.0.1:11434/v1/chat/completions#frag"
    ]) {
      expect(() => assertConfiguredOllamaUrl(url, CONFIGURED_BASE)).toThrowError(
        expect.objectContaining({ reasonCode: expect.stringContaining("unsafe_base_url:") })
      );
    }
  });

  it("rejects paths that escape the configured base path", () => {
    expect(() =>
      assertConfiguredOllamaUrl("http://127.0.0.1:11434/admin/secret", "http://127.0.0.1:11434/ollama")
    ).toThrowError(expect.objectContaining({ reasonCode: "unsafe_base_url:path_escape" }));
  });
});

describe("createOllamaFetch", () => {
  it("dials the configured origin with redirect: 'error' and passes the request through", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), init: init ?? {} });
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    });

    const ollamaFetch = createOllamaFetch(CONFIGURED_BASE);
    const response = await ollamaFetch("http://127.0.0.1:11434/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "qwen3:0.6b" })
    });

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("http://127.0.0.1:11434/v1/chat/completions");
    expect(calls[0].init.method).toBe("POST");
    expect(calls[0].init.redirect).toBe("error");
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true });
  });

  it("refuses to follow redirects", async () => {
    vi.stubGlobal("fetch", async () => {
      throw new TypeError("fetch failed: redirect: 'error' — network request redirected");
    });

    const ollamaFetch = createOllamaFetch(CONFIGURED_BASE);
    await expect(
      ollamaFetch("http://127.0.0.1:11434/v1/chat/completions", { method: "GET" })
    ).rejects.toThrowError();
  });

  it("rejects responses larger than the 4 MiB cap", async () => {
    vi.stubGlobal("fetch", async () =>
      new Response("x".repeat(4 * 1024 * 1024 + 1), {
        status: 200,
        headers: { "content-length": String(4 * 1024 * 1024 + 1) }
      })
    );

    const ollamaFetch = createOllamaFetch(CONFIGURED_BASE);
    await expect(
      ollamaFetch("http://127.0.0.1:11434/v1/chat/completions", { method: "GET" })
    ).rejects.toThrowError(expect.objectContaining({ reasonCode: "unsafe_base_url:response_too_large" }));
  });

  it("never dials a URL outside the configured origin", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const ollamaFetch = createOllamaFetch(CONFIGURED_BASE);
    await expect(
      ollamaFetch("http://127.0.0.1:11500/v1/chat/completions", { method: "GET" })
    ).rejects.toThrowError();

    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("global SSRF guard is not relaxed", () => {
  it("assertSafeLlmBaseUrl still rejects the loopback OLLAMA URL", () => {
    let thrown: unknown;
    try {
      assertSafeLlmBaseUrl("http://127.0.0.1:11434");
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeTruthy();
    const reasonCode = (thrown as { reasonCode?: string } | undefined)?.reasonCode ?? "";
    expect(reasonCode.startsWith("unsafe_base_url:")).toBe(true);
  });

  it("assertSafeLlmBaseUrl still rejects loopback even with an allowed port", () => {
    expect(() =>
      assertSafeLlmBaseUrl("http://127.0.0.1:11434", { allowedPorts: [11434] })
    ).toThrowError(expect.objectContaining({ reasonCode: expect.stringContaining("unsafe_base_url:") }));
  });
});
