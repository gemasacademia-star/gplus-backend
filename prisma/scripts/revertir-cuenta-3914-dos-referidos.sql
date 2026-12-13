-- Revierte prisma/scripts/ajustar-cuenta-3914-dos-referidos.sql: borra el descuento DOS
-- REFERIDOS de la cuenta 3914, devuelve cuenta y links a lo guardado en bk_cuenta_3914 y
-- borra esa tabla. Solo si la cuenta sigue como la dejó el ajuste (S/90, PAGADA, sin pagos
-- nuevos, un único descuento); si no, aborta y no restaura nada.
--
-- Uso: psql "$DATABASE_URL" -f prisma/scripts/revertir-cuenta-3914-dos-referidos.sql

BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM cuentas_por_cobrar WHERE id = 3914 AND monto_final = 90 AND estado = 'PAGADA') THEN
    RAISE EXCEPTION 'La cuenta 3914 ya no está como la dejó el ajuste. No se revierte.';
  END IF;
  IF (SELECT coalesce(sum(monto_pagado), 0) FROM pagos WHERE cuenta_id = 3914) <> 90 THEN
    RAISE EXCEPTION 'La cuenta 3914 tiene pagos nuevos desde el ajuste. No se revierte.';
  END IF;
  IF (SELECT count(*) FROM descuentos_aplicados WHERE cuenta_id = 3914) <> 1
     OR NOT EXISTS (SELECT 1 FROM descuentos_aplicados WHERE cuenta_id = 3914 AND tipo_beneficio_id = 4
                      AND motivo_detalle LIKE 'G-39:%') THEN
    RAISE EXCEPTION 'La cuenta 3914 no tiene solo el descuento del ajuste G-39. No se revierte.';
  END IF;
END $$;

DELETE FROM descuentos_aplicados WHERE cuenta_id = 3914 AND tipo_beneficio_id = 4 AND motivo_detalle LIKE 'G-39:%';

UPDATE cuentas_por_cobrar c
SET monto_final = b.monto_final, estado = b.estado, actualizado_en = b.actualizado_en
FROM bk_cuenta_3914 b
WHERE c.id = 3914 AND b.link_id IS NULL;

UPDATE inscripciones_deudas_link l
SET monto_asignado = b.monto_asignado
FROM bk_cuenta_3914 b
WHERE l.id = b.link_id;

DO $$
DECLARE
  respaldados int;
  restaurados int;
BEGIN
  SELECT count(*) INTO respaldados FROM bk_cuenta_3914 WHERE link_id IS NOT NULL;
  SELECT count(*) INTO restaurados
  FROM inscripciones_deudas_link l JOIN bk_cuenta_3914 b ON b.link_id = l.id
  WHERE l.monto_asignado = b.monto_asignado;
  IF restaurados <> respaldados
     OR EXISTS (SELECT 1 FROM descuentos_aplicados WHERE cuenta_id = 3914)
     OR NOT EXISTS (SELECT 1 FROM cuentas_por_cobrar c JOIN bk_cuenta_3914 b ON b.link_id IS NULL
                    WHERE c.id = 3914 AND c.monto_final = b.monto_final AND c.estado = b.estado) THEN
    RAISE EXCEPTION 'La restauración no cuadra con el respaldo. Se revierte todo.';
  END IF;
  RAISE NOTICE 'Cuenta 3914 restaurada (% links, descuento borrado).', restaurados;
END $$;

DROP TABLE bk_cuenta_3914;

COMMIT;
