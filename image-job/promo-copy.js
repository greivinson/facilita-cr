import { fileURLToPath } from 'node:url';
import { askAI } from '../ai-fallback/index.js';
import { callDeepSeek, deepSeekModelId } from '../ai-fallback/providers/deepseek.js';

if (typeof process.loadEnvFile === 'function') {
  try {
    process.loadEnvFile(fileURLToPath(new URL('../.env', import.meta.url)));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

const PHRASES = ['Compra por encargo', 'Descubre este producto', 'Conoce esta oferta'];
const PROMPT_INSTRUCTION = `Elige exactamente una de estas frases: ${JSON.stringify(PHRASES)}. ` +
  'Responde solo JSON con la propiedad "frase". No agregues datos ni afirmaciones.';

function extractPhrase(text) {
  const raw = String(text ?? '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```$/i, '').trim();
  const candidates = [raw];
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start >= 0 && end > start) candidates.push(raw.slice(start, end + 1));
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && PHRASES.includes(parsed.frase)) return parsed.frase;
    } catch {}
  }
  throw new Error(`La IA no devolvió una frase válida: ${raw.slice(0, 120)}`);
}

function describeError(error) {
  const message = String(error?.message || error || 'Error desconocido')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{20,}|gsk_[A-Za-z0-9_-]{16,})\b/g, '[REDACTED]')
    .replace(/[\r\n]+/g, ' ')
    .slice(0, 240);
  return { name: error?.name || 'Error', message };
}

async function callCascade(prompt) {
  return askAI(prompt, PROMPT_INSTRUCTION);
}

async function callDeepSeekDirect(prompt) {
  const apiKey = process.env.DEEPSEEK_API_KEY;
  if (!apiKey) throw new Error('DEEPSEEK_API_KEY no configurada.');
  return callDeepSeek(prompt, PROMPT_INSTRUCTION, apiKey, [deepSeekModelId(process.env)], { env: process.env });
}

let useDeepSeekFirst = String(process.env.PROMO_COPY_PROVIDER ?? '').trim().toLowerCase() === 'deepseek';

export async function makePromoCopy(promo, { ask = callCascade, askDeepSeek = callDeepSeekDirect } = {}) {
  const prompt = JSON.stringify({ producto: promo.title, categoria: promo.category || '' });
  const errors = [];
  const attempts = useDeepSeekFirst ? [askDeepSeek, ask] : [ask, askDeepSeek];
  for (const attempt of attempts) {
    try {
      const result = await attempt(prompt);
      const phrase = extractPhrase(result.text);
      return { phrase, source: 'ia', provider: result.provider, model: result.model };
    } catch (error) {
      errors.push(describeError(error));
      if (attempt === ask && errors.at(-1).message.includes('catálogo D1')) useDeepSeekFirst = true;
    }
  }
  const detail = errors.map((item) => `${item.name}: ${item.message}`).join(' | ');
  console.warn(`⚠️ Texto de IA no disponible para ${promo.id}; se usará texto básico. ${detail}`);
  return { phrase: PHRASES[0], source: 'respaldo', error: errors.at(-1)?.name || 'Error', errorDetail: detail.slice(0, 600) };
}
