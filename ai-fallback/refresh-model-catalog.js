import { fileURLToPath } from "node:url";
import { executeSql, executeSqlFile } from "../shared/d1.js";
import { catalogAttemptRecent, catalogRefreshReminder, formatCatalogDate } from "../shared/date.js";
import { discoverProviderCatalog, PROVIDERS } from "./catalog-discovery.js";
import { testProviderModels } from "./model-ranking.js";
import { appendCatalogHistory } from "./model-history.js";

function quote(value) {
  return value == null ? "NULL" : `'${String(value).replace(/'/g, "''")}'`;
}

function sanitize(message, keys) {
  let safe = String(message || "Error sin detalle").replace(/[\r\n\t]+/g, " ");
  for (const key of Object.values(keys)) {
    if (key) safe = safe.split(key).join("[REDACTED]");
  }
  return safe.replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]")
    .replace(/\b(?:AIza[0-9A-Za-z_-]{20,}|gsk_[0-9A-Za-z_-]{16,}|sk-or-[0-9A-Za-z_-]{16,})\b/g, "[REDACTED]")
    .slice(0, 300);
}

function readProviderKeys(env = process.env) {
  return Object.fromEntries(PROVIDERS.map(({ keyName }) => [keyName, env[keyName]?.trim() || undefined]));
}

function readFreeModelPolicies(env = process.env) {
  return {
    google: (env.GEMINI_FREE_MODEL_IDS || "").split(",").map((id) => id.trim().replace(/^models\//, "")).filter(Boolean),
    groq: (env.GROQ_FREE_MODEL_IDS || "").split(",").map((id) => id.trim()).filter(Boolean),
  };
}

export function buildProviderCatalogSql(result) {
  const statements = [`DELETE FROM catalogo_modelos_ia WHERE provider = ${quote(result.provider)};`];
  for (const model of result.models) {
    statements.push(`INSERT INTO catalogo_modelos_ia
      (provider, model_id, display_name, supports_text, is_free, context_length, input_price, output_price,
       catalog_order, metadata_json, active, priority_rank, ranking_status, functional_status,
       functional_latency_ms, functional_tested_at, kind)
      VALUES (${quote(model.provider)}, ${quote(model.model_id)}, ${quote(model.display_name)},
       1, 1, ${model.context_length}, ${model.input_price ?? "NULL"}, ${model.output_price ?? "NULL"},
       ${model.catalog_order}, ${quote(model.metadata_json)}, 1, ${model.priority_rank}, 'ranked', 'passed',
       ${model.functional_latency_ms}, ${quote(model.functional_tested_at)}, 'chat');`);
  }
  const status = quote(result.refreshStatus);
  statements.push(`INSERT INTO estado_catalogo_modelos_ia
    (provider, status, last_attempt_at, last_success_at, model_count, error_code, error_message,
     ranking_status, ranker_provider, ranker_model_id, ranking_error)
    VALUES (${quote(result.provider)}, ${status}, datetime('now'),
      CASE WHEN ${status} = 'success' THEN datetime('now') ELSE NULL END,
      ${result.models.length}, ${quote(result.error_code)}, ${quote(result.error_message)},
      'deterministic', NULL, NULL, NULL)
    ON CONFLICT(provider) DO UPDATE SET
      status = excluded.status, last_attempt_at = excluded.last_attempt_at,
      last_success_at = CASE WHEN excluded.status = 'success' THEN excluded.last_success_at
        ELSE estado_catalogo_modelos_ia.last_success_at END,
      model_count = excluded.model_count, error_code = excluded.error_code,
      error_message = excluded.error_message, ranking_status = excluded.ranking_status,
      ranker_provider = NULL, ranker_model_id = NULL, ranking_error = NULL;`);
  return statements.join("\n");
}

export async function refreshModelCatalog({
  keys = readProviderKeys(),
  freeModelIds = readFreeModelPolicies(),
  fetchImpl = fetch,
  testModels = testProviderModels,
  executeSqlFileFn = executeSqlFile,
  appendHistoryFn = appendCatalogHistory,
} = {}) {
  const discovered = await discoverProviderCatalog({ keys, freeModelIds, fetchImpl });
  const results = [];
  for (const provider of discovered) {
    const outcome = await testModels(provider, { keys, fetchImpl });
    const tested = outcome.tested.map((item) => ({
      ...item,
      ...(item.error_message ? { error_message: sanitize(item.error_message, keys) } : {}),
    }));
    const failure = tested.find((item) => item.status === "failed");
    const refreshStatus = provider.status !== "success" ? provider.status
      : !outcome.models.length ? "no_functional_models"
      : failure ? "partial" : "success";
    results.push({
      provider: provider.provider,
      discovery_status: provider.status,
      refreshStatus,
      tested,
      models: outcome.models,
      error_code: provider.error_code || failure?.error_code || null,
      error_message: provider.error_message
        ? sanitize(provider.error_message, keys)
        : failure?.error_message || (outcome.models.length ? null : "No se verificaron modelos gratuitos utilizables."),
    });
  }

  const snapshot = {
    timestamp: new Date().toISOString(),
    providers: results.map(({ provider, discovery_status, refreshStatus, tested, models, error_code, error_message }) => ({
      provider, discovery_status, status: refreshStatus, tested,
      selected: models.map(({ model_id, priority_rank, functional_latency_ms, functional_tested_at }) => ({
        model_id, priority_rank, functional_latency_ms, functional_tested_at,
      })),
      error_code, error_message,
    })),
  };
  try {
    await executeSqlFileFn(results.map(buildProviderCatalogSql).join("\n"), "temp_model_catalog.sql");
    snapshot.d1_write = { status: "success" };
  } catch (error) {
    snapshot.d1_write = { status: "failed", error_message: sanitize(error.message, keys) };
    await appendHistoryFn(snapshot);
    throw new Error(`No se pudo actualizar el catálogo D1: ${snapshot.d1_write.error_message}`, { cause: error });
  }
  await appendHistoryFn(snapshot);
  for (const result of results) {
    console.log(`${result.provider}: ${result.refreshStatus}; probados=${result.tested.length}; disponibles=${result.models.length}` +
      (result.error_code ? `; ${result.error_code}: ${result.error_message}` : ""));
  }
  return results;
}

async function main() {
  if (typeof process.loadEnvFile === "function") {
    try { process.loadEnvFile(fileURLToPath(new URL("../.env", import.meta.url))); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  const results = await refreshModelCatalog();
  const statuses = await executeSql(
    "SELECT provider, last_attempt_at, last_success_at FROM estado_catalogo_modelos_ia ORDER BY provider"
  );
  for (const status of statuses) {
    const reminder = catalogRefreshReminder(status.last_success_at);
    console.log(`${status.provider}: último intento ${formatCatalogDate(status.last_attempt_at)}` +
      `${catalogAttemptRecent(status.last_attempt_at) ? " (reciente)" : ""}; ` +
      `último éxito ${formatCatalogDate(status.last_success_at)}` + (reminder ? `; ${reminder}` : ""));
  }
  if (results.some((result) => result.refreshStatus !== "success")) process.exitCode = 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => {
    console.error(`Model catalog refresh failed: ${error.message}`);
    process.exitCode = 1;
  });
}
