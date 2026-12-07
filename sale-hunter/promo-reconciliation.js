import { randomUUID } from 'node:crypto';
import { readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { executeSql, executeSqlFile } from '../shared/d1.js';

function sqlText(value) {
  return `CAST(X'${Buffer.from(value, 'utf8').toString('hex')}' AS TEXT)`;
}

function validateManifest(manifest) {
  if (
    manifest?.manifestVersion !== 1 ||
    typeof manifest.scanRunId !== 'string' || !manifest.scanRunId.trim() ||
    typeof manifest.provider !== 'string' || !manifest.provider.trim() ||
    typeof manifest.market !== 'string' || !manifest.market.trim() ||
    !Array.isArray(manifest.promos)
  ) {
    throw new Error('El manifiesto no tiene una corrida, proveedor, mercado y promociones válidos.');
  }
  const ids = new Set();
  for (const promo of manifest.promos) {
    if (
      typeof promo?.id !== 'string' || !promo.id.trim() || ids.has(promo.id) ||
      typeof promo.originalPriceUsd !== 'number' || !Number.isFinite(promo.originalPriceUsd) ||
      typeof promo.salePriceUsd !== 'number' || !Number.isFinite(promo.salePriceUsd) ||
      typeof promo.discountPercentage !== 'number' || !Number.isFinite(promo.discountPercentage) ||
      promo.originalPriceUsd < 0 || promo.salePriceUsd < 0 ||
      promo.discountPercentage < 0 || promo.discountPercentage > 100 ||
      typeof promo.sizesChecked !== 'boolean' || !Array.isArray(promo.sizes) ||
      typeof promo.membersOnly !== 'boolean'
    ) {
      throw new Error(`Promoción inválida o duplicada en el manifiesto: ${String(promo?.id ?? '')}.`);
    }
    ids.add(promo.id);
  }
}

function valuesSql(promos) {
  return promos.map((promo) =>
    `(${sqlText(promo.id)}, ${promo.originalPriceUsd}, ${promo.salePriceUsd}, ${promo.discountPercentage})`
  ).join(', ');
}

function buildComparisonQuery(manifest, promos) {
  const run = sqlText(manifest.scanRunId);
  const provider = sqlText(manifest.provider.trim().toLowerCase());
  const market = sqlText(manifest.market.trim().toUpperCase());
  if (promos.length === 0) {
    return `SELECT id FROM corridas_escaneo WHERE id=${run} AND proveedor=${provider} AND mercado=${market}`;
  }
  return [
    `WITH input(external_id, original, price, discount) AS (VALUES ${valuesSql(promos)})`,
    `SELECT i.external_id, p.id AS product_id, o.id AS observation_id, o.moneda,`,
    `o.precio_original, o.precio_oferta, o.descuento_pct, o.solo_miembros, o.tallas_verificadas, o.tallas_json,`,
    `EXISTS(SELECT 1 FROM ofertas f WHERE lower(f.tienda)=r.proveedor AND f.producto_id_tienda=i.external_id) AS snapshot_exists,`,
    `(SELECT json_object('precio', x.precio_oferta, 'precioOriginal', x.precio_original, 'descuento', x.descuento_pct,`,
    `'moneda', x.moneda, 'fecha', x.observado_el, 'corridaId', x.corrida_id,`,
    `'fechaAproximada', json_extract(x.detalles_json, '$.fechaObservacionAproximada')) FROM observaciones_producto x`,
    `WHERE x.producto_id=p.id AND x.corrida_id<>r.id AND`,
    `(x.observado_el < COALESCE(o.observado_el,r.iniciado_el) OR`,
    `(o.id IS NOT NULL AND x.observado_el=o.observado_el AND x.id<o.id))`,
    `ORDER BY x.observado_el DESC, x.id DESC LIMIT 1) AS previous_observation,`,
    `EXISTS(SELECT 1 FROM observaciones_producto x WHERE x.producto_id=p.id`,
    `AND x.corrida_id<>r.id AND x.moneda='USD' AND x.precio_oferta=i.price AND x.descuento_pct=i.discount`,
    `AND (x.observado_el < COALESCE(o.observado_el,r.iniciado_el) OR`,
    `(o.id IS NOT NULL AND x.observado_el=o.observado_el AND x.id<o.id))) AS matched_history,`,
    `(SELECT json_object('precio', h.precio_sale_usd, 'precioOriginal', h.precio_original_usd,`,
    `'descuento', h.descuento_pct, 'fecha', h.fecha) FROM ofertas f`,
    `JOIN ofertas_historial_precios h ON h.oferta_id=f.id`,
    `WHERE lower(f.tienda)=r.proveedor AND f.producto_id_tienda=i.external_id`,
    `AND h.fecha<r.iniciado_el ORDER BY h.fecha DESC, h.id DESC LIMIT 1) AS legacy_history`,
    `FROM input i JOIN corridas_escaneo r ON r.id=${run} AND r.proveedor=${provider} AND r.mercado=${market}`,
    `LEFT JOIN productos_tienda p ON p.proveedor=r.proveedor AND p.mercado=r.mercado AND p.producto_id_tienda=i.external_id`,
    `LEFT JOIN observaciones_producto o ON o.producto_id=p.id AND o.corrida_id=r.id`,
  ].join(' ');
}

function sameObservation(promo, row) {
  return row.moneda === 'USD' &&
    row.precio_original === promo.originalPriceUsd &&
    row.precio_oferta === promo.salePriceUsd &&
    row.descuento_pct === promo.discountPercentage &&
    row.solo_miembros === Number(promo.membersOnly) &&
    row.tallas_verificadas === Number(promo.sizesChecked) &&
    JSON.stringify(JSON.parse(row.tallas_json)) === JSON.stringify(promo.sizes);
}

function repairSql(manifest, missing) {
  const run = sqlText(manifest.scanRunId);
  const provider = sqlText(manifest.provider.trim().toLowerCase());
  const market = sqlText(manifest.market.trim().toUpperCase());
  return missing.map((promo) => {
    const id = sqlText(promo.id);
    const sizes = sqlText(JSON.stringify(promo.sizes));
    const details = sqlText(JSON.stringify({
      reconciliadaDesdeManifiesto: true,
      fechaObservacionAproximada: true,
    }));
    return [
      `INSERT INTO productos_tienda (proveedor, mercado, producto_id_tienda, titulo, categoria, url, imagen_url, creado_el, actualizado_el)`,
      `SELECT r.proveedor, r.mercado, ${id}, ${sqlText(promo.title ?? '')}, ${sqlText(promo.category ?? '')},`,
      `${sqlText(promo.productUrl ?? '')}, ${sqlText(promo.imageUrl ?? '')}, r.iniciado_el, r.iniciado_el`,
      `FROM corridas_escaneo r WHERE r.id=${run} AND r.proveedor=${provider} AND r.mercado=${market}`,
      `ON CONFLICT(proveedor, mercado, producto_id_tienda) DO NOTHING;`,
      `INSERT INTO observaciones_producto (corrida_id, producto_id, observado_el, moneda,`,
      `precio_original, precio_oferta, descuento_pct, solo_miembros, disponible, tallas_verificadas, tallas_json, detalles_json)`,
      `SELECT r.id, p.id, r.iniciado_el, 'USD', ${promo.originalPriceUsd}, ${promo.salePriceUsd},`,
      `${promo.discountPercentage}, ${Number(promo.membersOnly)}, NULL, 0, ${sizes}, ${details}`,
      `FROM corridas_escaneo r JOIN productos_tienda p ON p.proveedor=r.proveedor AND p.mercado=r.mercado`,
      `WHERE r.id=${run} AND r.proveedor=${provider} AND r.mercado=${market} AND p.producto_id_tienda=${id}`,
      `ON CONFLICT(corrida_id, producto_id) DO NOTHING;`,
      `SELECT CASE WHEN EXISTS (SELECT 1 FROM observaciones_producto o`,
      `JOIN productos_tienda p ON p.id=o.producto_id WHERE o.corrida_id=${run}`,
      `AND p.proveedor=${provider} AND p.mercado=${market} AND p.producto_id_tienda=${id}`,
      `AND o.moneda='USD' AND o.precio_original=${promo.originalPriceUsd}`,
      `AND o.precio_oferta=${promo.salePriceUsd} AND o.descuento_pct=${promo.discountPercentage}`,
      `AND o.solo_miembros=${Number(promo.membersOnly)} AND o.tallas_verificadas=0 AND o.tallas_json=${sizes})`,
      `THEN 1 ELSE json_extract('error de conciliación', '$') END;`,
    ].join(' ');
  }).join('\n');
}

async function writeManifestAtomically(manifestPath, manifest) {
  const current = JSON.parse(await readFile(manifestPath, 'utf8'));
  if (current.scanRunId !== manifest.scanRunId) {
    throw new Error('El manifiesto cambió de corrida durante la conciliación; no se modificó.');
  }
  const temporary = path.join(path.dirname(manifestPath), `.promos-${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    await rename(temporary, manifestPath);
  } catch (err) {
    try {
      await unlink(temporary);
    } catch (cleanupErr) {
      if (cleanupErr.code !== 'ENOENT') console.error('No se pudo limpiar el archivo temporal:', cleanupErr.message);
    }
    throw err;
  }
}

const QUERY_BATCH_SIZE = 40;

export async function reconcilePromoManifest(
  manifestPath,
  { query = executeSql, writeSql = executeSqlFile, expectedScanRunId } = {}
) {
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  validateManifest(manifest);
  if (expectedScanRunId && manifest.scanRunId !== expectedScanRunId) {
    throw new Error('El manifiesto pertenece a otra corrida; no se concilió.');
  }
  let rows = [];
  if (manifest.promos.length === 0) {
    rows = await query(buildComparisonQuery(manifest, []));
  } else {
    for (let i = 0; i < manifest.promos.length; i += QUERY_BATCH_SIZE) {
      const batch = manifest.promos.slice(i, i + QUERY_BATCH_SIZE);
      rows = rows.concat(await query(buildComparisonQuery(manifest, batch)));
    }
  }
  if (rows.length !== Math.max(1, manifest.promos.length)) {
    throw new Error('No se encontró la corrida correspondiente en D1 o faltan resultados de comparación.');
  }
  if (manifest.promos.length === 0) {
    return { compared: 0, repaired: 0 };
  }

  const checkRows = (records) => {
    const byId = new Map(records.map((row) => [row.external_id, row]));
    const missing = [];
    for (const promo of manifest.promos) {
      const row = byId.get(promo.id);
      if (!row) throw new Error(`Falta el resultado de comparación para ${promo.id}.`);
      if (!row.snapshot_exists) {
        throw new Error(`No se puede conciliar ${promo.id}: falta el snapshot de oferta y no identifica mercado.`);
      }
      if (row.observation_id && !sameObservation(promo, row)) {
        throw new Error(`Conflicto en D1 para la observación ${promo.id}; no se sobrescribió.`);
      }
      if (!row.observation_id) {
        if (promo.sizesChecked) {
          throw new Error(`No se puede reparar ${promo.id}: requiere reconciliar variantes verificadas.`);
        }
        if (
          typeof promo.title !== 'string' || !promo.title.trim() ||
          typeof promo.productUrl !== 'string' || !promo.productUrl.trim() ||
          (promo.category != null && typeof promo.category !== 'string') ||
          (promo.imageUrl != null && typeof promo.imageUrl !== 'string')
        ) {
          throw new Error(`No se puede reparar ${promo.id}: faltan datos válidos para crear el producto.`);
        }
        missing.push(promo);
      }
    }
    return { byId, missing };
  };

  let { byId, missing } = checkRows(rows);
  const repaired = missing.length;
  if (repaired) {
    await writeSql(repairSql(manifest, missing), 'promo_reconciliation.sql');
    rows = [];
    for (let i = 0; i < manifest.promos.length; i += QUERY_BATCH_SIZE) {
      const batch = manifest.promos.slice(i, i + QUERY_BATCH_SIZE);
      rows = rows.concat(await query(buildComparisonQuery(manifest, batch)));
    }
    ({ byId, missing } = checkRows(rows));
    if (missing.length) throw new Error('No se pudieron reparar todas las observaciones faltantes.');
  }

  manifest.promos = manifest.promos.map((promo) => {
    const row = byId.get(promo.id);
    const previous = row.previous_observation ? JSON.parse(row.previous_observation) : null;
    const legacy = row.legacy_history ? JSON.parse(row.legacy_history) : null;
    const calculated = promo.originalPriceUsd > 0
      ? (promo.originalPriceUsd - promo.salePriceUsd) * 100 / promo.originalPriceUsd
      : null;
    return {
      ...promo,
      comparacion: {
        observacionAnterior: previous,
        coincideUltimaPromocion: previous
          ? previous.moneda === 'USD' &&
            previous.precio === promo.salePriceUsd &&
            previous.descuento === promo.discountPercentage
          : null,
        coincideHistorial: row.matched_history === 1,
        historialAntiguoSinMercado: legacy,
        porcentajeCalculado: calculated === null ? null : Math.round(calculated * 100) / 100,
        porcentajeDifiere: calculated === null ? null : Math.abs(calculated - promo.discountPercentage) > 0.5,
      },
    };
  });
  await writeManifestAtomically(manifestPath, manifest);
  return { compared: manifest.promos.length, repaired };
}
