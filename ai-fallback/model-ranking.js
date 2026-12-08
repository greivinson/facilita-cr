import { callGoogleAI } from "./providers/google.js";
import { callGroq } from "./providers/groq.js";
import { callOpenRouter } from "./providers/openrouter.js";

const CALLS = { google: callGoogleAI, groq: callGroq, openrouter: callOpenRouter };
const KEY_NAMES = { google: "GEMINI_API_KEY", groq: "GROQ_API_KEY", openrouter: "OPENROUTER_API_KEY" };
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function testProviderModels(result, {
  keys,
  fetchImpl = fetch,
  sleep = pause,
  now = () => performance.now(),
  timestamp = () => new Date().toISOString(),
  maxCandidates = 12,
  rateLimitPauseMs = 5000,
} = {}) {
  const tested = [];
  const passed = [];
  if (result.status !== "success") return { tested, models: passed };

  const candidates = result.models
    .filter((model) => model.is_free === 1)
    .sort((a, b) => a.model_id.localeCompare(b.model_id));

  for (const model of candidates.slice(0, maxCandidates)) {
    if (passed.length === 5) break;
    if (tested.length) await sleep(1000);
    const started = now();
    try {
      await CALLS[result.provider]("Responde solo: OK", "", keys[KEY_NAMES[result.provider]], [model.model_id], {
        fetchImpl,
        maxAttempts: 1,
        maxOutputTokens: 16,
        timeoutMs: 10000,
        onModelFailure: async () => {},
      });
      const latency = Math.max(0, Math.round(now() - started));
      const testedAt = timestamp();
      passed.push({ ...model, functional_latency_ms: latency, functional_tested_at: testedAt });
      tested.push({ model_id: model.model_id, status: "passed", latency_ms: latency, tested_at: testedAt });
    } catch (error) {
      const status = Number(error.status) || null;
      tested.push({
        model_id: model.model_id,
        status: "failed",
        http_status: status,
        error_code: error.code || error.name || "probe_error",
        error_message: error.message,
        tested_at: timestamp(),
      });
      // Solo la autenticación o el saldo invalidan el proveedor completo.
      if (status === 401 || status === 402 || status === 403) break;
      // Un 429 es por modelo/ventana: se espera y se sigue con el siguiente candidato.
      if (status === 429) await sleep(rateLimitPauseMs);
    }
  }
  passed.sort((a, b) =>
    a.functional_latency_ms - b.functional_latency_ms || a.model_id.localeCompare(b.model_id)
  );
  return { tested, models: passed.map((model, index) => ({ ...model, priority_rank: index + 1 })) };
}
