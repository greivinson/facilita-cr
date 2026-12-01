import { createHash, randomUUID } from 'node:crypto';
import { readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { executeSql, executeSqlFile } from '../shared/d1.js';

const hash = (value) => createHash('sha256').update(value).digest('hex');
const sqlText = (value) => `CAST(X'${Buffer.from(value, 'utf8').toString('hex')}' AS TEXT)`;

function validateResult(result) {
  if (!result || !['api', 'pagina'].includes(result.source) ||
      typeof result.checkedAt !== 'string' || !Number.isFinite(Date.parse(result.checkedAt)) ||
      !Array.isArray(result.sizes) || result.sizes.some((item) =>
        !item || typeof item.size !== 'string' || !item.size.trim() || item.size.length > 30 ||
        (item.sku != null && typeof item.sku !== 'string') ||
        (item.stock != null && (typeof item.stock !== 'number' || !Number.isFinite(item.stock) || item.stock < 0))
      ) || new Set(result.sizes.map((item) => item.size)).size !== result.sizes.length) {
    throw new Error('El resultado de tallas no es válido.');
  }
}

function queryObservation(manifest, promo) {
  return [
    'SELECT p.id AS product_id, o.id AS observation_id, o.observado_el, o.moneda,',
    'o.precio_original, o.precio_oferta, o.descuento_pct, o.solo_miembros,',
    'o.disponible, o.tallas_verificadas, o.tallas_json, o.detalles_json,',
    '(SELECT COUNT(*) FROM observaciones_producto x WHERE x.producto_id=p.id AND',
    '(x.observado_el>o.observado_el OR (x.observado_el=o.observado_el AND x.id>o.id))) AS later_count',
    'FROM productos_tienda p JOIN observaciones_producto o ON o.producto_id=p.id',
    `WHERE p.proveedor=${sqlText(manifest.provider.toLowerCase())}`,
    `AND p.mercado=${sqlText(manifest.market.toUpperCase())}`,
    `AND p.producto_id_tienda=${sqlText(promo.id)} AND o.corrida_id=${sqlText(manifest.scanRunId)}`,
  ].join(' ');
}

function assertObservation(promo, row) {
  const details = row?.detalles_json ? JSON.parse(row.detalles_json) : null;
  if (!row || row.moneda !== 'USD' || row.precio_original !== promo.originalPriceUsd ||
      row.precio_oferta !== promo.salePriceUsd || row.descuento_pct !== promo.discountPercentage ||
      row.solo_miembros !== Number(promo.membersOnly) || row.tallas_verificadas !== 0 ||
      JSON.stringify(JSON.parse(row.tallas_json)) !== JSON.stringify(promo.sizes) ||
      !details || typeof details !== 'object' || Array.isArray(details)) {
    throw new Error(`Conflicto en la observación D1 de ${promo.id}; no se modificó.`);
  }
}

function matchesWrittenObservation(promo, row, result) {
  if (!row || row.moneda !== 'USD' || row.precio_original !== promo.originalPriceUsd ||
      row.precio_oferta !== promo.salePriceUsd || row.descuento_pct !== promo.discountPercentage ||
      row.solo_miembros !== Number(promo.membersOnly) || row.tallas_verificadas !== 1 ||
      row.disponible !== Number(result.sizes.length > 0) ||
      JSON.stringify(JSON.parse(row.tallas_json)) !== JSON.stringify(result.sizes.map((item) => item.size))) return false;
  const details = JSON.parse(row.detalles_json);
  return details.sizesCheckedAt === result.checkedAt && details.sizesSource === result.source;
}

function buildUpdateSql(manifest, promo, row, result) {
  const sizes = result.sizes.map((item) => item.size);
  const noLater = `NOT EXISTS (SELECT 1 FROM observaciones_producto x WHERE x.producto_id=${row.product_id} AND (x.observado_el>${sqlText(row.observado_el)} OR (x.observado_el=${sqlText(row.observado_el)} AND x.id>${row.observation_id})))`;
  const available = row.disponible === null ? 'NULL' : String(row.disponible);
  const statements = [
    `UPDATE observaciones_producto SET tallas_verificadas=1, tallas_json=${sqlText(JSON.stringify(sizes))}, disponible=${sizes.length ? 1 : 0}, detalles_json=json_set(detalles_json,'$.sizesChecked',json('true'),'$.sizesCheckedAt',${sqlText(result.checkedAt)},'$.sizesSource',${sqlText(result.source)}) WHERE id=${row.observation_id} AND producto_id=${row.product_id} AND corrida_id=${sqlText(manifest.scanRunId)} AND observado_el=${sqlText(row.observado_el)} AND moneda='USD' AND precio_original=${promo.originalPriceUsd} AND precio_oferta=${promo.salePriceUsd} AND descuento_pct=${promo.discountPercentage} AND solo_miembros=${Number(promo.membersOnly)} AND disponible IS ${available} AND tallas_verificadas=0 AND tallas_json=${sqlText(row.tallas_json)} AND detalles_json=${sqlText(row.detalles_json)} AND EXISTS (SELECT 1 FROM productos_tienda p WHERE p.id=${row.product_id} AND p.proveedor=${sqlText(manifest.provider.toLowerCase())} AND p.mercado=${sqlText(manifest.market.toUpperCase())} AND p.producto_id_tienda=${sqlText(promo.id)});`,
    `SELECT CASE WHEN changes()=1 THEN 1 ELSE json_extract('conflicto de tallas', '$') END;`,
  ];
  if (result.source === 'api') {
    statements.push(`UPDATE variantes_producto SET disponible=0 WHERE producto_id=${row.product_id} AND ${noLater};`);
  }
  for (const item of result.sizes) {
    const sku = item.sku == null ? 'NULL' : sqlText(item.sku);
    const details = sqlText(JSON.stringify({ stock: item.stock ?? null, sizesCheckedAt: result.checkedAt, sizesSource: result.source }));
    statements.push(
      `INSERT INTO variantes_producto (producto_id, variante_id_tienda, sku, talla, color, disponible, detalles_json) SELECT ${row.product_id}, ${sku}, ${sku}, ${sqlText(item.size)}, '', 1, ${details} WHERE ${noLater} ON CONFLICT(producto_id,talla,color) DO UPDATE SET variante_id_tienda=COALESCE(excluded.variante_id_tienda,variantes_producto.variante_id_tienda), sku=COALESCE(excluded.sku,variantes_producto.sku), disponible=1, detalles_json=json_set(variantes_producto.detalles_json,'$.stock',json_extract(excluded.detalles_json,'$.stock'),'$.sizesCheckedAt',${sqlText(result.checkedAt)},'$.sizesSource',${sqlText(result.source)});`
    );
  }
  return statements.join('\n');
}

async function writeAtomic(filePath, data) {
  const temp = `${filePath}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, data, { encoding: 'utf8', flag: 'wx' });
    await rename(temp, filePath);
  } catch (error) {
    try { await unlink(temp); } catch (cleanup) {
      if (cleanup.code !== 'ENOENT') console.error('No se pudo limpiar el archivo temporal:', cleanup.message);
    }
    throw error;
  }
}

export async function persistPromoSizes(manifestPath, productId, result, {
  query = executeSql, writeSql = executeSqlFile,
} = {}) {
  const manifestFile = path.resolve(manifestPath);
  const journalPath = `${manifestFile}.sizes-pending.json`;
  let journal;
  try {
    journal = JSON.parse(await readFile(journalPath, 'utf8'));
    if (journal.version !== 1 || journal.productId !== productId) throw new Error('El archivo pendiente no corresponde al producto.');
    result = journal.result;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  validateResult(result);
  const raw = await readFile(manifestFile, 'utf8');
  const manifest = JSON.parse(raw);
  if (manifest.manifestVersion !== 1 || typeof manifest.scanRunId !== 'string' ||
      manifest.provider?.toLowerCase() !== 'adidas' || manifest.market?.toUpperCase() !== 'US' ||
      !Array.isArray(manifest.promos)) throw new Error('Manifiesto Adidas US inválido.');
  const matches = manifest.promos.filter((item) => item.id === productId);
  if (matches.length !== 1) throw new Error('No existe una promoción única para ese producto.');
  const promo = matches[0];
  if (typeof promo.sizesChecked !== 'boolean' || !Array.isArray(promo.sizes) ||
      typeof promo.membersOnly !== 'boolean' ||
      ![promo.originalPriceUsd, promo.salePriceUsd, promo.discountPercentage].every(Number.isFinite)) {
    throw new Error(`La promoción ${productId} no tiene datos válidos.`);
  }
  const sizes = result.sizes.map((item) => item.size);
  if (journal && journal.manifestHash !== hash(raw)) {
    if (journal.resultHash === hash(raw) && promo.sizesChecked && JSON.stringify(promo.sizes) === JSON.stringify(sizes) &&
        promo.sizesCheckedAt === result.checkedAt && promo.sizesSource === result.source) {
      const rows = await query(queryObservation(manifest, promo));
      if (rows.length === 1 && matchesWrittenObservation(promo, rows[0], result)) {
        await unlink(journalPath);
        return { recovered: true, snapshotUpdated: false };
      }
    }
    throw new Error('El manifiesto cambió durante la actualización; conservar el archivo pendiente y revisar el conflicto.');
  }
  if (promo.sizesChecked) throw new Error(`Las tallas de ${productId} ya están verificadas.`);
  const rows = await query(queryObservation(manifest, promo));
  if (rows.length !== 1) throw new Error(`No hay una observación única para ${productId}.`);
  const row = rows[0];
  const alreadyWritten = journal && matchesWrittenObservation(promo, row, result);
  if (!alreadyWritten) assertObservation(promo, row);
  const updatedManifest = structuredClone(manifest);
  const updatedPromo = updatedManifest.promos.find((item) => item.id === productId);
  Object.assign(updatedPromo, {
    sizes, sizeVariants: result.sizes, sizesChecked: true,
    sizesCheckedAt: result.checkedAt, sizesSource: result.source,
  });
  const updatedRaw = `${JSON.stringify(updatedManifest, null, 2)}\n`;
  if (!journal) {
    journal = { version: 1, productId, scanRunId: manifest.scanRunId, manifestHash: hash(raw), resultHash: hash(updatedRaw), result };
    await writeFile(journalPath, `${JSON.stringify(journal, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
  }
  if (journal.scanRunId !== manifest.scanRunId || journal.resultHash !== hash(updatedRaw)) throw new Error('Archivo pendiente incompatible.');
  if (!alreadyWritten) await writeSql(buildUpdateSql(manifest, promo, row, result), 'promo_sizes.sql');
  const writtenRows = await query(queryObservation(manifest, promo));
  if (writtenRows.length !== 1 || !matchesWrittenObservation(promo, writtenRows[0], result) ||
      writtenRows[0].observado_el !== row.observado_el) {
    throw new Error('No se pudo verificar la actualización en D1; conservar el archivo pendiente.');
  }
  if (hash(await readFile(manifestFile, 'utf8')) !== journal.manifestHash) {
    throw new Error('D1 se actualizó, pero el manifiesto cambió; conservar el archivo pendiente para recuperación.');
  }
  await writeAtomic(manifestFile, updatedRaw);
  await unlink(journalPath);
  return {
    recovered: Boolean(alreadyWritten),
    snapshotUpdated: false,
    variantsUpdated: writtenRows[0].later_count === 0,
    previousVariantsPreserved: result.source === 'pagina',
  };
}
