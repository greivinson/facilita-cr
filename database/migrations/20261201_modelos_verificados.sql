-- Aplicar una sola vez. No elimina registros; el refresco posterior reemplaza el catálogo.
ALTER TABLE catalogo_modelos_ia ADD COLUMN functional_latency_ms INTEGER;
ALTER TABLE catalogo_modelos_ia ADD COLUMN functional_tested_at TEXT;
ALTER TABLE catalogo_modelos_ia ADD COLUMN kind TEXT NOT NULL DEFAULT 'chat';

-- Rangos anteriores no verificados no forman parte del índice ni de la vista.
CREATE UNIQUE INDEX idx_catalogo_modelos_ia_rango_verificado
  ON catalogo_modelos_ia (provider, priority_rank)
  WHERE active = 1 AND functional_status = 'passed'
    AND functional_tested_at IS NOT NULL AND priority_rank IS NOT NULL;

CREATE VIEW cascada_modelos AS
  SELECT * FROM catalogo_modelos_ia
  WHERE active = 1 AND supports_text = 1 AND is_free = 1 AND kind = 'chat'
    AND context_length >= 8000 AND functional_status = 'passed'
    AND functional_tested_at IS NOT NULL AND functional_latency_ms IS NOT NULL
    AND priority_rank BETWEEN 1 AND 5;
