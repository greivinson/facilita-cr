import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { readIndex, relativePath, resolveStoredPath, writeIndex } from './local-store.js';

function keyFor(manifest, promo, format) {
  return createHash('sha256').update(JSON.stringify([
    manifest.provider.trim().toLowerCase(), manifest.market.trim().toUpperCase(),
    promo.id, promo.imageUrl, format,
  ])).digest('hex');
}

export function createImageRegistry(rootDirectory, { refresh = false } = {}) {
  const root = path.resolve(rootDirectory);
  const file = path.join(root, '.facilita-originals.json');
  return {
    async find(manifest, format) {
      if (refresh) return new Map();
      const entries = await readIndex(file);
      const result = new Map();
      for (const [index, promo] of manifest.promos.entries()) {
        const entry = entries[keyFor(manifest, promo, format)];
        if (entry) {
          if (typeof entry.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(entry.sha256)) {
            throw new Error('Índice local de imágenes inválido: falta la huella del archivo.');
          }
          result.set(index, { filePath: resolveStoredPath(root, entry.ruta), imageUrl: promo.imageUrl, sha256: entry.sha256 });
        }
      }
      return result;
    },
    async save(manifest, format, downloads) {
      if (!downloads.length) return;
      const entries = await readIndex(file);
      for (const { promo, filePath } of downloads) {
        entries[keyFor(manifest, promo, format)] = {
          ruta: relativePath(root, filePath),
          sha256: createHash('sha256').update(await readFile(filePath)).digest('hex'),
        };
      }
      await writeIndex(file, entries);
    },
  };
}
