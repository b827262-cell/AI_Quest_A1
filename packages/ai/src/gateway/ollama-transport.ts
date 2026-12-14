import { RagApplicationError } from "../rag/errors";

/**
 * Transport for the local/self-hosted OLLAMA provider (R2-D5, task t18).
 *
 * The shared pinned transport (`pinnedFetch` + `assertSafeLlmBaseUrl`) is the
 * SSRF boundary for every cloud provider and MUST keep blocking loopback and
 * private addresses. OLLAMA is the single sanctioned exception: it runs on a
 * loopback/private host chosen by the administrator, so it gets its own
 * transport whose only relaxation is "the exact origin the admin configured".
 *
 * Deliberately NOT imported here: `pinnedFetch` and `assertSafeLlmBaseUrl` —
 * both would reject the loopback endpoints OLLAMA legitimately runs on. This
 * module is the only loopback-capable entry point, and it only ever dials the
 * configured origin: request content can never influence the target URL.
 */

/** 4 MiB response cap, mirroring the pinned transport's limit. */
const MAX_OLLAMA_RESPONSE_BYTES = 4 * 1024 * 1024;

export type OllamaFetchInit = {
  method: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
};

export type OllamaFetch = (url: string, init: OllamaFetchInit) => Promise<Response>;

function fail(reasonCode: string): never {
  throw new RagApplicationError({
    code: "RAG_PROVIDER_UNAVAILABLE",
    provider: "ollama",
    failureKind: "unavailable",
    reasonCode: `unsafe_base_url:${reasonCode}`
  });
}

/**
 * Fail-closed validation of an OLLAMA endpoint URL against the
 * administrator-configured base URL.
 *
 * Accepts only a parseable http/https URL that carries no credentials, query
 * or fragment, whose origin is byte-for-byte equal to the configured base
 * URL's origin, and whose pathname stays underneath the base pathname.
 * Anything else throws `RagApplicationError` (RAG_PROVIDER_UNAVAILABLE).
 */
export function assertConfiguredOllamaUrl(url: string | URL, configuredBaseUrl: string): URL {
  const parse = (raw: string, reasonCode: string): URL => {
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      return fail(reasonCode);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return fail("not_http");
    if (parsed.username !== "" || parsed.password !== "") return fail("userinfo");
    if (parsed.search !== "" || parsed.hash !== "") return fail("query_or_fragment");
    return parsed;
  };

  const target = parse(typeof url === "string" ? url : url.toString(), "unparseable");
  const base = parse(configuredBaseUrl, "unparseable_base_url");

  // Origin must match the configured origin exactly (scheme + host + port).
  // No DNS, no wildcard hosts, no sibling ports: a misconfigured or attacked
  // target simply fails closed.
  if (target.origin !== base.origin) return fail("origin_mismatch");

  // Path must stay under the configured base path.
  const basePath = base.pathname.endsWith("/") ? base.pathname : `${base.pathname}/`;
  if (!target.pathname.startsWith(basePath)) return fail("path_escape");

  return target;
}

/**
 * Builds the OLLAMA fetch transport bound to one configured base URL.
 *
 * Every call re-validates the endpoint against the configured origin, then
 * dials it with the global fetch using `redirect: "error"` (redirects are
 * never followed) and enforces a 4 MiB response cap on the body actually
 * received. Everything else is passed through unchanged.
 */
export function createOllamaFetch(configuredBaseUrl: string): OllamaFetch {
  return async (url: string, init: OllamaFetchInit): Promise<Response> => {
    const validated = assertConfiguredOllamaUrl(url, configuredBaseUrl);

    const response = await fetch(validated.toString(), {
      method: init.method,
      headers: init.headers,
      body: init.body,
      signal: init.signal,
      redirect: "error"
    });

    const declaredLength = Number(response.headers.get("content-length"));
    if (Number.isFinite(declaredLength) && declaredLength > MAX_OLLAMA_RESPONSE_BYTES) {
      return fail("response_too_large");
    }

    // Enforce the cap on the body actually received, not only on the declared
    // header (an upstream can lie about content-length). The buffered text is
    // re-wrapped so callers see an ordinary Response.
    const text = await response.text();
    if (new TextEncoder().encode(text).byteLength > MAX_OLLAMA_RESPONSE_BYTES) {
      return fail("response_too_large");
    }

    return new Response(text, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers
    });
  };
}
