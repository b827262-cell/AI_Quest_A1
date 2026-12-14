import { describe, expect, it } from "vitest";
import { DEFAULT_ROUTER_CONFIG, routePrompt } from "../src/gateway/ai-router";
import type { AiProviderId } from "../src/gateway/ai-types";
import { buildProviderRegistry, loadGatewayConfig } from "../src/gateway/gateway-config";

// R2-D5 t1b integration checks (contract §6). These cover the wiring between
// env config -> registry -> router only; provider behaviour itself is covered
// by ollama-provider.test.ts and the transport rules by ollama-transport.test.ts.

const EXISTING_PROVIDER_IDS: AiProviderId[] = ["mock", "gemini", "openai", "kimi", "qwen", "zai"];

describe("R2-D5 ollama integration: registry availability", () => {
  it("without OLLAMA_BASE_URL the ollama provider is registered but unavailable, and existing providers are unchanged", async () => {
    const config = loadGatewayConfig({ NODE_ENV: "test" });
    expect(config.ollama.baseUrl).toBeUndefined();
    expect(config.ollama.model).toBe("qwen3:0.6b");

    const registry = buildProviderRegistry(config);

    for (const id of EXISTING_PROVIDER_IDS) {
      expect(registry.has(id), `registry keeps existing provider ${id}`).toBe(true);
    }
    expect(registry.has("ollama")).toBe(true);

    const ollama = registry.get("ollama")!;
    expect(ollama.providerId).toBe("ollama");
    expect(ollama.defaultModel).toBe("qwen3:0.6b");
    await expect(ollama.isAvailable()).resolves.toBe(false);

    // Existing availability semantics must not move: mock stays available and
    // key-less cloud providers stay unavailable.
    await expect(registry.get("mock")!.isAvailable()).resolves.toBe(true);
    await expect(registry.get("gemini")!.isAvailable()).resolves.toBe(false);
    await expect(registry.get("openai")!.isAvailable()).resolves.toBe(false);
    await expect(registry.get("kimi")!.isAvailable()).resolves.toBe(false);
    await expect(registry.get("qwen")!.isAvailable()).resolves.toBe(false);
    await expect(registry.get("zai")!.isAvailable()).resolves.toBe(false);

    // Default provider selection is untouched when nothing is configured.
    expect(config.defaultProvider).toBe("mock");
    expect(config.routerProvider).toBe("mock");
  });

  it("with OLLAMA_BASE_URL set the ollama provider becomes available without any API key", async () => {
    const config = loadGatewayConfig({
      NODE_ENV: "test",
      OLLAMA_BASE_URL: "http://127.0.0.1:11434"
    });
    expect(config.ollama.baseUrl).toBe("http://127.0.0.1:11434");
    expect(config.ollama.model).toBe("qwen3:0.6b");

    const registry = buildProviderRegistry(config);
    await expect(registry.get("ollama")!.isAvailable()).resolves.toBe(true);
  });
});

describe("R2-D5 ollama integration: env provider selection", () => {
  it("AI_DEFAULT_PROVIDER=ollama and AI_ROUTER_PROVIDER=ollama resolve to ollama", () => {
    const config = loadGatewayConfig({
      NODE_ENV: "test",
      AI_DEFAULT_PROVIDER: "ollama",
      AI_ROUTER_PROVIDER: "ollama",
      OLLAMA_BASE_URL: "http://127.0.0.1:11434"
    });
    expect(config.defaultProvider).toBe("ollama");
    expect(config.routerProvider).toBe("ollama");
  });

  it("without env overrides the defaults remain mock", () => {
    const config = loadGatewayConfig({ NODE_ENV: "test" });
    expect(config.defaultProvider).toBe("mock");
    expect(config.routerProvider).toBe("mock");
  });

  it("OLLAMA_MODEL overrides the default model", async () => {
    const config = loadGatewayConfig({
      NODE_ENV: "test",
      OLLAMA_BASE_URL: "http://127.0.0.1:11434",
      OLLAMA_MODEL: "llama3.2:3b"
    });
    expect(config.ollama.model).toBe("llama3.2:3b");
    const registry = buildProviderRegistry(config);
    expect(registry.get("ollama")!.defaultModel).toBe("llama3.2:3b");
  });
});

describe("R2-D5 ollama integration: router zero-regression", () => {
  it("registry contains ollama but no router rule, default, or backstop references it", () => {
    const registry = buildProviderRegistry(loadGatewayConfig({ NODE_ENV: "test" }));
    expect(registry.has("ollama")).toBe(true);

    const ruleProviders: AiProviderId[] = [];
    for (const rule of DEFAULT_ROUTER_CONFIG.rules) {
      ruleProviders.push(rule.preferredProvider, ...rule.fallbackProviders);
    }
    expect(ruleProviders).not.toContain("ollama");
    expect(DEFAULT_ROUTER_CONFIG.defaultPreferred).not.toBe("ollama");
    expect(DEFAULT_ROUTER_CONFIG.defaultFallbacks).not.toContain("ollama");
    expect(DEFAULT_ROUTER_CONFIG.backstopProvider).not.toBe("ollama");
    expect(DEFAULT_ROUTER_CONFIG.backstopProvider).toBe("mock");
  });

  it("even when ollama is listed as available, routePrompt never picks it without an explicit override", () => {
    const available: AiProviderId[] = ["mock", "gemini", "openai", "kimi", "qwen", "zai", "ollama"];
    const prompts = [
      "請幫我解這題方程式 x^2 + 1 = 0，並計算積分",
      "幫我寫一段 javascript 程式碼",
      "請幫我整理這段歷史的重點摘要",
      "請解釋這個概念是什麼意思",
      "說明光合作用的化學原理"
    ];
    for (const prompt of prompts) {
      const decision = routePrompt(prompt, { availableProviderIds: available });
      expect(decision.preferredProvider, `prompt: ${prompt}`).not.toBe("ollama");
      expect(decision.fallbackProviders, `prompt: ${prompt}`).not.toContain("ollama");
    }
  });
});
