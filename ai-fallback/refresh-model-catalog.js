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

export const ALLOWLIST_KEYS = Object.freeze({
  google: "GEMINI_FREE_MODEL_IDS",
  groq: "GROQ_FREE_MODEL_IDS",
});

function parseAllowlist(value) {
  return String(value ?? "")
    .split(",")
    .map((id) => id.trim().replace(/^models\//, ""))
    .filter(Boolean);
}

export function readEnvAllowlists(env = process.env) {
  return { google: parseAllowlist(env[ALLOWLIST_KEYS.google]), groq: parseAllowlist(env[ALLOWLIST_KEYS.groq]) };
}

export async function readAllowlistsFromD1(queryFn = executeSql) {
  const keys = Object.values(ALLOWLIST_KEYS).map(quote).join(", ");
  const rows = await queryFn(`SELECT clave, valor FROM configuracion WHERE clave IN (${keys})`);
  const values = new Map(rows.map((row) => [row.clave, row.valor]));
  return {
    google: parseAllowlist(values.get(ALLOWLIST_KEYS.google)),
    groq: parseAllowlist(values.get(ALLOWLIST_KEYS.groq)),
  };
}

export function mergeAllowlists(...lists) {
  const merged = { google: [], groq: [] };
  for (const list of lists) {
    for (const provider of Object.keys(merged)) {
      for (const id of list?.[provider] ?? []) {
        if (!merged[provider].includes(id)) merged[provider].push(id);
      }
    }
  }
  return merged;
}

export function buildAllowlistSql(policies) {
  const statements = [];
  for (const [provider, key] of Object.entries(ALLOWLIST_KEYS)) {
    const ids = policies?.[provider] ?? [];
    if (!ids.length) continue;
    statements.push(`INSERT INTO configuracion (clave, valor, descripcion, actualizado_el)
      VALUES (${quote(key)}, ${quote(ids.join(","))}, ${quote(`IDs gratuitos verificados para ${provider}`)}, datetime('now'))
      ON CONFLICT(clave) DO UPDATE SET valor = excluded.valor, actualizado_el = datetime('now');`);
  }
  return statements.join("\n");
}

export function buildProviderCatalogSql(result) {
  const statements = [];
  // Nunca borrar un catálogo existente si la corrida no obtuvo modelos verificados.
  if (!result.preservePrevious) {
    statements.push(`DELETE FROM catalogo_modelos_ia WHERE provider = ${quote(result.provider)};`);
  }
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
      ${result.modelCount ?? result.models.length}, ${quote(result.error_code)}, ${quote(result.error_message)},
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
  freeModelIds,
  fetchImpl = fetch,
  testModels = testProviderModels,
  executeSqlFn = executeSqlFile,
  queryFn = executeSql,
  appendHistoryFn = appendCatalogHistory,
} = {}) {
  const d1Allowlists = await readAllowlistsFromD1(queryFn);
  const policies = mergeAllowlists(freeModelIds ?? readEnvAllowlists(), d1Allowlists);
  const discovered = await discoverProviderCatalog({ keys, freeModelIds: policies, fetchImpl });

  const previousRows = await queryFn("SELECT provider, COUNT(*) AS total FROM catalogo_modelos_ia GROUP BY provider");
  const previousCounts = new Map(previousRows.map((row) => [row.provider, Number(row.total) || 0]));

  const results = [];
  for (const provider of discovered) {
    const outcome = await testModels(provider, { keys, fetchImpl });
    const tested = outcome.tested.map((item) => ({
      ...item,
      ...(item.error_message ? { error_message: sanitize(item.error_message, keys) } : {}),
    }));
    const previousCount = previousCounts.get(provider.provider) ?? 0;
    const preservePrevious = provider.status === "success" && !outcome.models.length && previousCount > 0;
    const providerError = tested.find((item) => item.status === "failed" &&
      [401, 402, 403, 429].includes(Number(item.http_status)));
    const refreshStatus = provider.status !== "success" ? provider.status
      : preservePrevious ? "preserved_previous"
      : !outcome.models.length ? "no_functional_models"
      : providerError ? "partial" : "success";
    results.push({
      provider: provider.provider,
      discovery_status: provider.status,
      refreshStatus,
      preservePrevious,
      modelCount: preservePrevious ? previousCount : outcome.models.length,
      tested,
      models: outcome.models,
      error_code: provider.error_code || providerError?.error_code || null,
      error_message: provider.error_message
        ? sanitize(provider.error_message, keys)
        : preservePrevious
          ? "La corrida no obtuvo modelos verificados; se conservó el catálogo anterior."
          : providerError?.error_message || (outcome.models.length ? null : "No se verificaron modelos gratuitos utilizables."),
    });
  }

  const snapshot = {
    timestamp: new Date().toISOString(),
    providers: results.map(({ provider, discovery_status, refreshStatus, preservePrevious, modelCount, tested, models, error_code, error_message }) => ({
      provider, discovery_status, status: refreshStatus, preserve_previous: preservePrevious, model_count: modelCount, tested,
      selected: models.map(({ model_id, priority_rank, functional_latency_ms, functional_tested_at }) => ({
        model_id, priority_rank, functional_latency_ms, functional_tested_at,
      })),
      error_code, error_message,
    })),
  };
  try {
    const catalogSql = results.map(buildProviderCatalogSql).join("\n");
    const allowlistSql = buildAllowlistSql(policies);
    await executeSqlFn(allowlistSql ? `${catalogSql}\n${allowlistSql}` : catalogSql, "temp_model_catalog.sql");
    snapshot.d1_write = { status: "success" };
  } catch (error) {
    snapshot.d1_write = { status: "failed", error_message: sanitize(error.message, keys) };
    await appendHistoryFn(snapshot);
    throw new Error(`No se pudo actualizar el catálogo D1: ${snapshot.d1_write.error_message}`, { cause: error });
  }
  await appendHistoryFn(snapshot);
  for (const result of results) {
    console.log(`${result.provider}: ${result.refreshStatus}; probados=${result.tested.length}; disponibles=${result.modelCount}` +
      (result.preservePrevious ? " (catálogo anterior conservado)" : "") +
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
