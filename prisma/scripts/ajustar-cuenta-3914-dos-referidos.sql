-- G-39: Jean Pierre Torres (usuario 175). Tenía dos referidos (beneficio DOS REFERIDOS, S/60)
-- y pagó S/90 (pago 2674, aprobado con monto_real_confirmado 90), pero el descuento no se
-- registró: la cuenta 3914 quedó en S/150, PARCIAL ("Resta: S/ 60.00"). Registra el descuento
-- como lo hace DescuentosAplicadosService.aplicar (descuentos_aplicados 60/60, monto_final
-- 150 -> 90, puente re-repartido 45/45) y deja la cuenta PAGADA (pagado = monto_final = 90).
-- Correr antes del 2027-01-03 (el liquidador de parciales la finalizaría ese día).
--
-- Aborta si la cuenta no está como se diagnosticó o si el resultado no cuadra.
-- Respaldo en bk_cuenta_3914; falla si ya existe (no se aplica dos veces).
--
-- Uso:      psql "$DATABASE_URL" -f prisma/scripts/ajustar-cuenta-3914-dos-referidos.sql
-- Revertir: psql "$DATABASE_URL" -f prisma/scripts/revertir-cuenta-3914-dos-referidos.sql

-- Antes
SELECT c.id, c.alumno_id, c.concepto_id, c.monto_final, c.estado,
       (SELECT sum(monto_pagado) FROM pagos WHERE cuenta_id = c.id AND estado_validacion = 'APROBADO') AS pagado,
       (SELECT string_agg(id || ':' || monto_asignado, ' ' ORDER BY id) FROM inscripciones_deudas_link WHERE cuenta_id = c.id) AS links,
       (SELECT count(*) FROM descuentos_aplicados WHERE cuenta_id = c.id) AS descuentos
FROM cuentas_por_cobrar c WHERE c.id = 3914;

BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM cuentas_por_cobrar
                 WHERE id = 3914 AND alumno_id = 175 AND concepto_id = 7
                   AND monto_final = 150 AND estado = 'PARCIAL') THEN
    RAISE EXCEPTION 'La cuenta 3914 ya no está como se diagnosticó (alumno 175, concepto 7, S/150, PARCIAL).';
  END IF;
  IF (SELECT coalesce(sum(monto_pagado), 0) FROM pagos
      WHERE cuenta_id = 3914 AND estado_validacion = 'APROBADO') <> 90 THEN
    RAISE EXCEPTION 'Lo pagado y aprobado de la cuenta 3914 no es S/90.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pagos WHERE id = 2674 AND cuenta_id = 3914
                   AND monto_pagado = 90 AND estado_validacion = 'APROBADO') THEN
    RAISE EXCEPTION 'El pago 2674 no es S/90 aprobado de la cuenta 3914.';
  END IF;
  IF EXISTS (SELECT 1 FROM pagos WHERE cuenta_id = 3914 AND estado_validacion = 'PENDIENTE') THEN
    RAISE EXCEPTION 'La cuenta 3914 tiene pagos pendientes de validar.';
  END IF;
  IF EXISTS (SELECT 1 FROM descuentos_aplicados WHERE cuenta_id = 3914) THEN
    RAISE EXCEPTION 'La cuenta 3914 ya tiene descuentos aplicados.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM tipos_beneficio
                 WHERE id = 4 AND nombre = 'DOS REFERIDOS' AND es_porcentaje = false AND valor_por_defecto = 60) THEN
    RAISE EXCEPTION 'El tipo de beneficio 4 no es DOS REFERIDOS fijo de S/60.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM administrador WHERE usuario_id = 143) THEN
    RAISE EXCEPTION 'El administrador 143 no existe.';
  END IF;
  IF (SELECT string_agg(id || ':' || monto_asignado, ',' ORDER BY id)
      FROM inscripciones_deudas_link WHERE cuenta_id = 3914) <> '6716:75.00,6717:75.00' THEN
    RAISE EXCEPTION 'Los links de la cuenta 3914 no son 6716 y 6717 a S/75.';
  END IF;
END $$;

-- Respaldo: la fila de la cuenta (link_id NULL) y cada link
CREATE TABLE bk_cuenta_3914 AS
SELECT NULL::int AS link_id, monto_final, estado, actualizado_en, NULL::numeric AS monto_asignado
FROM cuentas_por_cobrar WHERE id = 3914
UNION ALL
SELECT id, NULL, NULL, NULL, monto_asignado
FROM inscripciones_deudas_link WHERE cuenta_id = 3914;

INSERT INTO descuentos_aplicados
  (cuenta_id, tipo_beneficio_id, monto_nominal_aplicado, monto_dinero_descontado, motivo_detalle, aplicado_por, fecha_aplicacion)
VALUES
  (3914, 4, 60, 60, 'G-39: dos referidos, pagó S/90 (pago 2674)', 143, now());

UPDATE cuentas_por_cobrar
SET monto_final = 90, estado = 'PAGADA', actualizado_en = now()
WHERE id = 3914;

-- Mismo reparto que sincronizarPuenteDeuda: partes iguales
UPDATE inscripciones_deudas_link SET monto_asignado = 45 WHERE cuenta_id = 3914;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM cuentas_por_cobrar WHERE id = 3914 AND monto_final = 90 AND estado = 'PAGADA') THEN
    RAISE EXCEPTION 'La cuenta 3914 no quedó en S/90, PAGADA. Se revierte todo.';
  END IF;
  IF (SELECT sum(monto_asignado) FROM inscripciones_deudas_link WHERE cuenta_id = 3914) <> 90 THEN
    RAISE EXCEPTION 'El puente de la 3914 no suma S/90. Se revierte todo.';
  END IF;
  IF (SELECT count(*) FROM descuentos_aplicados WHERE cuenta_id = 3914 AND tipo_beneficio_id = 4
        AND monto_dinero_descontado = 60) <> 1 THEN
    RAISE EXCEPTION 'No quedó exactamente un descuento DOS REFERIDOS de S/60. Se revierte todo.';
  END IF;
  RAISE NOTICE 'Cuenta 3914 ajustada: descuento DOS REFERIDOS S/60, S/90, PAGADA, links 45 / 45.';
END $$;

COMMIT;

-- Después: monto_final = pagado = suma del puente = 90
SELECT c.id, c.monto_final, c.estado,
       (SELECT sum(monto_pagado) FROM pagos WHERE cuenta_id = c.id AND estado_validacion = 'APROBADO') AS pagado,
       (SELECT sum(monto_asignado) FROM inscripciones_deudas_link WHERE cuenta_id = c.id) AS suma_links,
       (SELECT string_agg(id || ':' || tipo_beneficio_id || ':' || monto_dinero_descontado, ' ') FROM descuentos_aplicados WHERE cuenta_id = c.id) AS descuentos
FROM cuentas_por_cobrar c WHERE c.id = 3914;
