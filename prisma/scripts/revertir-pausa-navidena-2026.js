/**
 * ↩️ G-27: revierte prisma/scripts/pausa-navidena-2026.js con sus tablas bk_g27_*.
 *
 * Antes de tocar nada valida que lo creado siga intacto. Si alguna validación falla,
 * aborta sin restaurar nada:
 *   - ninguna reposición se marcó (siguen en PROGRAMADA);
 *   - fecha_inscripcion sigue en el respaldo + el corrimiento (nadie la cambió después);
 *   - los tickets creados siguen PENDIENTE, sin agendar;
 *   - las recuperaciones devueltas siguen PENDIENTE, sin agendar.
 * Luego, en UNA transacción: borra reposiciones, tickets, notificaciones, feriados G-27
 * y reprogramaciones del lote; restaura registros, fecha_inscripcion, links y
 * recuperaciones; y hace DROP de las bk_g27_*.
 *
 *   node --env-file=.env prisma/scripts/revertir-pausa-navidena-2026.js            # dry-run
 *   node --env-file=.env prisma/scripts/revertir-pausa-navidena-2026.js --apply
 */

import { prisma } from '../../src/config/database.config.js';
import { DESCRIPCION_FERIADO, GRUPO_UUID } from './pausa-navidena-2026.js';

class Abortar extends Error {}
class DryRun extends Error {}
const exigir = (condicion, mensaje) => {
  if (!condicion) throw new Abortar(mensaje);
};
const n = (filas) => Number(filas[0]?.n ?? 0);

async function revertir(tx) {
  const [{ existe }] = await tx.$queryRaw`SELECT to_regclass('bk_g27_creados') IS NOT NULL AS existe`;
  exigir(existe, 'No existen las tablas bk_g27_*: la pausa no está aplicada (o ya se revirtió).');

  // ------------------------------------------------------------------ validaciones
  const reposMarcadas = await tx.$queryRaw`
    SELECT r.id, r.estado FROM registros_asistencia r
    JOIN bk_g27_creados c ON c.tabla = 'registros_asistencia' AND c.id = r.id
    WHERE r.estado <> 'PROGRAMADA'`;
  exigir(reposMarcadas.length === 0, `Reposiciones ya marcadas: ${reposMarcadas.map((r) => `#${r.id} ${r.estado}`).join(', ')}.`);

  const fiCambiadas = await tx.$queryRaw`
    SELECT i.id FROM inscripciones i JOIN bk_g27_inscripciones b ON b.inscripcion_id = i.id
    WHERE i.fecha_inscripcion <> b.fecha_inscripcion + make_interval(days => b.dias)`;
  exigir(fiCambiadas.length === 0, `fecha_inscripcion cambió después de la pausa: inscripciones ${fiCambiadas.map((r) => r.id).join(', ')}.`);

  const ticketsUsados = await tx.$queryRaw`
    SELECT r.id FROM recuperaciones r JOIN bk_g27_creados c ON c.tabla = 'recuperaciones' AND c.id = r.id
    WHERE r.estado <> 'PENDIENTE' OR r.fecha_programada IS NOT NULL`;
  exigir(ticketsUsados.length === 0, `Tickets del 08/12 ya usados: ${ticketsUsados.map((r) => `#${r.id}`).join(', ')}.`);

  const recusTocadas = await tx.$queryRaw`
    SELECT r.id FROM recuperaciones r JOIN bk_g27_recuperaciones b ON b.recuperacion_id = r.id
    WHERE r.estado <> 'PENDIENTE' OR r.fecha_programada IS NOT NULL`;
  exigir(recusTocadas.length === 0, `Recuperaciones devueltas que ya se reagendaron: ${recusTocadas.map((r) => `#${r.id}`).join(', ')}.`);

  // ------------------------------------------------------------------ restauración
  const t = {};
  t.reposiciones_borradas = await tx.$executeRaw`
    DELETE FROM registros_asistencia WHERE id IN (SELECT id FROM bk_g27_creados WHERE tabla = 'registros_asistencia')`;
  t.tickets_borrados = await tx.$executeRaw`
    DELETE FROM recuperaciones WHERE id IN (SELECT id FROM bk_g27_creados WHERE tabla = 'recuperaciones')`;
  t.registros_restaurados = await tx.$executeRaw`
    UPDATE registros_asistencia r SET estado = b.estado, comentario = b.comentario, reprogramacion_clase_id = b.reprogramacion_clase_id
    FROM bk_g27_registros b WHERE b.registro_id = r.id`;
  t.inscripciones_restauradas = await tx.$executeRaw`
    UPDATE inscripciones i SET fecha_inscripcion = b.fecha_inscripcion, actualizado_en = now()
    FROM bk_g27_inscripciones b WHERE b.inscripcion_id = i.id`;
  t.links_restaurados = await tx.$executeRaw`
    UPDATE inscripciones_deudas_link l SET fecha_inicio_ciclo = b.fecha_inicio_ciclo, fecha_fin_ciclo = b.fecha_fin_ciclo
    FROM bk_g27_links b WHERE b.link_id = l.id`;
  t.recuperaciones_restauradas = await tx.$executeRaw`
    UPDATE recuperaciones r SET estado = b.estado, horario_destino_id = b.horario_destino_id, fecha_programada = b.fecha_programada
    FROM bk_g27_recuperaciones b WHERE b.recuperacion_id = r.id`;
  t.notificaciones_borradas = await tx.$executeRaw`
    DELETE FROM notificaciones WHERE id IN (SELECT id FROM bk_g27_creados WHERE tabla = 'notificaciones')`;
  t.feriados_borrados = await tx.$executeRaw`
    DELETE FROM feriados WHERE descripcion = ${DESCRIPCION_FERIADO}
      AND id IN (SELECT id FROM bk_g27_creados WHERE tabla = 'feriados')`;
  t.reprogramaciones_borradas = await tx.$executeRaw`
    DELETE FROM reprogramaciones_clases WHERE grupo_uuid = ${GRUPO_UUID}::uuid
      AND id IN (SELECT id FROM bk_g27_creados WHERE tabla = 'reprogramaciones_clases')`;

  const quedan = n(await tx.$queryRaw`SELECT count(*)::int AS n FROM registros_asistencia WHERE reprogramacion_clase_id IN
    (SELECT id FROM reprogramaciones_clases WHERE grupo_uuid = ${GRUPO_UUID}::uuid)`);
  exigir(quedan === 0, `Quedan ${quedan} registros apuntando al lote G-27. Se revierte todo.`);

  for (const tabla of ['bk_g27_registros', 'bk_g27_inscripciones', 'bk_g27_links', 'bk_g27_recuperaciones', 'bk_g27_creados']) {
    await tx.$executeRawUnsafe(`DROP TABLE ${tabla}`);
  }
  return t;
}

const main = async () => {
  const aplicar = process.argv.includes('--apply');
  let totales;
  try {
    await prisma.$transaction(
      async (tx) => {
        totales = await revertir(tx);
        if (!aplicar) throw new DryRun();
      },
      { timeout: 600000, maxWait: 30000 }
    );
    console.log('\n✅ REVERTIDO');
  } catch (error) {
    if (error instanceof DryRun) console.log('\n🔎 DRY-RUN de la reversión (no se escribió nada)');
    else if (error instanceof Abortar) {
      console.error(`\n⛔ ABORTADO, no se restauró nada: ${error.message}`);
      process.exitCode = 1;
      return;
    } else throw error;
  } finally {
    await prisma.$disconnect();
  }
  for (const [k, v] of Object.entries(totales)) console.log(`  ${k.padEnd(30)} ${v}`);
  if (!aplicar) console.log('\nPara revertir: agregar --apply');
};

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
