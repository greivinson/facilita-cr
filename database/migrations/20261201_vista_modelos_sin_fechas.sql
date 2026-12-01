-- Aplicar después de 20261201_modelos_verificados.sql.
-- La creación del índice falla si hay rangos activos duplicados para un proveedor.
DROP INDEX idx_catalogo_modelos_ia_rango_verificado;
CREATE UNIQUE INDEX idx_catalogo_modelos_ia_rango_verificado
  ON catalogo_modelos_ia (provider, priority_rank)
  WHERE active = 1 AND functional_status = 'passed' AND priority_rank IS NOT NULL;

DROP VIEW cascada_modelos;
CREATE VIEW cascada_modelos AS
  SELECT * FROM catalogo_modelos_ia
  WHERE active = 1 AND supports_text = 1 AND is_free = 1 AND kind = 'chat'
    AND context_length >= 8000 AND functional_status = 'passed'
    AND priority_rank BETWEEN 1 AND 5;
