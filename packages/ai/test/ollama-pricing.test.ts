import { describe, expect, it } from "vitest";
import { priceFor } from "../src/gateway/pricing";

describe("Ollama pricing", () => {
  it("uses free, zero-cost pricing for local models", () => {
    for (const model of ["qwen3:0.6b", "an-unlisted-local-model"]) {
      const pricing = priceFor("ollama" as never, model);

      expect(pricing.serviceTier).toBe("free");
      expect(pricing.currency).toBe("USD");
      expect(pricing.inputPriceUsdPerMillion).toBe(0);
      expect(pricing.outputPriceUsdPerMillion).toBe(0);
      expect(pricing.cachedInputPriceUsdPerMillion).toBe(0);
      expect(pricing.cacheStorageUsdPerMillionTokenHour).toBe(0);
      expect(pricing.pricingSource).toBe("local-no-charge");
    }
  });
});