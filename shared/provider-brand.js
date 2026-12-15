// Marcas de shop.simon.com cuyo manifiesto comparte el formato de Simon.
// Se usa para no repetir `provider === 'simon'` en varios modulos.
// 'simon' se conserva para los manifiestos historicos de Coach anteriores a la estandarizacion.
export const SIMON_FAMILY = Object.freeze([
  'simon', 'simon-coach', 'simon-aeropostale', 'simon-fossil', 'simon-michael-kors',
  'simon-guess', 'simon-puma',
]);

export function isShopifySimonProvider(provider) {
  return SIMON_FAMILY.includes(String(provider ?? '').trim().toLowerCase());
}
