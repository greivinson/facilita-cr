export const MODEL_CATALOG_PROVIDERS = Object.freeze(["google", "groq", "openrouter"]);

export function selectRankedFreeTextModels(rows, provider) {
  if (!Array.isArray(rows)) throw new Error("La consulta del catálogo de modelos no devolvió filas válidas.");
  return rows
    .filter((row) => row.provider === provider && Number(row.active) === 1 &&
      Number(row.supports_text) === 1 && Number(row.is_free) === 1 &&
      row.kind === "chat" && Number(row.context_length) >= 8000 &&
      row.functional_status === "passed" && Number(row.priority_rank) >= 1 && Number(row.priority_rank) <= 5)
    .sort((a, b) => Number(a.priority_rank) - Number(b.priority_rank) || a.model_id.localeCompare(b.model_id))
    .slice(0, 5)
    .map((row) => row.model_id);
}

export const selectInferenceFreeTextModels = selectRankedFreeTextModels;
