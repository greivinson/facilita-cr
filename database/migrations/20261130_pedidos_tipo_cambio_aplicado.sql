-- Solo para bases sin pedidos: no inventar tipos de cambio históricos.
ALTER TABLE pedidos ADD COLUMN tipo_cambio_aplicado REAL NOT NULL;
