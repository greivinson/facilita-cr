import { randomUUID } from 'node:crypto';
import { rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchBrowserContext } from '../shared/browser.js';

const SALE_HUNTER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SESSION_PATH = path.join(SALE_HUNTER_DIR, 'session.json');
const DEFAULT_URL = 'https://www.adidas.com/us/sale';
const BUILD_ID_PATTERN = /^[a-zA-Z0-9_-]+$/;
const VERIFICATION_PATTERN =
  /captcha.{0,120}(?:verify|challenge|complete)|checking your browser|checking if the site connection is secure|security verification|challenge-platform|cf-chl-/i;

function getTargetUrl() {
  let url;
  try {
    url = new URL(process.env.ADIDAS_SESSION_URL || DEFAULT_URL);
  } catch {
    throw new Error('ADIDAS_SESSION_URL debe ser una URL HTTPS válida.');
  }
  if (url.protocol !== 'https:') {
    throw new Error('ADIDAS_SESSION_URL debe usar HTTPS.');
  }
  if (url.username || url.password) {
    throw new Error('ADIDAS_SESSION_URL no debe incluir credenciales.');
  }
  return url;
}

async function writeSessionAtomically(session) {
  const temporaryPath = path.join(
    SALE_HUNTER_DIR,
    `.session-${process.pid}-${randomUUID()}.tmp`
  );
  try {
    await writeFile(temporaryPath, `${JSON.stringify(session, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    await rename(temporaryPath, SESSION_PATH);
  } catch (err) {
    await rm(temporaryPath, { force: true });
    throw new Error('No se pudo guardar sale-hunter/session.json.', { cause: err });
  }
}

async function refreshSession() {
  const targetUrl = getTargetUrl();
  let browserSession;
  let page;
  try {
    browserSession = await launchBrowserContext();
    page = await browserSession.context.newPage();
    let navigationHeadersPromise = Promise.resolve({});

    page.on('request', (request) => {
      if (!request.isNavigationRequest()) return;
      if (new URL(request.url()).origin === targetUrl.origin) {
        navigationHeadersPromise = Promise.all([
          request.headerValue('user-agent'),
          request.headerValue('accept-language'),
        ]).then(([userAgent, acceptLanguage]) => ({ userAgent, acceptLanguage }));
      }
    });

    let response;
    try {
      response = await page.goto(targetUrl.toString(), {
        waitUntil: browserSession.connectedOverCdp ? 'domcontentloaded' : 'networkidle',
      });
    } catch (err) {
      throw new Error(`No se pudo cargar la página configurada (${err.name}).`, { cause: err });
    }
    if (!response || response.status() !== 200) {
      throw new Error(
        `La navegación no devolvió HTTP 200 (${response?.status() ?? 'sin respuesta'}); session.json no se modificó.`
      );
    }

    try {
      await page.waitForFunction(
        () => (document.body?.innerText.length ?? 0) > 0,
        null,
        { timeout: 30_000 }
      );
    } catch (err) {
      if (err.name !== 'TimeoutError') throw err;
      throw new Error(
        'La página no mostró contenido visible en 30 segundos; session.json no se modificó.',
        { cause: err }
      );
    }

    const pageData = await page.evaluate((verificationPattern) => ({
      buildId: window._NEXT_DATA_?.buildId ?? window.__NEXT_DATA__?.buildId,
      userAgent: navigator.userAgent,
      acceptLanguage: navigator.language,
      visibleTextLength: document.body?.innerText.length ?? 0,
      verificationDetected: new RegExp(verificationPattern, 'i')
        .test(document.body?.innerText || ''),
    }), VERIFICATION_PATTERN.source);
    const navigationHeaders = await navigationHeadersPromise;
    if (pageData.verificationDetected) {
      throw new Error('La página requiere una verificación; no se modificó session.json.');
    }
    if (pageData.visibleTextLength === 0) {
      throw new Error('La página no mostró contenido visible; no se modificó session.json.');
    }

    let rawBuildId = pageData.buildId;
    if (typeof rawBuildId !== 'string' || !rawBuildId.trim()) {
      const html = await page.content();
      rawBuildId =
        html.match(/"buildId"\s*:\s*"([a-zA-Z0-9_-]+)"/)?.[1] ??
        html.match(/\/_next\/static\/([a-zA-Z0-9_-]+)\/_buildManifest\.js/)?.[1];
    }
    const buildId = typeof rawBuildId === 'string' ? rawBuildId.trim() : '';
    if (buildId && !BUILD_ID_PATTERN.test(buildId)) {
      throw new Error('La página expuso un buildId inválido; session.json no se modificó.');
    }

    const headers = {
      'User-Agent': navigationHeaders.userAgent || pageData.userAgent,
      'Accept-Language': navigationHeaders.acceptLanguage || pageData.acceptLanguage,
      'Referer': page.url(),
      'Accept': 'application/json, text/plain, */*',
      'x-nextjs-data': '1',
    };
    if (Object.values(headers).some((value) => typeof value !== 'string' || !value.trim())) {
      throw new Error('No se pudieron obtener todas las cabeceras requeridas; session.json no se modificó.');
    }
    const referer = new URL(headers.Referer);
    referer.username = '';
    referer.password = '';
    referer.search = '';
    referer.hash = '';
    headers.Referer = referer.toString();

    await writeSessionAtomically({
      headers,
      ...(buildId ? { buildId } : {}),
    });
    console.log('session.json actualizado correctamente.');
  } finally {
    if (browserSession) await browserSession.close(page);
  }
}

refreshSession().catch((err) => {
  console.error(`No se pudo actualizar session.json: ${err.message}`);
  process.exitCode = 1;
});
