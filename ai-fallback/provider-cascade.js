import { selectInferenceFreeTextModels } from "../shared/model-catalog.js";
import { callDeepSeek, deepSeekModelId } from "./providers/deepseek.js";
import { callGoogleAI } from "./providers/google.js";
import { callGroq } from "./providers/groq.js";
import { callOpenRouter } from "./providers/openrouter.js";

const PROVIDER_DEFINITIONS = [
  { id: "google", keyName: "GEMINI_API_KEY", call: callGoogleAI },
  { id: "groq", keyName: "GROQ_API_KEY", call: callGroq },
  { id: "openrouter", keyName: "OPENROUTER_API_KEY", call: callOpenRouter },
  // Respaldo de pago: solo se usa si los tres proveedores gratuitos fallan.
  { id: "deepseek", keyName: "DEEPSEEK_API_KEY", call: callDeepSeek, staticModels: (env) => [deepSeekModelId(env)] },
];

export function createCascadeProviders(onModelFailure, { logger, env = {} } = {}) {
  return PROVIDER_DEFINITIONS.map(({ call, staticModels, ...provider }) => ({
    ...provider,
    ...(staticModels ? { models: staticModels(env) } : {}),
    call: (prompt, instruction, key, models) =>
      call(prompt, instruction, key, models, { onModelFailure, logger, env }),
  }));
}

function redact(message, keys) {
  let safe = String(message || "Provider failed");
  for (const key of Object.values(keys)) {
    if (key) safe = safe.split(key).join("[REDACTED]");
  }
  return safe
    .replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]")
    .replace(/\b(?:AIza[0-9A-Za-z_-]{20,}|gsk_[0-9A-Za-z_-]{16,}|sk-[0-9A-Za-z_-]{20,})\b/g, "[REDACTED]");
}

export async function runProviderCascade({ prompt, systemInstruction, keys, catalog, providers, logger = console }) {
  const errors = [];

  for (const provider of providers) {
    const apiKey = keys[provider.keyName];
    if (!apiKey) continue;

    const models = provider.models ?? selectInferenceFreeTextModels(catalog, provider.id);
    if (!models.length) {
      errors.push({ provider: provider.id, error: "No active text models in D1 catalog." });
      continue;
    }

    try {
      return await provider.call(prompt, systemInstruction, apiKey, models);
    } catch (error) {
      const message = redact(error.message, keys);
      logger.warn("AI provider fallback", {
        provider: error.provider || provider.id,
        model: error.model || null,
        status: error.status || null,
        error_code: error.code || error.name || "provider_error",
        message,
        fallback_action: error.fallbackAction || (error.fallbackable === false ? "stop" : "next-provider"),
      });
      if (error.fallbackable === false) {
        const safeError = new Error(message);
        safeError.provider = error.provider || provider.id;
        safeError.model = error.model || null;
        safeError.status = error.status || null;
        safeError.code = error.code || error.name || "provider_error";
        safeError.fallbackAction = error.fallbackAction || "stop";
        safeError.fallbackable = false;
        throw safeError;
      }
      errors.push({ provider: provider.id, error: message });
    }
  }

  throw new Error(`All configured AI providers failed: ${JSON.stringify(errors)}`);
}
