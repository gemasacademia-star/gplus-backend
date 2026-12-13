-- Revierte prisma/scripts/corregir-clases-individuales-25.sql: devuelve las cuentas 3513-3524,
-- los pagos 2334-2345 y los links 5991-6002 a lo guardado en bk_g25_clases_individuales
-- (S/4.17) y borra esa tabla. Solo si siguen como los dejó la corrección (S/25, PAGADA /
-- APROBADO, sin pagos ni descuentos nuevos); si no, aborta y no restaura nada.
--
-- Uso: psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f prisma/scripts/revertir-clases-individuales-25.sql

BEGIN;

DO $$
BEGIN
  IF to_regclass('bk_g25_clases_individuales') IS NULL THEN
    RAISE EXCEPTION 'No existe bk_g25_clases_individuales: la corrección no está aplicada. No se revierte.';
  END IF;
  IF (SELECT count(*) FROM cuentas_por_cobrar
      WHERE id BETWEEN 3513 AND 3524 AND monto_final = 25 AND estado = 'PAGADA') <> 12
     OR (SELECT count(*) FROM pagos
         WHERE id BETWEEN 2334 AND 2345 AND cuenta_id = id - 2334 + 3513
           AND monto_pagado = 25 AND estado_validacion = 'APROBADO') <> 12
     OR (SELECT count(*) FROM inscripciones_deudas_link
         WHERE id BETWEEN 5991 AND 6002 AND cuenta_id = id - 5991 + 3513 AND monto_asignado = 25) <> 12 THEN
    RAISE EXCEPTION 'Las cuentas, pagos o links ya no están como los dejó la corrección (S/25). No se revierte.';
  END IF;
  IF EXISTS (SELECT 1 FROM pagos WHERE cuenta_id BETWEEN 3513 AND 3524 AND id NOT BETWEEN 2334 AND 2345)
     OR EXISTS (SELECT 1 FROM descuentos_aplicados WHERE cuenta_id BETWEEN 3513 AND 3524) THEN
    RAISE EXCEPTION 'Las cuentas 3513-3524 tienen pagos o descuentos nuevos. No se revierte.';
  END IF;
END $$;

UPDATE cuentas_por_cobrar c SET monto_final = b.monto, actualizado_en = b.actualizado_en
FROM bk_g25_clases_individuales b WHERE b.tabla = 'cuenta' AND c.id = b.id;
UPDATE pagos p SET monto_pagado = b.monto
FROM bk_g25_clases_individuales b WHERE b.tabla = 'pago' AND p.id = b.id;
UPDATE inscripciones_deudas_link l SET monto_asignado = b.monto
FROM bk_g25_clases_individuales b WHERE b.tabla = 'link' AND l.id = b.id;

DO $$
DECLARE
  s_pagos numeric; s_cuentas numeric; s_links numeric;
BEGIN
  SELECT sum(monto_pagado) INTO s_pagos FROM pagos WHERE id BETWEEN 2334 AND 2345;
  SELECT sum(monto_final) INTO s_cuentas FROM cuentas_por_cobrar WHERE id BETWEEN 3513 AND 3524;
  SELECT sum(monto_asignado) INTO s_links FROM inscripciones_deudas_link WHERE cuenta_id BETWEEN 3513 AND 3524;
  IF s_pagos IS DISTINCT FROM 50.04 OR s_cuentas IS DISTINCT FROM 50.04 OR s_links IS DISTINCT FROM 50.04 THEN
    RAISE EXCEPTION 'La restauración no cuadra: pagos %, cuentas %, links % (esperado 50.04). Se revierte todo.', s_pagos, s_cuentas, s_links;
  END IF;
  RAISE NOTICE 'G-25 revertido: 12 cuentas, pagos y links en S/4.17; total %.', s_pagos;
END $$;

DROP TABLE bk_g25_clases_individuales;

COMMIT;
