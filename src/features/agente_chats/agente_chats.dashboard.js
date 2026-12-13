import { getAgentPool } from '../../config/agentDatabase.config.js';
import { prisma } from '../../config/database.config.js';
import { formatPhonePretty, normalizePhoneKey } from '../../shared/utils/phone.util.js';
import { obtenerIndiceVinculos, invalidarIndiceVinculos, resolverVinculo } from './agente_chats.vinculos.js';

const TZ = 'America/Lima';
const DASHBOARD_TTL_MS = 60_000;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const dashboardCache = new Map();

const buildDateFilter = (fechaDesde, fechaHasta, startIndex = 1) => {
  const params = [];
  const where = [];
  if (fechaDesde && ISO_DATE_RE.test(fechaDesde)) {
    params.push(fechaDesde);
    where.push(`m."createdAt" >= ($${startIndex + params.length - 1}::date::timestamp AT TIME ZONE '${TZ}')`);
  }
  if (fechaHasta && ISO_DATE_RE.test(fechaHasta)) {
    params.push(fechaHasta);
    where.push(`m."createdAt" < (($${startIndex + params.length - 1}::date + 1)::timestamp AT TIME ZONE '${TZ}')`);
  }
  return {
    params,
    whereSql: where.length ? `WHERE ${where.join(' AND ')}` : '',
  };
};

/**
 * Clasifica el estado actual de un alumno en el sistema principal según sus
 * inscripciones, cuentas por cobrar y pagos registrados.
 */
export const clasificarEstadoAlumno = (alumno) => {
  const inscripciones = alumno?.inscripciones ?? [];
  const cuentas = alumno?.cuentas_por_cobrar ?? [];
  const pagos = cuentas.flatMap((c) => c.pagos ?? []);

  let montoPagado = 0;
  let tienePagoAprobado = false;
  let tienePagoPendiente = false;

  for (const p of pagos) {
    if (p.estado_validacion === 'APROBADO') {
      tienePagoAprobado = true;
      montoPagado += Number(p.monto_pagado ?? 0);
    } else if (p.estado_validacion === 'PENDIENTE') {
      tienePagoPendiente = true;
    }
  }

  const tieneInscripcionActiva = inscripciones.some((i) => i.estado === 'ACTIVO');
  const tienePorValidar =
    tienePagoPendiente ||
    inscripciones.some((i) => i.estado === 'POR_VALIDAR') ||
    cuentas.some((c) => c.estado === 'POR_VALIDAR');
  const tienePendientePago =
    inscripciones.some((i) => i.estado === 'PENDIENTE_PAGO') ||
    cuentas.some((c) => c.estado === 'PENDIENTE' || c.estado === 'PARCIAL');

  let estado_sistema = 'SIN_INSCRIPCION';
  if (tienePagoAprobado || tieneInscripcionActiva) {
    estado_sistema = 'PAGADO_ACTIVO';
  } else if (tienePorValidar) {
    estado_sistema = 'POR_VALIDAR';
  } else if (tienePendientePago) {
    estado_sistema = 'PENDIENTE_PAGO';
  }

  return {
    estado_sistema,
    total_inscripciones: inscripciones.length,
    monto_pagado: Number(montoPagado.toFixed(2)),
  };
};

const PRIORIDAD_ESTADO = {
  PAGADO_ACTIVO: 4,
  POR_VALIDAR: 3,
  PENDIENTE_PAGO: 2,
  SIN_INSCRIPCION: 1,
};

const pickBestEstado = (estados) => {
  let mejor = estados[0];
  for (const item of estados) {
    if ((PRIORIDAD_ESTADO[item.estado_sistema] ?? 0) > (PRIORIDAD_ESTADO[mejor.estado_sistema] ?? 0)) {
      mejor = item;
    }
  }
  return mejor;
};

const consultarMetricasAgente = async ({ fechaDesde, fechaHasta }) => {
  const pool = getAgentPool();
  const { params, whereSql } = buildDateFilter(fechaDesde, fechaHasta, 1);

  const threadsSql = `
    WITH msgs AS (
      SELECT
        m."threadId",
        m.role,
        m."createdAt",
        LAG(m.role) OVER w AS prev_role,
        LAG(m."createdAt") OVER w AS prev_at,
        CASE
          WHEN m.role = 'assistant'
           AND (m.content::text LIKE '%gplus-frontend%' OR m.content::text LIKE '%Nueva matrícula%')
          THEN 1 ELSE 0
        END AS tiene_link_web
      FROM agents_messages m
      ${whereSql}
      WINDOW w AS (PARTITION BY m."threadId" ORDER BY m."createdAt", m.id)
    ),
    por_thread AS (
      SELECT
        "threadId" AS thread_id,
        regexp_replace("threadId", '^.*:', '') AS cliente,
        COUNT(*)::int AS total_msgs,
        COUNT(*) FILTER (WHERE role = 'user')::int AS msgs_cliente,
        COUNT(*) FILTER (WHERE role = 'assistant')::int AS msgs_bot,
        MAX(tiene_link_web)::int AS recibio_link_web,
        MAX("createdAt") AS ultimo_mensaje_at
      FROM msgs
      GROUP BY "threadId"
    ),
    tiempos AS (
      SELECT
        ROUND((AVG(EXTRACT(EPOCH FROM ("createdAt" - prev_at)))
          FILTER (WHERE role = 'assistant' AND prev_role = 'user'
                  AND "createdAt" - prev_at BETWEEN interval '0 seconds' AND interval '1 hour'))::numeric, 1) AS prom_seg,
        ROUND((PERCENTILE_CONT(0.95) WITHIN GROUP (
          ORDER BY EXTRACT(EPOCH FROM ("createdAt" - prev_at))
        ) FILTER (WHERE role = 'assistant' AND prev_role = 'user'
                  AND "createdAt" - prev_at BETWEEN interval '0 seconds' AND interval '1 hour'))::numeric, 1) AS p95_seg
      FROM msgs
    )
    SELECT
      pt.*,
      t.prom_seg,
      t.p95_seg
    FROM por_thread pt
    CROSS JOIN tiempos t
    ORDER BY pt.ultimo_mensaje_at DESC
  `;

  const dailyFilter = whereSql
    ? { params, whereSql }
    : {
        params: [],
        whereSql: `WHERE m."createdAt" >= NOW() - interval '30 days'`,
      };

  const dailySql = `
    SELECT
      to_char((m."createdAt" AT TIME ZONE '${TZ}')::date, 'YYYY-MM-DD') AS fecha,
      COUNT(DISTINCT m."threadId")::int AS conversaciones,
      COUNT(*) FILTER (WHERE m.role = 'user')::int AS mensajes_cliente,
      COUNT(*) FILTER (WHERE m.role = 'assistant')::int AS mensajes_bot
    FROM agents_messages m
    ${dailyFilter.whereSql}
    GROUP BY 1
    ORDER BY 1 ASC
  `;

  const hourlySql = `
    WITH por_dia_hora AS (
      SELECT
        EXTRACT(HOUR FROM (m."createdAt" AT TIME ZONE '${TZ}'))::int AS hora,
        (m."createdAt" AT TIME ZONE '${TZ}')::date AS dia,
        COUNT(*) FILTER (WHERE m.role = 'user')::int AS msgs_cliente,
        COUNT(*) FILTER (WHERE m.role = 'assistant')::int AS msgs_bot
      FROM agents_messages m
      ${whereSql}
      GROUP BY 1, 2
    ),
    dias_totales AS (
      SELECT GREATEST(COUNT(DISTINCT (m."createdAt" AT TIME ZONE '${TZ}')::date), 1)::numeric AS total_dias
      FROM agents_messages m
      ${whereSql}
    )
    SELECT
      h.hora,
      lpad(h.hora::text, 2, '0') || 'h' AS label,
      COALESCE(SUM(p.msgs_cliente), 0)::int AS mensajes_cliente,
      COALESCE(SUM(p.msgs_bot), 0)::int AS mensajes_bot,
      COALESCE(SUM(p.msgs_cliente + p.msgs_bot), 0)::int AS total_mensajes,
      ROUND(COALESCE(SUM(p.msgs_cliente), 0)::numeric / dt.total_dias, 1)::float8 AS prom_cliente,
      ROUND(COALESCE(SUM(p.msgs_bot), 0)::numeric / dt.total_dias, 1)::float8 AS prom_bot,
      ROUND(COALESCE(SUM(p.msgs_cliente + p.msgs_bot), 0)::numeric / dt.total_dias, 1)::float8 AS prom_total
    FROM generate_series(0, 23) AS h(hora)
    CROSS JOIN dias_totales dt
    LEFT JOIN por_dia_hora p ON p.hora = h.hora
    GROUP BY h.hora, dt.total_dias
    ORDER BY h.hora ASC
  `;

  const [threadsRes, dailyRes, hourlyRes] = await Promise.all([
    pool.query(threadsSql, params),
    pool.query(dailySql, dailyFilter.params),
    pool.query(hourlySql, params),
  ]);

  return {
    threads: threadsRes.rows,
    actividad_diaria: dailyRes.rows,
    actividad_por_hora: hourlyRes.rows,
  };
};

const calcularDashboard = async ({ fechaDesde, fechaHasta }) => {
  const [{ threads, actividad_diaria, actividad_por_hora }, indice] = await Promise.all([
    consultarMetricasAgente({ fechaDesde, fechaHasta }),
    obtenerIndiceVinculos(),
  ]);

  let totalMensajes = 0;
  let mensajesCliente = 0;
  let mensajesBot = 0;
  let conRespuestaCliente = 0;
  let conTelefonoVisible = 0;
  let sinTelefonoMeta = 0;
  let recibieronLinkWeb = 0;

  const matchedThreads = [];
  const alumnoIdsSet = new Set();

  for (const row of threads) {
    totalMensajes += row.total_msgs;
    mensajesCliente += row.msgs_cliente;
    mensajesBot += row.msgs_bot;

    if (row.msgs_cliente >= 2 || row.total_msgs >= 3) conRespuestaCliente += 1;
    if (row.recibio_link_web > 0) recibieronLinkWeb += 1;

    const esMetaSinTel = row.cliente.startsWith('PE.');
    if (esMetaSinTel) {
      sinTelefonoMeta += 1;
    } else if (/^[0-9]{7,}$/.test(row.cliente)) {
      conTelefonoVisible += 1;
    }

    const claveWaId = normalizePhoneKey(row.cliente);
    const vinculo = resolverVinculo(indice, { claveWaId });
    if (vinculo && vinculo.coincidencias.length > 0) {
      for (const c of vinculo.coincidencias) {
        alumnoIdsSet.add(c.alumno_id);
      }
      matchedThreads.push({ row, vinculo });
    }
  }

  const alumnoIds = [...alumnoIdsSet];
  const alumnosData = alumnoIds.length
    ? await prisma.alumnos.findMany({
        where: { usuario_id: { in: alumnoIds } },
        select: {
          usuario_id: true,
          inscripciones: { select: { id: true, estado: true } },
          cuentas_por_cobrar: {
            select: {
              id: true,
              estado: true,
              pagos: { select: { id: true, monto_pagado: true, estado_validacion: true } },
            },
          },
        },
      })
    : [];

  const estadoPorAlumno = new Map();
  const pagosAprobadosUnicos = new Map();

  for (const al of alumnosData) {
    estadoPorAlumno.set(al.usuario_id, clasificarEstadoAlumno(al));
    for (const cta of al.cuentas_por_cobrar ?? []) {
      for (const p of cta.pagos ?? []) {
        if (p.estado_validacion === 'APROBADO' && !pagosAprobadosUnicos.has(p.id)) {
          pagosAprobadosUnicos.set(p.id, Number(p.monto_pagado ?? 0));
        }
      }
    }
  }

  const conteoEstados = {
    PAGADO_ACTIVO: 0,
    POR_VALIDAR: 0,
    PENDIENTE_PAGO: 0,
    SIN_INSCRIPCION: 0,
  };

  let conInscripcion = 0;
  const leadsMatcheados = [];

  for (const { row, vinculo } of matchedThreads) {
    const estadosCoincidentes = vinculo.coincidencias.map((c) => ({
      coincidencia: c,
      ...(estadoPorAlumno.get(c.alumno_id) ?? {
        estado_sistema: 'SIN_INSCRIPCION',
        total_inscripciones: 0,
        monto_pagado: 0,
      }),
    }));
    const mejor = pickBestEstado(estadosCoincidentes);
    conteoEstados[mejor.estado_sistema] += 1;
    if (mejor.total_inscripciones > 0) conInscripcion += 1;

    if (leadsMatcheados.length < 100) {
      leadsMatcheados.push({
        thread_id: row.thread_id,
        wa_id: row.cliente,
        telefono: formatPhonePretty(row.cliente) ?? row.cliente,
        alumno_id: mejor.coincidencia.alumno_id,
        nombre: mejor.coincidencia.nombre,
        tipo_vinculo: mejor.coincidencia.tipo,
        contacto: mejor.coincidencia.contacto ?? null,
        estado_sistema: mejor.estado_sistema,
        total_inscripciones: mejor.total_inscripciones,
        monto_pagado: mejor.monto_pagado,
        total_msgs: row.total_msgs,
        recibio_link_web: row.recibio_link_web > 0,
        ultimo_mensaje_at: row.ultimo_mensaje_at,
      });
    }
  }

  let totalRecaudado = 0;
  for (const monto of pagosAprobadosUnicos.values()) {
    totalRecaudado += monto;
  }

  const totalConversaciones = threads.length;
  const totalMatcheados = matchedThreads.length;
  const promSeg = threads[0]?.prom_seg != null ? Number(threads[0].prom_seg) : null;
  const p95Seg = threads[0]?.p95_seg != null ? Number(threads[0].p95_seg) : null;

  return {
    filtros: {
      fechaDesde: fechaDesde || null,
      fechaHasta: fechaHasta || null,
    },
    funnel: {
      total_conversaciones: totalConversaciones,
      con_respuesta_cliente: conRespuestaCliente,
      con_telefono_visible: conTelefonoVisible,
      sin_telefono_meta: sinTelefonoMeta,
      recibieron_link_web: recibieronLinkWeb,
      registrados_en_sistema: totalMatcheados,
      con_inscripcion: conInscripcion,
      pagados_activos: conteoEstados.PAGADO_ACTIVO,
    },
    estados_sistema: {
      ...conteoEstados,
      contacto_suelto: Math.max(0, totalConversaciones - totalMatcheados),
    },
    rendimiento_bot: {
      total_mensajes: totalMensajes,
      mensajes_cliente: mensajesCliente,
      mensajes_bot: mensajesBot,
      promedio_msgs_por_chat: totalConversaciones
        ? Number((totalMensajes / totalConversaciones).toFixed(1))
        : 0,
      tiempo_respuesta_prom_seg: promSeg,
      tiempo_respuesta_p95_seg: p95Seg,
      total_recaudado: Number(totalRecaudado.toFixed(2)),
      tasa_registro_pct: totalConversaciones
        ? Number(((totalMatcheados / totalConversaciones) * 100).toFixed(1))
        : 0,
      tasa_pago_pct: totalConversaciones
        ? Number(((conteoEstados.PAGADO_ACTIVO / totalConversaciones) * 100).toFixed(1))
        : 0,
    },
    actividad_diaria,
    actividad_por_hora,
    leads_matcheados: leadsMatcheados,
  };
};

export const obtenerDashboardRendimiento = async ({ fechaDesde, fechaHasta, forceRefresh = false } = {}) => {
  const cacheKey = `${fechaDesde || ''}|${fechaHasta || ''}`;
  if (!forceRefresh) {
    const cached = dashboardCache.get(cacheKey);
    if (cached && cached.expira > Date.now()) {
      return cached.data;
    }
  } else {
    invalidarIndiceVinculos();
  }

  const data = await calcularDashboard({ fechaDesde, fechaHasta });
  dashboardCache.set(cacheKey, { data, expira: Date.now() + DASHBOARD_TTL_MS });
  return data;
};
