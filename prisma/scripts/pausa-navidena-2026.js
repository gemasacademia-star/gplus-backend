/**
 * =================================================================
 * 🎄 G-27: PAUSA NAVIDEÑA 2026 (sin clases del 21/12/2026 al 03/01/2027)
 * =================================================================
 *
 * Regla del dueño: último entrenamiento el dom 20/12, se vuelve el lun 04/01, en TODAS
 * las sedes. Las clases de la pausa son recuperables: el ciclo se "congela" y las que
 * faltan se completan desde el 04/01 en los mismos días y horarios. Incluye la clase del
 * 08/12 que no se dictó (horarios 21, 22, 25, 26, 27, 35 y 36).
 *
 * En UNA transacción y en este orden:
 *   1. Reprograma las clases de la pausa y las del 08/12 sin ticket (una fila de
 *      reprogramaciones_clases por horario y fecha, es_masiva = false para que el
 *      sincronizador y la reversión de la UI no las toquen). Las clases movidas quedan
 *      REPROGRAMADO con [NO_RECUPERABLE] (si alguien las marca FALTA no generan ticket).
 *   2. Crea la reposición de cada una en su MISMO horario, desde el día siguiente a la
 *      última clase de la inscripción, saltando la pausa, los feriados y los días que ya
 *      tienen registro (calcularFechasPorConteo). Van como PROGRAMADA: son clases
 *      normales (recuperables si falta) y optimizarFechasReposicion no las mueve.
 *   3. Ciclos del 08/12 ya cerrados: un ticket de recuperación por clase.
 *   4. Corre fecha_inscripcion (VERDUGO, WhatsApp, próxima fecha de pago) lo que haga
 *      falta para cubrir la pausa y las reposiciones; el mismo corrimiento para todo el
 *      paquete. El link (inicio del ciclo, mes del Balance) NO se toca.
 *   5. Devuelve a PENDIENTE las recuperaciones agendadas dentro de la pausa.
 *   6. Recién después bloquea la pausa: inserta en feriados las fechas que falten.
 *   7. Una sola notificación por alumno con el resumen.
 *
 * Respaldo en tablas bk_g27_* (dentro de la misma transacción) para
 * prisma/scripts/revertir-pausa-navidena-2026.js. Falla si ya se aplicó.
 *
 * Uso:
 *   node --env-file=.env prisma/scripts/pausa-navidena-2026.js --admin=<usuario_id>            # dry-run
 *   node --env-file=.env prisma/scripts/pausa-navidena-2026.js --admin=<usuario_id> --apply    # aplica
 *
 * El dry-run ejecuta todo dentro de la transacción y la revierte: el reporte es
 * exactamente lo que se escribiría.
 */

import { pathToFileURL } from 'node:url';
import { prisma } from '../../src/config/database.config.js';
import { calcularFechasPorConteo } from '../../src/shared/utils/clase-fecha.util.js';
import { cargarFeriadosActivos, buscarFeriado, claveDiaDesdeFecha, claveDiaLima } from '../../src/shared/utils/feriado.util.js';
import { ESTADOS_CLASE_VIGENTE } from '../../src/shared/utils/reprogramacion-ciclo.util.js';
import { cargarSlotsRecuperacion } from '../../src/shared/utils/recuperacion-slot.util.js';
import { detectarChoquesCiclo } from '../../src/features/asistencia/asistencia.service.js';
import { esIndividual } from '../../src/shared/utils/tipo-inscripcion.util.js';
import { formatFechaEs, formatHoraUTC } from '../../src/shared/utils/date.util.js';

export const PAUSA = { desde: '2026-12-21', hasta: '2027-01-03' };
export const FECHA_0812 = '2026-12-08';
export const HORARIOS_0812 = [21, 22, 25, 26, 27, 35, 36];
export const GRUPO_UUID = '00000000-0000-4000-8000-000000002027';
export const DESCRIPCION_FERIADO = 'Pausa navideña (G-27)';
const MOTIVO_PAUSA = 'Pausa navideña (G-27)';
const MOTIVO_0812 = 'Clase no dictada el 08/12 (G-27)';
const ULTIMO_DIA_CICLO = 29;
const DIAS_SEMANA = { 0: 'Dom', 1: 'Lun', 2: 'Mar', 3: 'Mié', 4: 'Jue', 5: 'Vie', 6: 'Sáb', 7: 'Dom' };

// ------------------------------------------------------------------ fechas puras

const MS_DIA = 86400000;
export const dbDate = (clave) => new Date(`${clave}T00:00:00.000Z`);
export const sumarDias = (clave, dias) => new Date(dbDate(clave).getTime() + dias * MS_DIA).toISOString().slice(0, 10);
export const diasEntre = (desde, hasta) => Math.round((dbDate(hasta) - dbDate(desde)) / MS_DIA);
// clase-fecha.util.js trabaja a mediodía LOCAL: la clave sale con getters locales.
const claveLocal = (d) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const mediodiaLocal = (clave) => new Date(`${clave}T12:00:00`);
export const enPausa = (clave) => clave >= PAUSA.desde && clave <= PAUSA.hasta;
const ddmm = (clave) => `${clave.slice(8, 10)}/${clave.slice(5, 7)}`;

/**
 * Fechas de reposición de una inscripción: `cantidad` ocurrencias de su día de semana
 * desde el día siguiente a `despuesDe`, saltando la pausa, los feriados y los días con
 * registro. Reusa calcularFechasPorConteo (la misma regla del cambio de horario).
 */
export const planificarReposiciones = ({ despuesDe, diaSemana, cantidad, ocupadas = new Set(), esFeriado = () => false }) =>
  calcularFechasPorConteo(mediodiaLocal(sumarDias(despuesDe, 1)), diaSemana, cantidad, {
    esFeriado: (d) => {
      const clave = claveLocal(d);
      return enPausa(clave) || ocupadas.has(clave) || esFeriado(clave);
    },
  }).map(claveLocal);

/**
 * Días que se corre fecha_inscripcion: lo que el ciclo [inicio, inicio + 29] se solapa
 * con la pausa (el ciclo se congela) o lo que falta para llegar a la última reposición,
 * lo que sea mayor.
 */
export const calcularCorrimiento = ({ inicio, ultimaReposicion }) => {
  const corte = sumarDias(inicio, ULTIMO_DIA_CICLO);
  const desde = inicio > PAUSA.desde ? inicio : PAUSA.desde;
  const hasta = corte < PAUSA.hasta ? corte : PAUSA.hasta;
  const solape = hasta >= desde ? diasEntre(desde, hasta) + 1 : 0;
  const hastaReposicion = ultimaReposicion ? diasEntre(corte, ultimaReposicion) : 0;
  return Math.max(0, solape, hastaReposicion);
};

/** El mismo corrimiento para todas las inscripciones de un paquete: el mayor. */
export const corrimientoPorPaquete = (items) => {
  const porPaquete = new Map();
  for (const { paquete, dias } of items) porPaquete.set(paquete, Math.max(porPaquete.get(paquete) ?? 0, dias));
  return porPaquete;
};

// ------------------------------------------------------------------ consultas

const SELECT_CLASE = {
  id: true,
  fecha: true,
  estado: true,
  comentario: true,
  reprogramacion_clase_id: true,
  inscripcion_id: true,
  inscripciones: {
    select: {
      id: true,
      alumno_id: true,
      estado: true,
      tipo_inscripcion: true,
      fecha_inscripcion: true,
      id_grupo_transaccion: true,
      horarios_clases: {
        select: {
          id: true,
          dia_semana: true,
          hora_inicio: true,
          hora_fin: true,
          coordinador_id: true,
          canchas: { select: { sedes: { select: { nombre: true } } } },
        },
      },
      alumnos: { select: { usuarios: { select: { nombres: true, apellidos: true } } } },
    },
  },
};

class Abortar extends Error {}
class DryRun extends Error {}

const exigir = (condicion, mensaje) => {
  if (!condicion) throw new Abortar(mensaje);
};

const nombreAlumno = (insc) => {
  const u = insc.alumnos?.usuarios;
  return u ? `${u.nombres} ${u.apellidos}` : `alumno ${insc.alumno_id}`;
};
const etiquetaHorario = (h) =>
  `${DIAS_SEMANA[h.dia_semana] ?? h.dia_semana} ${formatHoraUTC(h.hora_inicio)} ${h.canchas?.sedes?.nombre ?? ''}`.trim();

// ------------------------------------------------------------------ proceso

export async function ejecutarPausa({ aplicar, adminId }) {
  const hoy = claveDiaLima();
  exigir(Number.isInteger(adminId) && adminId > 0, 'Falta --admin=<usuario_id> (quien figura como autor de la reprogramación).');
  if (aplicar) exigir(hoy < PAUSA.desde, `Hoy es ${hoy}: --apply solo antes del ${PAUSA.desde}.`);

  const reporte = { aplicado: false, hoy, alumnos: new Map(), totales: {}, porHorario: new Map(), avisos: [] };

  try {
    await prisma.$transaction(
      async (tx) => {
        await procesar(tx, { adminId, reporte });
        if (!aplicar) throw new DryRun();
      },
      { timeout: 600000, maxWait: 30000 }
    );
    reporte.aplicado = true;
  } catch (error) {
    if (!(error instanceof DryRun)) throw error;
  }
  return reporte;
}

async function procesar(tx, { adminId, reporte }) {
  // ---------------------------------------------------------------- 0. guardas
  exigir(await tx.administrador.findUnique({ where: { usuario_id: adminId } }), `El usuario ${adminId} no es administrador.`);
  exigir(
    !(await tx.reprogramaciones_clases.findFirst({ where: { grupo_uuid: GRUPO_UUID } })),
    'La pausa navideña ya se aplicó (existe el lote de reprogramaciones G-27).'
  );
  const [{ existe }] = await tx.$queryRaw`SELECT to_regclass('bk_g27_creados') IS NOT NULL AS existe`;
  exigir(!existe, 'Ya existen las tablas bk_g27_*: la pausa se aplicó y no se revirtió.');
  exigir(
    (await tx.feriados.count({ where: { descripcion: DESCRIPCION_FERIADO } })) === 0,
    `Ya hay feriados "${DESCRIPCION_FERIADO}": la pausa se aplicó.`
  );

  const rangoPausa = { gte: dbDate(PAUSA.desde), lte: dbDate(PAUSA.hasta) };
  const marcadas = await tx.registros_asistencia.findMany({
    where: { fecha: rangoPausa, estado: { in: ['PRESENTE', 'FALTA'] }, inscripciones: { estado: 'ACTIVO' } },
    select: { id: true },
  });
  exigir(marcadas.length === 0, `Hay ${marcadas.length} clases de la pausa ya marcadas (ids ${marcadas.map((m) => m.id).join(', ')}).`);

  // ---------------------------------------------------------------- 1. qué se mueve
  const clasesPausa = await tx.registros_asistencia.findMany({
    where: { fecha: rangoPausa, estado: { in: ['PROGRAMADA', 'PENDIENTE'] }, inscripciones: { estado: 'ACTIVO' } },
    select: SELECT_CLASE,
    orderBy: [{ fecha: 'asc' }, { id: 'asc' }],
  });

  const ya0812 = await tx.registros_asistencia.count({
    where: { fecha: dbDate(FECHA_0812), estado: 'REPROGRAMADO', inscripciones: { horario_id: { in: HORARIOS_0812 } } },
  });
  exigir(ya0812 === 0, `El 08/12 ya tiene ${ya0812} clases REPROGRAMADO en los horarios ${HORARIOS_0812.join(', ')}: revisar antes de aplicar.`);

  const candidatas0812 = await tx.registros_asistencia.findMany({
    where: { fecha: dbDate(FECHA_0812), estado: { in: ['PROGRAMADA', 'FALTA'] }, inscripciones: { horario_id: { in: HORARIOS_0812 } } },
    select: SELECT_CLASE,
    orderBy: { id: 'asc' },
  });
  const conTicket = new Set(
    (
      await tx.recuperaciones.findMany({
        where: { registro_asistencia_id: { in: candidatas0812.map((c) => c.id) } },
        select: { registro_asistencia_id: true },
      })
    ).map((r) => r.registro_asistencia_id)
  );
  const clases0812 = candidatas0812.filter((c) => !conTicket.has(c.id));
  const reponer0812 = clases0812.filter((c) => c.inscripciones.estado === 'ACTIVO');
  const ticket0812 = clases0812.filter((c) => c.inscripciones.estado !== 'ACTIVO');

  const aReponer = [...clasesPausa, ...reponer0812];
  const movidas = [...aReponer, ...ticket0812];

  // Una fila de reprogramaciones_clases por horario y fecha.
  const gruposRepro = new Map();
  for (const c of movidas) {
    const clave = `${c.inscripciones.horarios_clases.id}|${claveDiaDesdeFecha(c.fecha)}`;
    if (!gruposRepro.has(clave)) gruposRepro.set(clave, { horario: c.inscripciones.horarios_clases, fecha: claveDiaDesdeFecha(c.fecha) });
  }
  const conflictos = await tx.reprogramaciones_clases.findMany({
    where: {
      OR: [...gruposRepro.values()].map((g) => ({ horario_id: g.horario.id, fecha_origen: dbDate(g.fecha), fecha_destino: dbDate(g.fecha) })),
    },
    select: { id: true, horario_id: true, fecha_origen: true },
  });
  exigir(
    conflictos.length === 0,
    `Ya hay reprogramaciones para esos horarios y fechas: ${conflictos.map((c) => `#${c.id} h${c.horario_id} ${claveDiaDesdeFecha(c.fecha_origen)}`).join(', ')}.`
  );

  // ---------------------------------------------------------------- 2. plan de reposiciones
  const indiceFeriados = await cargarFeriadosActivos(tx);
  const esFeriado = (clave) => !!buscarFeriado(clave, indiceFeriados);

  const porInscripcion = new Map();
  for (const c of aReponer) {
    if (!porInscripcion.has(c.inscripcion_id)) porInscripcion.set(c.inscripcion_id, { insc: c.inscripciones, clases: [] });
    porInscripcion.get(c.inscripcion_id).clases.push(c);
  }
  const idsMovidas = new Set(movidas.map((c) => c.id));
  const registrosDe = await tx.registros_asistencia.findMany({
    where: { inscripcion_id: { in: [...porInscripcion.keys()] } },
    select: { id: true, inscripcion_id: true, fecha: true, estado: true },
  });

  const planes = [];
  for (const [inscripcionId, { insc, clases }] of porInscripcion) {
    const propios = registrosDe.filter((r) => r.inscripcion_id === inscripcionId);
    const ocupadas = new Set(propios.map((r) => claveDiaDesdeFecha(r.fecha)));
    const vigentesQueQuedan = propios
      .filter((r) => !idsMovidas.has(r.id) && ESTADOS_CLASE_VIGENTE.includes(r.estado))
      .map((r) => claveDiaDesdeFecha(r.fecha))
      .sort();
    const movidasOrden = [...clases].sort((a, b) => a.fecha - b.fecha);
    const despuesDe = [vigentesQueQuedan.at(-1), claveDiaDesdeFecha(movidasOrden.at(-1).fecha)].filter(Boolean).sort().at(-1);
    const fechas = planificarReposiciones({
      despuesDe,
      diaSemana: insc.horarios_clases.dia_semana,
      cantidad: movidasOrden.length,
      ocupadas,
      esFeriado,
    });
    planes.push({ inscripcionId, insc, movidas: movidasOrden, fechas });
  }

  // BL-010: ninguna reposición puede pisar una recuperación ya agendada.
  for (const alumnoId of new Set(planes.map((p) => p.insc.alumno_id))) {
    const indice = await cargarSlotsRecuperacion(tx, alumnoId);
    for (const p of planes.filter((x) => x.insc.alumno_id === alumnoId)) {
      const choques = detectarChoquesCiclo({
        fechas: p.fechas.map(dbDate),
        horaInicio: p.insc.horarios_clases.hora_inicio,
        indiceRecuperaciones: indice,
      });
      exigir(choques.length === 0, `Inscripción ${p.inscripcionId}: la reposición choca con la recuperación #${choques[0]?.recuperacion_id} (${choques[0]?.fecha}).`);
    }
  }

  // ---------------------------------------------------------------- 3. respaldo
  await tx.$executeRawUnsafe(`CREATE TABLE bk_g27_registros (registro_id int PRIMARY KEY, estado varchar(20), comentario text, reprogramacion_clase_id int)`);
  await tx.$executeRawUnsafe(`CREATE TABLE bk_g27_inscripciones (inscripcion_id int PRIMARY KEY, fecha_inscripcion timestamp(6), dias int NOT NULL)`);
  await tx.$executeRawUnsafe(`CREATE TABLE bk_g27_links (link_id int PRIMARY KEY, fecha_inicio_ciclo date, fecha_fin_ciclo date)`);
  await tx.$executeRawUnsafe(`CREATE TABLE bk_g27_recuperaciones (recuperacion_id int PRIMARY KEY, estado varchar(20), horario_destino_id int, fecha_programada date)`);
  await tx.$executeRawUnsafe(`CREATE TABLE bk_g27_creados (tabla text NOT NULL, id int NOT NULL, PRIMARY KEY (tabla, id))`);
  const creado = (tabla, id) => tx.$executeRaw`INSERT INTO bk_g27_creados (tabla, id) VALUES (${tabla}, ${id})`;

  const idsRespaldo = movidas.map((c) => c.id);
  await tx.$executeRaw`INSERT INTO bk_g27_registros SELECT id, estado, comentario, reprogramacion_clase_id FROM registros_asistencia WHERE id = ANY(${idsRespaldo}::int[])`;

  // ---------------------------------------------------------------- 4. reprogramaciones
  const reproPorGrupo = new Map();
  for (const [clave, g] of gruposRepro) {
    const repro = await tx.reprogramaciones_clases.create({
      data: {
        horario_id: g.horario.id,
        fecha_origen: dbDate(g.fecha),
        fecha_destino: dbDate(g.fecha),
        hora_inicio_destino: formatHoraUTC(g.horario.hora_inicio),
        hora_fin_destino: formatHoraUTC(g.horario.hora_fin),
        motivo: g.fecha === FECHA_0812 ? MOTIVO_0812 : MOTIVO_PAUSA,
        creado_por: adminId,
        es_masiva: false,
        estado: 'ACTIVO',
        grupo_uuid: GRUPO_UUID,
      },
    });
    await creado('reprogramaciones_clases', repro.id);
    reproPorGrupo.set(clave, repro.id);
  }
  const reproDe = (c) => reproPorGrupo.get(`${c.inscripciones.horarios_clases.id}|${claveDiaDesdeFecha(c.fecha)}`);

  // ---------------------------------------------------------------- 5. mover + reponer
  const alumno = (insc) => {
    if (!reporte.alumnos.has(insc.alumno_id)) {
      reporte.alumnos.set(insc.alumno_id, { nombre: nombreAlumno(insc), movidas: [], tickets: [], recuperaciones: [], cortes: [] });
    }
    return reporte.alumnos.get(insc.alumno_id);
  };
  const contarHorario = (h, campo) => {
    const k = etiquetaHorario(h);
    const fila = reporte.porHorario.get(k) ?? { reposiciones: 0, tickets: 0 };
    fila[campo] += 1;
    reporte.porHorario.set(k, fila);
  };

  let reposicionesCreadas = 0;
  for (const p of planes) {
    for (let i = 0; i < p.movidas.length; i++) {
      const c = p.movidas[i];
      const original = claveDiaDesdeFecha(c.fecha);
      const nueva = p.fechas[i];
      const motivo = original === FECHA_0812 ? 'clase no dictada' : 'pausa navideña';
      await tx.registros_asistencia.update({
        where: { id: c.id },
        data: {
          estado: 'REPROGRAMADO',
          reprogramacion_clase_id: reproDe(c),
          comentario: `[NO_RECUPERABLE] ${motivo} (G-27): repuesta el ${formatFechaEs(dbDate(nueva))}`,
        },
      });
      const repo = await tx.registros_asistencia.create({
        data: {
          inscripcion_id: p.inscripcionId,
          fecha: dbDate(nueva),
          fecha_original: c.fecha,
          estado: 'PROGRAMADA',
          reprogramacion_clase_id: reproDe(c),
          registrado_por: p.insc.horarios_clases.coordinador_id,
          comentario: `Reposición (G-27) de la clase del ${formatFechaEs(c.fecha)} (${motivo})`,
        },
      });
      await creado('registros_asistencia', repo.id);
      reposicionesCreadas += 1;
      alumno(p.insc).movidas.push({ original, nueva, horario: etiquetaHorario(p.insc.horarios_clases) });
      contarHorario(p.insc.horarios_clases, 'reposiciones');
    }

    // Una clase suelta nace cerrada el día de su clase (BL-001): el link la sigue.
    if (esIndividual(p.insc)) {
      const link = await tx.inscripciones_deudas_link.findFirst({
        where: { inscripcion_id: p.inscripcionId, fecha_inicio_ciclo: p.movidas[0].fecha },
      });
      if (link) {
        await tx.$executeRaw`INSERT INTO bk_g27_links SELECT id, fecha_inicio_ciclo, fecha_fin_ciclo FROM inscripciones_deudas_link WHERE id = ${link.id}`;
        await tx.inscripciones_deudas_link.update({
          where: { id: link.id },
          data: { fecha_inicio_ciclo: dbDate(p.fechas[0]), fecha_fin_ciclo: dbDate(p.fechas[0]) },
        });
      }
      reporte.avisos.push(`Clase suelta movida (revisar aforo): inscripción ${p.inscripcionId}, ${nombreAlumno(p.insc)}, ${ddmm(claveDiaDesdeFecha(p.movidas[0].fecha))} -> ${ddmm(p.fechas[0])}.`);
    }
  }

  // ---------------------------------------------------------------- 6. tickets del 08/12 (ciclos cerrados)
  for (const c of ticket0812) {
    const ticket = await tx.recuperaciones.create({
      data: {
        alumno_id: c.inscripciones.alumno_id,
        fecha_falta: c.fecha,
        motivo_falta: 'CLASE_NO_DICTADA',
        estado: 'PENDIENTE',
        es_por_lesion: false,
        registro_asistencia_id: c.id,
      },
    });
    await creado('recuperaciones', ticket.id);
    await tx.registros_asistencia.update({
      where: { id: c.id },
      data: {
        estado: 'REPROGRAMADO',
        reprogramacion_clase_id: reproDe(c),
        comentario: `[NO_RECUPERABLE] clase no dictada (G-27): compensada con el ticket #${ticket.id}`,
      },
    });
    alumno(c.inscripciones).tickets.push({ id: ticket.id, horario: etiquetaHorario(c.inscripciones.horarios_clases) });
    contarHorario(c.inscripciones.horarios_clases, 'tickets');
  }

  // ---------------------------------------------------------------- 7. ciclo (fecha_inscripcion)
  const regulares = planes.filter((p) => !esIndividual(p.insc));
  const claveFi = (fi) => claveDiaLima(fi);
  const paqueteDe = (insc) => insc.id_grupo_transaccion ?? `insc-${insc.id}`;
  const porPaquete = corrimientoPorPaquete(
    regulares.map((p) => ({
      paquete: paqueteDe(p.insc),
      dias: calcularCorrimiento({ inicio: claveFi(p.insc.fecha_inscripcion), ultimaReposicion: p.fechas.at(-1) }),
    }))
  );
  // Las hermanas del paquete sin clases movidas también se corren: si no, el VERDUGO
  // las cerraría antes y la renovación del paquete quedaría partida.
  const grupos = [...porPaquete.keys()].filter((k) => !k.startsWith('insc-'));
  const hermanas = await tx.inscripciones.findMany({
    where: { estado: 'ACTIVO', tipo_inscripcion: { not: 'INDIVIDUAL' }, id_grupo_transaccion: { in: grupos } },
    select: { id: true, alumno_id: true, fecha_inscripcion: true, id_grupo_transaccion: true },
  });
  const aCorrer = new Map(hermanas.map((i) => [i.id, i]));
  for (const p of regulares) aCorrer.set(p.insc.id, p.insc);

  let inscripcionesCorridas = 0;
  for (const insc of aCorrer.values()) {
    const dias = porPaquete.get(paqueteDe(insc)) ?? 0;
    if (dias <= 0) continue;
    await tx.$executeRaw`INSERT INTO bk_g27_inscripciones SELECT id, fecha_inscripcion, ${dias}::int FROM inscripciones WHERE id = ${insc.id}`;
    const nueva = new Date(insc.fecha_inscripcion.getTime() + dias * MS_DIA);
    await tx.inscripciones.update({ where: { id: insc.id }, data: { fecha_inscripcion: nueva, actualizado_en: new Date() } });
    inscripcionesCorridas += 1;
    const antes = sumarDias(claveFi(insc.fecha_inscripcion), ULTIMO_DIA_CICLO);
    const fila = reporte.alumnos.get(insc.alumno_id);
    if (fila && !fila.cortes.some((x) => x.antes === antes)) fila.cortes.push({ antes, despues: sumarDias(antes, dias), dias });
  }

  // Ninguna reposición puede quedar después del nuevo corte.
  for (const p of regulares) {
    const dias = porPaquete.get(paqueteDe(p.insc)) ?? 0;
    const corte = sumarDias(sumarDias(claveFi(p.insc.fecha_inscripcion), dias), ULTIMO_DIA_CICLO);
    exigir(p.fechas.at(-1) <= corte, `Inscripción ${p.inscripcionId}: reposición ${p.fechas.at(-1)} después del corte ${corte}. Se revierte todo.`);
  }

  // ---------------------------------------------------------------- 8. recuperaciones agendadas en la pausa
  const recus = await tx.recuperaciones.findMany({
    where: { estado: 'PROGRAMADA', fecha_programada: rangoPausa },
    include: { alumnos: { select: { usuarios: { select: { nombres: true, apellidos: true } } } } },
  });
  for (const r of recus) {
    await tx.$executeRaw`INSERT INTO bk_g27_recuperaciones SELECT id, estado, horario_destino_id, fecha_programada FROM recuperaciones WHERE id = ${r.id}`;
    // Mismos tres campos que cancelarRecuperacion (recuperacion.service.js).
    await tx.recuperaciones.update({ where: { id: r.id }, data: { estado: 'PENDIENTE', horario_destino_id: null, fecha_programada: null } });
    if (!reporte.alumnos.has(r.alumno_id)) {
      const u = r.alumnos?.usuarios;
      reporte.alumnos.set(r.alumno_id, { nombre: u ? `${u.nombres} ${u.apellidos}` : `alumno ${r.alumno_id}`, movidas: [], tickets: [], recuperaciones: [], cortes: [] });
    }
    reporte.alumnos.get(r.alumno_id).recuperaciones.push({ id: r.id, fecha: claveDiaDesdeFecha(r.fecha_programada) });
  }

  // ---------------------------------------------------------------- 9. bloquear la pausa (recién ahora)
  const existentes = new Set((await tx.feriados.findMany({ where: { fecha: rangoPausa }, select: { fecha: true } })).map((f) => claveDiaDesdeFecha(f.fecha)));
  let feriadosCreados = 0;
  for (let clave = PAUSA.desde; clave <= PAUSA.hasta; clave = sumarDias(clave, 1)) {
    if (existentes.has(clave)) continue;
    const f = await tx.feriados.create({ data: { fecha: dbDate(clave), descripcion: DESCRIPCION_FERIADO, activo: true } });
    await creado('feriados', f.id);
    feriadosCreados += 1;
  }
  if (existentes.size) reporte.avisos.push(`Feriados que ya existían en la pausa (no se tocan): ${[...existentes].sort().join(', ')}.`);

  // ---------------------------------------------------------------- 10. una notificación por alumno
  let notificaciones = 0;
  for (const [alumnoId, a] of reporte.alumnos) {
    const partes = ['Del 21/12 al 03/01 no hay clases por la pausa navideña; volvemos el lunes 04/01.'];
    const porHorario = new Map();
    for (const m of a.movidas) {
      if (!porHorario.has(m.horario)) porHorario.set(m.horario, []);
      porHorario.get(m.horario).push(m);
    }
    for (const [horario, ms] of porHorario) {
      partes.push(`Tus clases de ${horario} del ${ms.map((m) => ddmm(m.original)).join(', ')} pasan al ${ms.map((m) => ddmm(m.nueva)).join(', ')}.`);
    }
    for (const c of a.cortes) partes.push(`Tu fecha de corte pasa del ${ddmm(c.antes)} al ${ddmm(c.despues)}.`);
    for (const t of a.tickets) partes.push(`Por la clase del 08/12 (${t.horario}) que no se dictó tienes un ticket de recuperación.`);
    for (const r of a.recuperaciones) partes.push(`Tu recuperación del ${ddmm(r.fecha)} se canceló y el ticket volvió a tus pendientes.`);
    const n = await tx.notificaciones.create({
      data: { alumno_id: alumnoId, titulo: '🎄 Pausa navideña', mensaje: partes.join(' '), tipo: 'INFO', categoria: 'CLASES' },
    });
    await creado('notificaciones', n.id);
    notificaciones += 1;
  }

  // ---------------------------------------------------------------- 11. verificación antes del commit
  const vigentesEnPausa = await tx.registros_asistencia.count({
    where: { fecha: rangoPausa, estado: { in: [...ESTADOS_CLASE_VIGENTE] }, inscripciones: { estado: 'ACTIVO' } },
  });
  exigir(vigentesEnPausa === 0, `Quedaron ${vigentesEnPausa} clases vigentes dentro de la pausa. Se revierte todo.`);
  exigir(reposicionesCreadas === aReponer.length, `Reposiciones ${reposicionesCreadas} != clases movidas ${aReponer.length}. Se revierte todo.`);
  exigir(planes.every((p) => p.fechas.every((f) => !enPausa(f))), 'Una reposición cayó dentro de la pausa. Se revierte todo.');
  exigir(
    planes.every((p) => p.fechas.every((f) => dbDate(f).getUTCDay() === Number(p.insc.horarios_clases.dia_semana) % 7)),
    'Una reposición no cayó en el día de su horario. Se revierte todo.'
  );
  exigir(notificaciones === reporte.alumnos.size, 'No quedó exactamente una notificación por alumno. Se revierte todo.');
  exigir((await tx.recuperaciones.count({ where: { estado: 'PROGRAMADA', fecha_programada: rangoPausa } })) === 0, 'Quedan recuperaciones agendadas en la pausa. Se revierte todo.');

  reporte.totales = {
    clases_pausa: clasesPausa.length,
    reposiciones_0812: reponer0812.length,
    tickets_0812: ticket0812.length,
    falta_0812_con_ticket_sin_tocar: conTicket.size,
    reposiciones: reposicionesCreadas,
    reprogramaciones: gruposRepro.size,
    inscripciones_corridas: inscripcionesCorridas,
    recuperaciones_devueltas: recus.length,
    feriados_creados: feriadosCreados,
    notificaciones,
  };
}

// ------------------------------------------------------------------ reporte

const imprimir = (r) => {
  console.log(`\n${r.aplicado ? '✅ APLICADO' : '🔎 DRY-RUN (no se escribió nada)'} · hoy ${r.hoy}`);
  console.log('\nTotales:');
  for (const [k, v] of Object.entries(r.totales)) console.log(`  ${k.padEnd(34)} ${v}`);

  console.log('\nPor horario (reposiciones / tickets):');
  for (const [k, v] of [...r.porHorario].sort()) console.log(`  ${k.padEnd(48)} ${v.reposiciones} / ${v.tickets}`);

  const largos = [...r.alumnos].filter(([, a]) => a.cortes.some((c) => c.dias > 14));
  console.log(`\n⚠️  Alumnos con fecha_inscripcion corrida más de 14 días (${largos.length}), revisar:`);
  for (const [id, a] of largos) console.log(`  #${id} ${a.nombre}: ${a.cortes.map((c) => `${c.antes} -> ${c.despues} (+${c.dias})`).join('; ')}`);

  console.log(`\nDetalle por alumno (${r.alumnos.size}):`);
  for (const [id, a] of [...r.alumnos].sort((x, y) => x[1].nombre.localeCompare(y[1].nombre))) {
    console.log(`  #${id} ${a.nombre}`);
    for (const m of a.movidas) console.log(`     ${m.horario}: ${m.original} -> ${m.nueva}`);
    for (const c of a.cortes) console.log(`     corte ${c.antes} -> ${c.despues} (+${c.dias})`);
    for (const t of a.tickets) console.log(`     ticket 08/12 #${t.id} (${t.horario})`);
    for (const x of a.recuperaciones) console.log(`     recuperación #${x.id} del ${x.fecha} devuelta a PENDIENTE`);
  }
  if (r.avisos.length) {
    console.log('\nAvisos:');
    r.avisos.forEach((a) => console.log(`  - ${a}`));
  }
  if (!r.aplicado) console.log('\nPara aplicar: agregar --apply');
};

const main = async () => {
  const aplicar = process.argv.includes('--apply');
  const adminId = Number.parseInt(process.argv.find((a) => a.startsWith('--admin='))?.split('=')[1], 10);
  try {
    imprimir(await ejecutarPausa({ aplicar, adminId }));
  } catch (error) {
    if (error instanceof Abortar) {
      console.error(`\n⛔ ABORTADO, no se escribió nada: ${error.message}`);
      process.exitCode = 1;
    } else throw error;
  } finally {
    await prisma.$disconnect();
  }
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
