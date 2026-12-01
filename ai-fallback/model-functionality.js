import { executeSql } from "../shared/d1.js";

function quote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

export async function recordModelFunctionalityFailure(provider, model, details, executeSqlFn = executeSql) {
  console.warn("Eliminando modelo fallido del catálogo", {
    provider, model, status: details.status || null, error_code: details.code || "provider_error",
  });
  try {
    await executeSqlFn(
      `DELETE FROM catalogo_modelos_ia WHERE provider = ${quote(provider)} AND model_id = ${quote(model)}`
    );
  } catch (error) {
    error.fallbackable = false;
    throw error;
  }
}
