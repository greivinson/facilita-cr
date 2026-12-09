// Marcas de shop.simon.com cuyo manifiesto comparte el formato de Simon.
// Se usa para no repetir `provider === 'simon'` en varios modulos.
export const SIMON_FAMILY = Object.freeze(['simon', 'simon-aeropostale', 'simon-fossil']);

export function isShopifySimonProvider(provider) {
  return SIMON_FAMILY.includes(String(provider ?? '').trim().toLowerCase());
}
