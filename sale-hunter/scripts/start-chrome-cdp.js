import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

async function cdpReady(port) {
  let response;
  try {
    response = await fetch(`http://127.0.0.1:${port}/json/version`, {
      signal: AbortSignal.timeout(1_000),
    });
  } catch (error) {
    if (error.cause?.code === 'ECONNREFUSED') return false;
    throw new Error('No se pudo comprobar el puerto CDP local.', { cause: error });
  }
  if (!response.ok) throw new Error(`El puerto CDP respondió HTTP ${response.status}.`);
  const info = await response.json();
  if (!info.Browser?.startsWith('Chrome/') || !info.webSocketDebuggerUrl) {
    throw new Error('El puerto está ocupado por un servicio que no es Chrome CDP.');
  }
  return true;
}

export async function startChromeCdp({
  port = 9222,
  profile = 'C:\\chrome-debug',
  chromePath,
} = {}) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Puerto CDP inválido.');
  if (await cdpReady(port)) return { started: false, port };

  const candidates = chromePath ? [chromePath] : [
    process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'Google', 'Chrome', 'Application', 'chrome.exe'),
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ].filter(Boolean);
  const executable = candidates.find((candidate) => existsSync(candidate));
  if (!executable) throw new Error('No se encontró Google Chrome en las ubicaciones habituales.');

  const child = spawn(executable, [
    '--remote-debugging-address=127.0.0.1',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
  ], { detached: true, stdio: 'ignore' });
  await new Promise((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });
  child.unref();
  for (let attempt = 0; attempt < 30; attempt++) {
    if (await cdpReady(port)) return { started: true, port };
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error('Chrome no habilitó CDP. Comprueba que el perfil no esté abierto en otro proceso.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  startChromeCdp()
    .then(({ started, port }) => {
      console.log(started
        ? `Chrome con CDP iniciado en 127.0.0.1:${port}.`
        : `Chrome con CDP ya está disponible en 127.0.0.1:${port}.`);
    })
    .catch((error) => {
      console.error(`No se pudo iniciar Chrome con CDP: ${error.message}`);
      process.exitCode = 1;
    });
}
