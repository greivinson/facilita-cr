const MAX_DIAGNOSTIC_BODY_BYTES = 4096;
const DIAGNOSTIC_HEADERS = [
  'content-type',
  'date',
  'server',
  'via',
  'retry-after',
  'cf-ray',
  'x-request-id',
  'x-cache',
];
const CHALLENGE_PATTERN =
  /captcha.{0,120}(?:verify|challenge|complete)|verify (?:that )?you(?: are|['’]re)(?: a)? human|verify (?:that )?you are not a robot|checking your browser|checking if the site connection is secure|just a moment\.\.\.|security verification|challenge-platform|cf-chl-/i;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function sanitizeUrl(value) {
  const url = new URL(value);
  for (const key of url.searchParams.keys()) {
    if (/(token|key|auth|session|cookie|secret|signature)/i.test(key)) {
      url.searchParams.set(key, '[REDACTED]');
    }
  }
  return url.toString();
}

function boundedBody(body) {
  if (typeof body === 'string') {
    const bytes = new TextEncoder().encode(body);
    if (bytes.byteLength <= MAX_DIAGNOSTIC_BODY_BYTES) {
      return { body, bodyTruncated: false };
    }
    return {
      body: new TextDecoder().decode(bytes.subarray(0, MAX_DIAGNOSTIC_BODY_BYTES)),
      bodyTruncated: true,
    };
  }
  if (body === null || body === undefined) {
    return { body: '', bodyTruncated: false };
  }
  return boundedBody(JSON.stringify(body));
}

function responseDiagnostics(response, requestUrl, body = '') {
  const headers = {};
  for (const name of DIAGNOSTIC_HEADERS) {
    const value = response.headers.get(name);
    if (value) headers[name] = value.slice(0, 256);
  }
  return {
    status: response.status,
    statusText: response.statusText,
    url: sanitizeUrl(response.url || requestUrl),
    headers,
    ...boundedBody(body),
  };
}

export class HttpRequestError extends Error {
  constructor(message, { url, response, cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'HttpRequestError';
    this.url = url;
    this.response = response;
  }
}

export class HttpAccessDeniedError extends HttpRequestError {
  constructor(message, { url, response, status, challengeDetected = false } = {}) {
    super(message, { url, response });
    this.name = 'HttpAccessDeniedError';
    this.status = status;
    this.challengeDetected = challengeDetected;
  }
}

export function createHttpClient({
  timeoutMs = 10_000,
  minPauseMs = 2_000,
  maxPauseMs = 5_000,
  fetchImpl = globalThis.fetch,
  random = Math.random,
  sleepImpl = sleep,
} = {}) {
  if (typeof fetchImpl !== 'function') throw new TypeError('fetchImpl debe ser una funcion.');

  let lastRequestCompletedAt = null;

  async function waitBeforeRequest() {
    if (lastRequestCompletedAt === null) return;
    const randomPause = minPauseMs + random() * (maxPauseMs - minPauseMs);
    const remaining = lastRequestCompletedAt + randomPause - Date.now();
    if (remaining > 0) await sleepImpl(remaining);
  }

  async function request(url, { headers = {}, method = 'GET', body, readBody = (response) => response.text() } = {}) {
    const targetUrl = new URL(url).toString();
    if (!['GET', 'POST'].includes(method) || (method === 'GET' && body !== undefined)) {
      throw new TypeError('Metodo o cuerpo de solicitud no valido.');
    }
    const requestHeaders = new Headers(headers);
    if (requestHeaders.has('cookie')) {
      throw new TypeError('El cliente no acepta ni persiste cookies de navegador.');
    }

    await waitBeforeRequest();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetchImpl(targetUrl, {
        headers: requestHeaders,
        method,
        body,
        signal: controller.signal,
        credentials: 'omit',
      });

      if (response.status !== 200) {
        const diagnostic = responseDiagnostics(response, targetUrl);
        lastRequestCompletedAt = Date.now();
        return { response, body: null, diagnostic };
      }

      const contentType = response.headers.get('content-type') || '';
      const responseBody = /text\/html/i.test(contentType)
        ? await response.text()
        : await readBody(response);
      lastRequestCompletedAt = Date.now();
      if (
        /text\/html/i.test(contentType) &&
        typeof responseBody === 'string' &&
        CHALLENGE_PATTERN.test(responseBody)
      ) {
        const diagnostic = responseDiagnostics(response, targetUrl, responseBody);
        console.error('⛔ Se detecto una pagina de verificacion. Sale Hunter se detiene; no automatiza la validacion.');
        throw new HttpAccessDeniedError('Se detecto una pagina de verificacion del sitio.', {
          url: diagnostic.url,
          response: diagnostic,
          status: response.status,
          challengeDetected: true,
        });
      }

      return { response, body: responseBody, diagnostic: null };
    } catch (err) {
      if (err instanceof HttpRequestError) throw err;
      throw new HttpRequestError(`Fallo de solicitud HTTP: ${err.message}`, {
        url: sanitizeUrl(targetUrl),
        cause: err,
      });
    } finally {
      lastRequestCompletedAt = Date.now();
      clearTimeout(timer);
    }
  }

  return { request };
}

export const saleHunterHttpClient = createHttpClient();
