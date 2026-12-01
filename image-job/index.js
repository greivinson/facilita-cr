import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { downloadImages } from '../sale-hunter/image-downloader.js';

function safeFileSegment(value) {
  const sanitized = String(value || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  return sanitized || 'producto';
}

async function fileExists(filePath) {
  try {
    return (await stat(filePath)).isFile();
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

async function writeJsonAtomically(filePath, data) {
  const temporaryPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporaryPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    await rename(temporaryPath, filePath);
  } catch (error) {
    try {
      await unlink(temporaryPath);
    } catch (cleanupError) {
      if (cleanupError.code !== 'ENOENT') console.error('No se pudo limpiar el reporte temporal:', cleanupError.message);
    }
    throw error;
  }
}

export async function processImageManifest(
  manifestPath,
  { format = 'jpg', outputDirectory, registry, downloader = downloadImages, refresh = false } = {}
) {
  if (!['jpg', 'png'].includes(format)) {
    throw new Error('El formato debe ser jpg o png.');
  }

  const resolvedManifestPath = path.resolve(manifestPath);
  const manifest = JSON.parse(await readFile(resolvedManifestPath, 'utf8'));
  if (
    manifest?.manifestVersion !== 1 ||
    typeof manifest.scanRunId !== 'string' ||
    !Array.isArray(manifest.promos)
  ) {
    throw new Error('El manifiesto no tiene un formato compatible (version 1).');
  }
  if (registry) {
    if (
      typeof manifest.provider !== 'string' || !manifest.provider.trim() ||
      typeof manifest.market !== 'string' || !manifest.market.trim()
    ) {
      throw new Error('El manifiesto requiere proveedor y mercado para registrar descargas.');
    }
    for (const promo of manifest.promos) {
      if (
        typeof promo?.id !== 'string' || !promo.id.trim() ||
        typeof promo.salePriceUsd !== 'number' || !Number.isFinite(promo.salePriceUsd) || promo.salePriceUsd < 0 ||
        typeof promo.discountPercentage !== 'number' || !Number.isFinite(promo.discountPercentage) ||
        promo.discountPercentage < 0 || promo.discountPercentage > 100
      ) {
        throw new Error(`Promoción inválida para el registro de imágenes: ${String(promo?.id ?? '')}.`);
      }
    }
  }

  const destinationDirectory = path.resolve(
    outputDirectory || path.dirname(resolvedManifestPath)
  );
  const known = registry ? await registry.find(manifest, format) : new Map();
  await mkdir(destinationDirectory, { recursive: true });

  const records = new Array(manifest.promos.length);
  const pendingByPath = new Map();
  const seenPromos = new Map();
  const duplicates = [];
  for (const [index, promo] of manifest.promos.entries()) {
    if (!promo?.imageUrl || typeof promo.imageUrl !== 'string') {
      records[index] = {
        productId: promo?.id ?? null,
        status: 'sin_imagen',
        imageUrl: promo?.imageUrl ?? null,
      };
      continue;
    }

    if (registry) {
      const key = JSON.stringify([promo.id, promo.imageUrl]);
      if (seenPromos.has(key)) {
        duplicates.push({ index, original: seenPromos.get(key) });
        continue;
      }
      seenPromos.set(key, index);
    }
    const urlHash = createHash('sha256').update(promo.imageUrl).digest('hex').slice(0, 10);
    const productId = safeFileSegment(promo.id || promo.title || `producto-${index + 1}`);
    const fileName = `${productId}-${urlHash}${refresh ? `-${randomUUID()}` : ''}`;
    const filePath = path.join(destinationDirectory, `${fileName}.${format}`);
    const previous = known.get(index);
    if (await fileExists(filePath)) {
      if (previous?.filePath === filePath &&
          createHash('sha256').update(await readFile(filePath)).digest('hex') !== previous.sha256) {
        throw new Error(`La imagen local de ${promo.id} cambió; ejecuta el modo diario con --refresh.`);
      }
      records[index] = {
        productId: promo.id ?? null,
        status: 'existente',
        imageUrl: promo.imageUrl,
        filePath,
        sourceUrl: previous?.filePath === filePath ? previous.imageUrl : promo.imageUrl,
      };
      continue;
    }

    if (previous && await fileExists(previous.filePath)) {
      if (createHash('sha256').update(await readFile(previous.filePath)).digest('hex') !== previous.sha256) {
        throw new Error(`La imagen local de ${promo.id} cambió; ejecuta el modo diario con --refresh.`);
      }
      try {
        await copyFile(previous.filePath, filePath, constants.COPYFILE_EXCL);
      } catch (error) {
        if (error.code !== 'EEXIST' || !await fileExists(filePath) ||
            createHash('sha256').update(await readFile(filePath)).digest('hex') !== previous.sha256) throw error;
      }
      records[index] = {
        productId: promo.id,
        status: 'reutilizada',
        imageUrl: promo.imageUrl,
        sourceUrl: previous.imageUrl,
        filePath,
      };
      continue;
    }
    if (!pendingByPath.has(filePath)) pendingByPath.set(filePath, { promo, fileName, filePath, indexes: [] });
    pendingByPath.get(filePath).indexes.push(index);
  }

  const pending = [...pendingByPath.values()];
  const downloaded = await downloader(
    pending.map(({ promo, fileName }) => ({ url: promo.imageUrl, fileName })),
    destinationDirectory,
    { format, concurrency: 2, timeoutMs: 10_000 }
  );

  for (let index = 0; index < pending.length; index++) {
    const { promo, filePath, indexes } = pending[index];
    const result = downloaded[index];
    for (const recordIndex of indexes) {
      const item = manifest.promos[recordIndex];
      if (result.ok) {
        records[recordIndex] = {
          productId: item.id ?? null,
          status: 'descargada',
          imageUrl: item.imageUrl,
          sourceUrl: promo.imageUrl,
          filePath: result.filePath,
          bytes: result.bytes,
          contentType: result.contentType,
        };
      } else {
        records[recordIndex] = {
          productId: item.id ?? null,
          status: 'error',
          imageUrl: item.imageUrl,
          error: result.error,
        };
      }
    }
  }

  for (const { index, original } of duplicates) {
    const first = records[original];
    records[index] = {
      ...first,
      productId: manifest.promos[index].id,
      imageUrl: manifest.promos[index].imageUrl,
      status: first.status === 'error' ? 'error' : 'duplicada',
    };
  }

  let registryError = null;
  if (registry) {
    const successes = records.flatMap((record, index) =>
      record.filePath && record.status !== 'duplicada'
        ? [{ promo: manifest.promos[index], filePath: record.filePath, sourceUrl: record.sourceUrl }]
        : []
    );
    try {
      await registry.save(manifest, format, successes);
    } catch (error) {
      registryError = error.message;
    }
  }

  const report = {
    manifestVersion: 1,
    scanRunId: manifest.scanRunId,
    provider: manifest.provider,
    market: manifest.market,
    scanStatus: manifest.scanStatus || { status: 'desconocido' },
    generatedAt: new Date().toISOString(),
    format,
    ...(registryError ? { registryError } : {}),
    results: records,
  };
  const reportName = `image-download-results-${safeFileSegment(manifest.scanRunId)}.json`;
  const reportPath = path.join(destinationDirectory, reportName);
  await writeJsonAtomically(reportPath, report);

  if (registryError) {
    throw new Error(`No se pudo registrar la descarga localmente: ${registryError}. Reporte: ${reportPath}`);
  }
  return {
    reportPath,
    results: records,
    failed: records.filter((record) => record.status === 'error').length,
    incompleteScan: Boolean(
      manifest.scanStatus && manifest.scanStatus.status !== 'completada'
    ),
  };
}

async function main(args) {
  const [manifestPath, format = 'jpg', outputDirectory] = args;
  if (!manifestPath || args.length > 3) {
    throw new Error(
      'Uso: npm run download -- <manifiesto.json> [jpg|png] [carpeta-destino]'
    );
  }

  const result = await processImageManifest(manifestPath, { format, outputDirectory });
  console.log(`Resultado de descargas guardado en: ${result.reportPath}`);
  console.log(
    `Descargadas: ${result.results.filter((item) => item.status === 'descargada').length} | ` +
    `existentes: ${result.results.filter((item) => item.status === 'existente').length} | ` +
    `sin imagen: ${result.results.filter((item) => item.status === 'sin_imagen').length} | ` +
    `fallidas: ${result.failed} | corrida incompleta: ${result.incompleteScan ? 'si' : 'no'}`
  );
  if (result.failed > 0 || result.incompleteScan) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`No se pudo procesar el manifiesto: ${error.message}`);
    process.exitCode = 1;
  });
}
