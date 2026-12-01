import { randomUUID } from 'node:crypto';
import { readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

export function relativePath(root, filePath) {
  const relative = path.relative(root, path.resolve(filePath));
  if (!relative || path.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${path.sep}`)) {
    throw new Error('El archivo debe estar dentro de la carpeta raíz configurada.');
  }
  return relative;
}

export function resolveStoredPath(root, relative) {
  if (typeof relative !== 'string' || path.isAbsolute(relative)) throw new Error('Ruta local inválida en el índice.');
  const resolved = path.resolve(root, relative);
  relativePath(root, resolved);
  return resolved;
}

export async function readIndex(filePath) {
  let contents;
  try {
    contents = await readFile(filePath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
  const data = JSON.parse(contents);
  if (data?.version !== 1 || !data.entries || typeof data.entries !== 'object' || Array.isArray(data.entries)) {
    throw new Error(`Índice local inválido: ${filePath}`);
  }
  return data.entries;
}

export async function writeJson(filePath, data) {
  const temporary = `${filePath}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    await rename(temporary, filePath);
  } catch (error) {
    try { await unlink(temporary); } catch (cleanupError) {
      if (cleanupError.code !== 'ENOENT') console.error('No se pudo limpiar el índice temporal:', cleanupError.message);
    }
    throw error;
  }
}

export async function writeIndex(filePath, entries) {
  await writeJson(filePath, { version: 1, entries });
}
