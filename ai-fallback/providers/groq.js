import { callCatalogModels } from "../provider-call.js";

export async function callGroq(prompt, systemInstruction = "", apiKey, models, options = {}) {
  if (!apiKey) throw new Error("GROQ_API_KEY no configurada");

  const messages = [];
  if (systemInstruction) messages.push({ role: "system", content: systemInstruction });
  messages.push({ role: "user", content: prompt });

  return callCatalogModels({
    provider: "groq",
    models,
    apiKey,
    onModelFailure: options.onModelFailure,
    logger: options.logger,
    maxAttempts: options.maxAttempts ?? 2,
    request: (model) =>
      (options.fetchImpl ?? fetch)("https://api.groq.com/openai/v1/chat/completions", {
        method: "POST",
        ...(options.timeoutMs ? { signal: AbortSignal.timeout(options.timeoutMs) } : {}),
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({ model, messages, temperature: 0.3, max_tokens: options.maxOutputTokens ?? 1024 }),
      }),
    extractText: (data) => data.choices?.[0]?.message?.content,
  });
}
