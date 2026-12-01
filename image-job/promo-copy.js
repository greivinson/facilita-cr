import { askAI } from '../ai-fallback/index.js';

const PHRASES = ['Compra por encargo', 'Descubre este producto', 'Conoce esta oferta'];

export async function makePromoCopy(promo, { ask = askAI } = {}) {
  const prompt = JSON.stringify({ producto: promo.title, categoria: promo.category || '' });
  const instruction = `Elige exactamente una de estas frases: ${JSON.stringify(PHRASES)}. ` +
    'Responde solo JSON con la propiedad "frase". No agregues datos ni afirmaciones.';
  try {
    const result = await ask(prompt, instruction);
    const parsed = JSON.parse(result.text);
    if (!parsed || typeof parsed !== 'object' || !PHRASES.includes(parsed.frase)) {
      throw new Error('Respuesta JSON inválida.');
    }
    return { phrase: parsed.frase, source: 'ia', provider: result.provider, model: result.model };
  } catch (error) {
    console.warn(`⚠️ Texto de IA no disponible para ${promo.id}; se usará texto básico.`);
    return { phrase: PHRASES[0], source: 'respaldo', error: error.name };
  }
}
