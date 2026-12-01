export function calculatePriceCRC(priceUsd, config, weightLbs = config.peso_default_lbs) {
  const costoTotalUsd = priceUsd + (weightLbs * config.flete_libra_usd);
  return Math.round(costoTotalUsd * (1 + config.margen_ganancia) * config.tipo_cambio_crc);
}
