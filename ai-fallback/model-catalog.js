import { executeSql } from "../shared/d1.js";
import { MODEL_CATALOG_PROVIDERS } from "../shared/model-catalog.js";

export async function getModelCatalog() {
  const rows = await executeSql(
    "SELECT * FROM cascada_modelos ORDER BY provider, priority_rank, model_id"
  );
  const models = rows.filter((row) => MODEL_CATALOG_PROVIDERS.includes(row.provider));
  if (!models.length) {
    throw new Error("El catálogo D1 no tiene modelos gratuitos verificados; actualízalo antes de usar ai-fallback.");
  }
  return models;
}
