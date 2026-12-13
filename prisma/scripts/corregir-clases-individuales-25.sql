-- G-25: el 30/10 se inscribieron 12 clases individuales con el cálculo viejo (25/6 = S/4.17
-- por clase). El dueño confirmó S/25 por clase. Pone 25.00 en las cuentas 3513-3524
-- (monto_final), los pagos 2334-2345 (monto_pagado) y sus links 5991-6002 (monto_asignado).
--   Karen Urteaga Aragon (531):      cuentas 3513-3518, pagos 2334-2339, links 5991-5996
--   Luis Dany Rodriguez Perez (497): cuentas 3519-3524, pagos 2340-2345, links 5997-6002
-- Las clases son de noviembre: el Balance de noviembre sube S/249.96 (50.04 -> 300.00) y lo
-- cobrado por fecha de pago (octubre) también sube S/249.96.
--
-- Aborta si algo no está como se diagnosticó o si el resultado no cuadra.
-- Respaldo en bk_g25_clases_individuales; falla si ya existe (no se aplica dos veces).
--
-- Uso:      psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f prisma/scripts/corregir-clases-individuales-25.sql
-- Revertir: psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f prisma/scripts/revertir-clases-individuales-25.sql

-- Antes
SELECT c.id AS cuenta, c.alumno_id, c.monto_final, c.estado,
       p.id AS pago, p.monto_pagado, p.estado_validacion,
       l.id AS link, l.monto_asignado
FROM cuentas_por_cobrar c
LEFT JOIN pagos p ON p.cuenta_id = c.id
LEFT JOIN inscripciones_deudas_link l ON l.cuenta_id = c.id
WHERE c.id BETWEEN 3513 AND 3524
ORDER BY c.id;

BEGIN;

DO $$
BEGIN
  IF (SELECT count(*) FROM cuentas_por_cobrar
      WHERE id BETWEEN 3513 AND 3524 AND concepto_id = 5 AND monto_final = 4.17 AND estado = 'PAGADA'
        AND alumno_id = CASE WHEN id <= 3518 THEN 531 ELSE 497 END) <> 12 THEN
    RAISE EXCEPTION 'Las cuentas 3513-3524 no son las 12 diagnosticadas (concepto 5, S/4.17, PAGADA, alumnos 531/497).';
  END IF;
  IF (SELECT count(*) FROM pagos
      WHERE id BETWEEN 2334 AND 2345 AND cuenta_id = id - 2334 + 3513
        AND monto_pagado = 4.17 AND estado_validacion = 'APROBADO') <> 12 THEN
    RAISE EXCEPTION 'Los pagos 2334-2345 no son S/4.17 aprobados, uno por cuenta.';
  END IF;
  IF EXISTS (SELECT 1 FROM pagos WHERE cuenta_id BETWEEN 3513 AND 3524 AND id NOT BETWEEN 2334 AND 2345) THEN
    RAISE EXCEPTION 'Las cuentas 3513-3524 tienen otros pagos.';
  END IF;
  IF (SELECT count(*) FROM inscripciones_deudas_link WHERE cuenta_id BETWEEN 3513 AND 3524) <> 12
     OR (SELECT count(*) FROM inscripciones_deudas_link
         WHERE id BETWEEN 5991 AND 6002 AND cuenta_id = id - 5991 + 3513 AND monto_asignado = 4.17) <> 12 THEN
    RAISE EXCEPTION 'Los links de las cuentas 3513-3524 no son 5991-6002 a S/4.17, uno por cuenta.';
  END IF;
  IF EXISTS (SELECT 1 FROM descuentos_aplicados WHERE cuenta_id BETWEEN 3513 AND 3524) THEN
    RAISE EXCEPTION 'Las cuentas 3513-3524 tienen descuentos aplicados.';
  END IF;
END $$;

CREATE TABLE bk_g25_clases_individuales AS
SELECT 'cuenta'::text AS tabla, id, monto_final AS monto, actualizado_en
FROM cuentas_por_cobrar WHERE id BETWEEN 3513 AND 3524
UNION ALL
SELECT 'pago', id, monto_pagado, NULL FROM pagos WHERE id BETWEEN 2334 AND 2345
UNION ALL
SELECT 'link', id, monto_asignado, NULL FROM inscripciones_deudas_link WHERE id BETWEEN 5991 AND 6002;

UPDATE pagos SET monto_pagado = 25 WHERE id BETWEEN 2334 AND 2345;
UPDATE cuentas_por_cobrar SET monto_final = 25, actualizado_en = now() WHERE id BETWEEN 3513 AND 3524;
UPDATE inscripciones_deudas_link SET monto_asignado = 25 WHERE id BETWEEN 5991 AND 6002;

DO $$
DECLARE
  s_pagos numeric; s_cuentas numeric; s_links numeric;
BEGIN
  SELECT sum(monto_pagado) INTO s_pagos FROM pagos WHERE id BETWEEN 2334 AND 2345 AND estado_validacion = 'APROBADO';
  SELECT sum(monto_final) INTO s_cuentas FROM cuentas_por_cobrar WHERE id BETWEEN 3513 AND 3524 AND estado = 'PAGADA';
  SELECT sum(monto_asignado) INTO s_links FROM inscripciones_deudas_link WHERE cuenta_id BETWEEN 3513 AND 3524;
  IF s_pagos IS DISTINCT FROM 300.00 OR s_cuentas IS DISTINCT FROM 300.00 OR s_links IS DISTINCT FROM 300.00
     OR (SELECT count(*) FROM bk_g25_clases_individuales) <> 36 THEN
    RAISE EXCEPTION 'No cuadra: pagos %, cuentas %, links % (esperado 300.00). Se revierte todo.', s_pagos, s_cuentas, s_links;
  END IF;
  RAISE NOTICE 'G-25 aplicado: 12 cuentas, pagos y links en S/25; total %.', s_pagos;
END $$;

COMMIT;

-- Después
SELECT (SELECT sum(monto_final) FROM cuentas_por_cobrar WHERE id BETWEEN 3513 AND 3524) AS cuentas,
       (SELECT sum(monto_pagado) FROM pagos WHERE id BETWEEN 2334 AND 2345) AS pagos,
       (SELECT sum(monto_asignado) FROM inscripciones_deudas_link WHERE cuenta_id BETWEEN 3513 AND 3524) AS links;
