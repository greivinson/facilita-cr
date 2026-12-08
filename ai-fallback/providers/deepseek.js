import { callCatalogModels } from "../provider-call.js";

const DEFAULT_MODEL = "deepseek-flash";
const DEFAULT_REASONING_EFFORT = "low";

function thinkingEnabled(env) {
  const value = String(env.DEEPSEEK_THINKING ?? "").trim().toLowerCase();
  return value === "enabled" || value === "true" || value === "1";
}

export async function callDeepSeek(prompt, systemInstruction = "", apiKey, models, options = {}) {
  if (!apiKey) throw new Error("DEEPSEEK_API_KEY no configurada");

  const messages = [];
  if (systemInstruction) messages.push({ role: "system", content: systemInstruction });
  messages.push({ role: "user", content: prompt });

  const env = options.env ?? {};
  const useThinking = thinkingEnabled(env);
  const reasoningEffort = String(env.DEEPSEEK_REASONING_EFFORT ?? "").trim().toLowerCase() || DEFAULT_REASONING_EFFORT;

  return callCatalogModels({
    provider: "deepseek",
    models,
    apiKey,
    onModelFailure: options.onModelFailure,
    logger: options.logger,
    maxAttempts: options.maxAttempts ?? 2,
    request: (model) =>
      (options.fetchImpl ?? fetch)("https://api.deepseek.com/chat/completions", {
        method: "POST",
        ...(options.timeoutMs ? { signal: AbortSignal.timeout(options.timeoutMs) } : {}),
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model,
          messages,
          max_tokens: options.maxOutputTokens ?? 1024,
          ...(useThinking
            ? { thinking: { type: "enabled" }, reasoning_effort: reasoningEffort }
            : { thinking: { type: "disabled" }, temperature: 0.3 }),
        }),
      }),
    extractText: (data) => data.choices?.[0]?.message?.content,
  });
}

export function deepSeekModelId(env = {}) {
  return String(env.DEEPSEEK_MODEL ?? "").trim() || DEFAULT_MODEL;
}
