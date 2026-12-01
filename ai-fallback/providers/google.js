import { callCatalogModels } from "../provider-call.js";

export async function callGoogleAI(prompt, systemInstruction = "", apiKey, models, options = {}) {
  if (!apiKey) throw new Error("GEMINI_API_KEY no configurada");

  const promptPayload = {
    contents: [
      {
        role: "user",
        parts: [
          {
            text: systemInstruction
              ? `[INSTRUCCIONES]\n${systemInstruction}\n\n[TAREA]\n${prompt}`
              : prompt,
          },
        ],
      },
    ],
    generationConfig: { temperature: 0.3, maxOutputTokens: options.maxOutputTokens ?? 1024 },
  };

  return callCatalogModels({
    provider: "google",
    models,
    apiKey,
    onModelFailure: options.onModelFailure,
    logger: options.logger,
    maxAttempts: options.maxAttempts ?? 2,
    request: (model) =>
      (options.fetchImpl ?? fetch)(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
        method: "POST",
        ...(options.timeoutMs ? { signal: AbortSignal.timeout(options.timeoutMs) } : {}),
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey,
        },
        body: JSON.stringify(promptPayload),
      }),
    extractText: (data) => data.candidates?.[0]?.content?.parts?.[0]?.text,
  });
}
