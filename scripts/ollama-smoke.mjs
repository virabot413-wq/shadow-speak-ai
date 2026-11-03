#!/usr/bin/env node
// scripts/ollama-smoke.mjs
//
// Standalone smoke test for the ShadowSpeak AI dev server's Ollama (local)
// provider integration. Exercises two endpoints and verifies their contracts:
//
//   1) GET  /api/ollama/models      -> { ok, count, models: string[] }
//   2) POST /api/predict-responses  -> { responses: [{id,text,tag}], providerUsed, modelUsed }
//
// Uses ONLY Node.js built-ins (global fetch + AbortController). No npm deps,
// no imports of other repo files.
//
// Exit codes:
//   0  all checks pass, OR the dev server is not reachable
//   1  at least one check failed (or a request timed out / unexpected error)

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const PORT = process.env.PORT || "3001";
const OLLAMA_HOST = process.env.OLLAMA_HOST || "http://localhost:11434";
const BASE_URL = `http://localhost:${PORT}`;
const TIMEOUT_MS = 120_000; // 120s per request

// A typed error lets the top level distinguish "server not reachable" (exit 0,
// graceful) from a genuine test failure (exit 1).
class SmokeError extends Error {
  constructor(kind, url, detail = "") {
    super(detail ? `${kind} ${url} — ${detail}` : `${kind} ${url}`);
    this.name = "SmokeError";
    this.kind = kind; // "UNREACHABLE" | "TIMEOUT"
    this.url = url;
    this.detail = detail;
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// fetch() with a 120s AbortController timeout. Network failures abort the
// request; we re-throw as a SmokeError so the caller knows how to react.
async function fetchWithTimeout(url, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (err) {
    const aborted = controller.signal.aborted || err?.name === "AbortError";
    if (aborted) {
      throw new SmokeError("TIMEOUT", url, `exceeded ${TIMEOUT_MS / 1000}s`);
    }
    const detail =
      err?.cause?.code || err?.cause?.message || err?.code || err?.message || "connection failed";
    throw new SmokeError("UNREACHABLE", url, detail);
  } finally {
    clearTimeout(timer);
  }
}

async function readJson(res) {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Step 1 — list locally-available Ollama models
// ---------------------------------------------------------------------------

async function step1ListModels() {
  const url = `${BASE_URL}/api/ollama/models`;
  console.log("\n── Step 1: list Ollama models");
  console.log(`GET ${url}`);

  const res = await fetchWithTimeout(url);
  const body = await readJson(res);
  if (body === null) {
    console.log(`FAIL: HTTP ${res.status} — response body was not valid JSON`);
    return { pass: false, models: [] };
  }

  const is200 = res.status === 200;
  const isOk = body.ok === true;
  const modelsIsArray = Array.isArray(body.models);
  const pass = is200 && isOk && modelsIsArray;

  console.log(
    `${pass ? "PASS" : "FAIL"} — HTTP ${res.status}, ok=${body.ok}, ` +
      `models=${modelsIsArray ? `array[${body.models.length}]` : "not-an-array"}`,
  );

  const models = modelsIsArray ? body.models : [];
  if (models.length === 0) {
    console.log("  (Ollama reported 0 available models)");
  } else {
    models.forEach((name, i) => console.log(`  [${i}] ${name}`));
  }

  return { pass, models };
}

// ---------------------------------------------------------------------------
// Step 2 — generate response predictions via the local Ollama provider
// ---------------------------------------------------------------------------

async function step2PredictResponses(firstModel) {
  const url = `${BASE_URL}/api/predict-responses`;
  console.log("\n── Step 2: generate response predictions (provider=ollama)");
  console.log(`POST ${url}`);

  const body = {
    transcript: "Do you want pizza or pasta tonight?",
    userProfile: { name: "Tester", tone: "Warm", language: "English" },
    count: 4,
    aiModelConfig: {
      provider: "ollama",
      modelId: firstModel, // first model name from step 1 (may be undefined)
      ollamaBaseUrl: OLLAMA_HOST, // the OLLAMA_HOST env value
    },
  };

  const modelLabel = firstModel || "(none — server default)";
  console.log(
    `  request: count=4, provider=ollama, modelId=${modelLabel}, ollamaBaseUrl=${OLLAMA_HOST}`,
  );

  const res = await fetchWithTimeout(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  console.log(`  HTTP ${res.status}`);
  const parsed = await readJson(res);
  if (parsed === null) {
    console.log(`FAIL: HTTP ${res.status} — response body was not valid JSON`);
    return false;
  }

  const isOllama = parsed.providerUsed === "ollama";
  const isArray = Array.isArray(parsed.responses);
  const isLen4 = isArray && parsed.responses.length === 4;
  const pass = isOllama && isArray && isLen4;

  console.log(
    `${pass ? "PASS" : "FAIL"} — providerUsed=${JSON.stringify(parsed.providerUsed)}, ` +
      `responses=${isArray ? `array[${parsed.responses.length}]` : "not-an-array"}, ` +
      `modelUsed=${parsed.modelUsed ?? "?"}`,
  );

  if (isArray && parsed.responses.length > 0) {
    parsed.responses.forEach((r, i) =>
      console.log(`  [${i}] ${r?.text ?? "(no text)"}${r?.tag ? `  <${r.tag}>` : ""}`),
    );
  }

  return pass;
}

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

async function main() {
  console.log(`[smoke] base=${BASE_URL}  PORT=${PORT}  OLLAMA_HOST=${OLLAMA_HOST}  timeout=${TIMEOUT_MS / 1000}s`);

  const s1 = await step1ListModels();
  const s2 = await step2PredictResponses(s1.models[0]);
  return s1.pass && s2;
}

main()
  .then((allPass) => {
    console.log(`\n${allPass ? "=== SMOKE OK ===" : "=== SMOKE FAIL ==="}`);
    process.exit(allPass ? 0 : 1);
  })
  .catch((err) => {
    if (err instanceof SmokeError && err.kind === "UNREACHABLE") {
      console.error(
        `\nSERVER UNREACHABLE: could not reach ${err.url}` +
          (err.detail ? ` (${err.detail})` : ""),
      );
      process.exit(0); // graceful: a stopped dev server is not a test failure
    }
    if (err instanceof SmokeError && err.kind === "TIMEOUT") {
      console.error(`\nREQUEST TIMED OUT: ${err.url} — exceeded ${TIMEOUT_MS / 1000}s`);
      process.exit(1);
    }
    console.error("\nUnexpected error:", err);
    process.exit(1);
  });
