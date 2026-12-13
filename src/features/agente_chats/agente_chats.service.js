import { getAgentPool } from '../../config/agentDatabase.config.js';
import { formatPhonePretty, normalizePhoneKey } from '../../shared/utils/phone.util.js';
import { obtenerIndiceVinculos, clavesPorNombre, resolverVinculo } from './agente_chats.vinculos.js';

const TZ = 'America/Lima';
export const TIPOS_FILTRO = ['todos', 'alumnos', 'sueltos', 'sin_telefono'];

const ZONAS_VALUES_SQL = `
  ('Miraflores','miraflores'), ('Surco','surco'), ('San Miguel','san miguel'),
  ('Magdalena','magdalena'), ('Jesús María','jes[uú]s mar[ií]a'), ('Breña','bre[ñn]a'),
  ('Callao','callao'), ('Bellavista','bellavista'), ('San Borja','san borja'),
  ('San Isidro','san isidro'), ('La Molina','la molina'), ('Lince','lince'),
  ('Pueblo Libre','pueblo libre'), ('San Martín de Porres','san mart[ií]n de porres|\\ysmp\\y'),
  ('San Juan de Lurigancho','san juan de lurigancho|\\ysjl\\y'), ('Los Olivos','los olivos'),
  ('Comas','\\ycomas\\y'), ('Independencia','independencia'), ('Rímac','r[ií]mac'),
  ('Cercado de Lima','cercado|centro de lima'), ('Ate','\\yate\\y'),
  ('Chorrillos','chorrillos'), ('Barranco','barranco'), ('Surquillo','surquillo'),
  ('La Victoria','la victoria'), ('Villa El Salvador','villa el salvador|\\yves\\y'),
  ('Ventanilla','ventanilla'), ('Puente Piedra','puente piedra')
`;

/**
 * Clave de teléfono calculada en SQL. Misma regla que normalizePhoneKey() en JS:
 * 51 + 9 dígitos => los 9 dígitos; otro número (>= 7 dígitos) => dígitos completos; PE.* => NULL.
 */
const claveSql = (cliente) => `
  CASE
    WHEN ${cliente} ~ '^51[0-9]{9}$' THEN substr(${cliente}, 3)
    WHEN ${cliente} ~ '^[0-9]{7,}$' THEN ${cliente}
  END`;

const CLIENTE_SQL_FIELDS = `
  CASE
    WHEN c.cliente ~ '^51[0-9]{9}$' THEN '+51 ' || substr(c.cliente,3,3) || ' ' || substr(c.cliente,6,3) || ' ' || substr(c.cliente,9,3)
    WHEN c.cliente ~ '^[0-9]+$'     THEN '+' || c.cliente
  END AS telefono,
  CASE
    WHEN c.cliente ~ '^51[0-9]{9}$' THEN 'Perú'
    WHEN c.cliente ~ '^1[0-9]{10}$' THEN 'EE.UU./Canadá (+1)'
    WHEN c.cliente ~ '^[0-9]+$'     THEN 'Otro país'
    WHEN c.cliente LIKE 'PE.%'      THEN 'Perú (usuario Meta sin teléfono visible)'
    ELSE 'Desconocido'
  END AS pais_o_tipo_id
`;

/** Móvil peruano escrito en el chat: 9xx xxx xxx, con o sin +51, separado por espacios o guiones. */
export const TELEFONO_EN_TEXTO_REGEX = '(?<![0-9])(?:\\+?51[ -]?)?(9(?:[ -]?[0-9]){8})(?![0-9])';

/** Perfilado a partir del texto que escribió el cliente (`ut.txt`) + teléfonos escritos en el chat. */
const PERFIL_FROM_USERTXT_SQL = `
  substring(ut.txt from '(?:[Mm]e llamo|[Mm]i nombre es|[Ss]oy)\\s+([A-ZÁÉÍÓÚÑ][a-záéíóúñ]+)') AS nombre_declarado_posible,
  (
    SELECT string_agg(DISTINCT z.label, ', ')
    FROM (VALUES ${ZONAS_VALUES_SQL}) AS z(label, rx)
    WHERE ut.txt ~* z.rx
  ) AS zona_mencionada,
  (
    SELECT string_agg(DISTINCT (mm)[1], ', ')
    FROM regexp_matches(ut.txt, '(\\d{1,2})\\s*(?:años|año|anos|ano)', 'gi') AS mm
  ) AS edades_mencionadas,
  CASE
    WHEN ut.txt ~* 'ni[ñn][oa]|hij[oa]|beb[eé]' AND ut.txt ~* 'adult' THEN 'Niños y adultos'
    WHEN ut.txt ~* 'ni[ñn][oa]|hij[oa]|beb[eé]' THEN 'Niños'
    WHEN ut.txt ~* 'adult' THEN 'Adultos'
  END AS publico,
  NULLIF(concat_ws(', ',
    CASE WHEN ut.txt ~* 'mirones' THEN 'Mirones' END,
    CASE WHEN ut.txt ~* 'tottus'  THEN 'Tottus'  END
  ), '') AS sede_mencionada,
  CASE WHEN c.cliente !~ '^[0-9]+$' THEN (
    SELECT array_agg(DISTINCT regexp_replace(mt[1], '[^0-9]', '', 'g'))
    FROM regexp_matches(ut.txt, '${TELEFONO_EN_TEXTO_REGEX}', 'g') AS mt
  ) END AS telefonos_en_texto
`;

/** Texto del cliente (solo role=user) de un hilo, para perfilar. */
const USERTXT_LATERAL_SQL = (threadIdExpr) => `
  SELECT string_agg(p.elem->>'text', ' | ' ORDER BY m."createdAt") AS txt
  FROM agents_messages m
  CROSS JOIN LATERAL json_array_elements(
    CASE WHEN json_typeof(m.content->'content') = 'array'
         THEN m.content->'content'
         ELSE CAST('[]' AS json) END
  ) WITH ORDINALITY AS p(elem, n)
  WHERE m."threadId" = ${threadIdExpr}
    AND m.role = 'user'
    AND p.elem->>'type' = 'text'
    AND COALESCE(p.elem->>'text', '') <> ''
`;

const escapeLike = (s) => s.replace(/[\\%_]/g, (ch) => `\\${ch}`);

/** Convierte la fila SQL en el objeto de vínculo que consume el frontend. */
const enriquecerConVinculo = (row, indice) => {
  const waId = row.wa_id;
  const esNumerico = /^[0-9]+$/.test(waId);
  const claveWaId = esNumerico ? normalizePhoneKey(waId) : null;
  const telefonosEnTexto = Array.isArray(row.telefonos_en_texto) ? row.telefonos_en_texto : [];

  const vinculo = resolverVinculo(indice, { claveWaId, telefonosEnTexto });
  const primerTelTexto = telefonosEnTexto.map(normalizePhoneKey).find(Boolean) || null;

  return {
    ...row,
    tipo_id: esNumerico ? 'whatsapp' : 'meta',
    telefono_detectado: !esNumerico && primerTelTexto ? formatPhonePretty(primerTelTexto) : null,
    vinculo: vinculo
      ? { origen: vinculo.origen, telefono: formatPhonePretty(vinculo.clave), coincidencias: vinculo.coincidencias }
      : null,
  };
};

let resumenCache = { expira: 0, data: null };
export const invalidarResumenCache = () => {
  resumenCache = { expira: 0, data: null };
};

export const agenteChatsService = {
  /**
   * Cabecera de la vista. Una sola consulta liviana (sin JSON ni regex) + caché de 30 s.
   * También cuenta cuántos hilos son alumnos / contactos sueltos / sin teléfono (para las pestañas).
   */
  async obtenerResumen() {
    if (resumenCache.data && resumenCache.expira > Date.now()) return resumenCache.data;

    const pool = getAgentPool();
    const indice = await obtenerIndiceVinculos();

    const { rows } = await pool.query(
      `
      SELECT
        (SELECT COUNT(*) FROM agents_messages) AS total_mensajes,
        (SELECT COUNT(*) FROM agents_messages
          WHERE "createdAt" >= (date_trunc('day', now() AT TIME ZONE '${TZ}') AT TIME ZONE '${TZ}')) AS mensajes_hoy,
        t.total_conversaciones, t.alumnos, t.sueltos, t.sin_telefono
      FROM (
        SELECT
          COUNT(*) AS total_conversaciones,
          COUNT(*) FILTER (WHERE clave IS NOT NULL AND clave = ANY($1::text[])) AS alumnos,
          COUNT(*) FILTER (WHERE clave IS NOT NULL AND NOT (clave = ANY($1::text[]))) AS sueltos,
          COUNT(*) FILTER (WHERE clave IS NULL) AS sin_telefono
        FROM (
          SELECT ${claveSql(`regexp_replace(th.id, '^.*:', '')`)} AS clave FROM agents_threads th
        ) k
      ) t
      `,
      [indice.claves]
    );

    const r = rows[0] || {};
    const data = {
      total_conversaciones: Number(r.total_conversaciones || 0),
      total_mensajes: Number(r.total_mensajes || 0),
      mensajes_hoy: Number(r.mensajes_hoy || 0),
      por_tipo: {
        todos: Number(r.total_conversaciones || 0),
        alumnos: Number(r.alumnos || 0),
        sueltos: Number(r.sueltos || 0),
        sin_telefono: Number(r.sin_telefono || 0),
      },
    };
    resumenCache = { expira: Date.now() + 30_000, data };
    return data;
  },

  /**
   * Bandeja paginada. Paginamos y filtramos primero (barato) y solo después hacemos el trabajo
   * pesado (JSON + regex) sobre los `limit` hilos de la página. El total sale de la misma consulta
   * con COUNT(*) OVER (): una pasada menos que el COUNT separado de antes.
   */
  async listarConversaciones({
    page = 1,
    limit = 25,
    search = '',
    fechaDesde = '',
    fechaHasta = '',
    tipo = 'todos',
    enMensajes = false, // opt-in: recorrer el JSON de todos los mensajes tarda ~11 s con 120k mensajes
  } = {}) {
    const pool = getAgentPool();
    const indice = await obtenerIndiceVinculos();
    const safeLimit = Math.min(Math.max(Number.parseInt(limit, 10) || 25, 1), 100);
    const safePage = Math.max(Number.parseInt(page, 10) || 1, 1);
    const offset = (safePage - 1) * safeLimit;
    const tipoSeguro = TIPOS_FILTRO.includes(tipo) ? tipo : 'todos';

    const params = [];
    const add = (v) => {
      params.push(v);
      return `$${params.length}`;
    };

    const conds = [];

    if (tipoSeguro === 'alumnos') conds.push(`clave IS NOT NULL AND clave = ANY(${add(indice.claves)}::text[])`);
    if (tipoSeguro === 'sueltos') conds.push(`clave IS NOT NULL AND NOT (clave = ANY(${add(indice.claves)}::text[]))`);
    if (tipoSeguro === 'sin_telefono') conds.push('clave IS NULL');

    const termino = String(search || '').trim();
    if (termino) {
      const digitos = termino.replace(/\D/g, '');
      const pareceTelefono = /^[\d\s+()\-]+$/.test(termino) && digitos.length >= 3;

      if (pareceTelefono) {
        // "+51 907 249 324", "51907249324" y "907249324" encuentran el mismo hilo.
        let d = digitos.startsWith('00') ? digitos.slice(2) : digitos;
        if (d.startsWith('51') && d.length >= 10) d = d.slice(2);
        conds.push(`cliente LIKE ${add(`%${d}%`)}`);
      } else {
        const like = add(`%${escapeLike(termino)}%`);
        const partes = [`COALESCE(title, '') ILIKE ${like}`, `cliente ILIKE ${like}`];
        const clavesNombre = clavesPorNombre(indice, termino);
        if (clavesNombre.length) partes.push(`clave = ANY(${add(clavesNombre)}::text[])`);
        // Nunca para IDs de Meta (PE.123…): se resuelven por `cliente` sin tocar los mensajes.
        if (enMensajes && termino.length >= 4 && !/^PE\./i.test(termino)) {
          partes.push(`EXISTS (
            SELECT 1 FROM agents_messages ms
            WHERE ms."threadId" = thread_id AND ms.content::text ILIKE ${like}
          )`);
        }
        conds.push(`(${partes.join(' OR ')})`);
      }
    }

    if (fechaDesde) conds.push(`ultima >= (${add(fechaDesde)}::date::timestamp AT TIME ZONE '${TZ}')`);
    if (fechaHasta) conds.push(`ultima < ((${add(fechaHasta)}::date + 1)::timestamp AT TIME ZONE '${TZ}')`);

    const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
    const limitP = add(safeLimit);
    const offsetP = add(offset);

    const sql = `
      WITH thread_stats AS (
        SELECT
          "threadId",
          MAX("createdAt") AS ultima,
          MIN("createdAt") AS primera,
          COUNT(*) AS total_mensajes,
          COUNT(*) FILTER (WHERE role = 'user') AS mensajes_cliente,
          COUNT(*) FILTER (WHERE role <> 'user') AS mensajes_bot
        FROM agents_messages
        GROUP BY "threadId"
      ),
      base AS (
        SELECT
          th.id AS thread_id,
          regexp_replace(th.id, '^.*:', '') AS cliente,
          th.title,
          th.metadata AS metadata_conversacion,
          s.ultima, s.primera,
          COALESCE(s.total_mensajes, 0) AS total_mensajes,
          COALESCE(s.mensajes_cliente, 0) AS mensajes_cliente,
          COALESCE(s.mensajes_bot, 0) AS mensajes_bot
        FROM agents_threads th
        LEFT JOIN thread_stats s ON s."threadId" = th.id
      ),
      con_clave AS (
        SELECT base.*, ${claveSql('base.cliente')} AS clave FROM base
      ),
      pagina AS (
        SELECT con_clave.*, COUNT(*) OVER () AS total_filtrado
        FROM con_clave
        ${where}
        ORDER BY ultima DESC NULLS LAST, thread_id DESC
        LIMIT ${limitP} OFFSET ${offsetP}
      )
      SELECT
        c.thread_id,
        c.cliente AS wa_id,
        ${CLIENTE_SQL_FIELDS},
        c.title AS titulo_conversacion,
        c.metadata_conversacion,
        c.total_mensajes::int,
        c.mensajes_cliente::int,
        c.mensajes_bot::int,
        c.primera AS primera_fecha,
        c.ultima AS ultima_fecha,
        c.total_filtrado::int AS total_filtrado,
        last_msg.ultimo_mensaje,
        last_msg.ultimo_quien,
        ${PERFIL_FROM_USERTXT_SQL}
      FROM pagina c
      LEFT JOIN LATERAL (
        SELECT
          string_agg(p.elem->>'text', E'\\n' ORDER BY p.n) AS ultimo_mensaje,
          CASE m.role WHEN 'user' THEN 'Cliente' ELSE 'Bot' END AS ultimo_quien
        FROM agents_messages m
        CROSS JOIN LATERAL json_array_elements(
          CASE WHEN json_typeof(m.content->'content') = 'array'
               THEN m.content->'content'
               ELSE CAST('[]' AS json) END
        ) WITH ORDINALITY AS p(elem, n)
        WHERE m."threadId" = c.thread_id
          AND p.elem->>'type' = 'text'
          AND COALESCE(p.elem->>'text', '') <> ''
        GROUP BY m.id, m.role, m."createdAt"
        ORDER BY m."createdAt" DESC, m.id DESC
        LIMIT 1
      ) last_msg ON TRUE
      LEFT JOIN LATERAL (${USERTXT_LATERAL_SQL('c.thread_id')}) ut ON TRUE
      ORDER BY c.ultima DESC NULLS LAST, c.thread_id DESC
    `;

    const { rows } = await pool.query(sql, params);
    const total = rows[0]?.total_filtrado ?? 0;

    // Página fuera de rango (p. ej. cambió el filtro): volvemos a la primera página.
    if (rows.length === 0 && safePage > 1) {
      return this.listarConversaciones({ page: 1, limit, search, fechaDesde, fechaHasta, tipo, enMensajes });
    }

    return {
      conversaciones: rows.map(({ total_filtrado: _t, ...row }) => enriquecerConVinculo(row, indice)),
      pagination: {
        total,
        page: safePage,
        limit: safeLimit,
        totalPages: Math.max(Math.ceil(total / safeLimit), 1),
      },
    };
  },

  /**
   * Perfil + mensajes de UNA conversación (threadId completo o wa_id), paginado desde lo más reciente.
   * Optimizado para la latencia: perfil y mensajes salen en paralelo (1 viaje a la BD en vez de 3).
   */
  async obtenerMensajesPorThread(threadIdOrWaId, { page = 1, limit = 100 } = {}) {
    const pool = getAgentPool();
    const indice = await obtenerIndiceVinculos();
    const safeLimit = Math.min(Math.max(Number.parseInt(limit, 10) || 100, 1), 500);
    const safePage = Math.max(Number.parseInt(page, 10) || 1, 1);
    const offset = (safePage - 1) * safeLimit;

    // El frontend siempre envía el threadId completo (contiene ':'). Solo si llega un wa_id
    // suelto hacemos una consulta previa para resolverlo.
    let threadId = String(threadIdOrWaId);
    if (!threadId.includes(':')) {
      const found = await pool.query(
        `SELECT id FROM agents_threads WHERE regexp_replace(id, '^.*:', '') = $1 ORDER BY "updatedAt" DESC LIMIT 1`,
        [threadId]
      );
      threadId = found.rows[0]?.id;
    }

    const notFound = () => {
      const err = new Error('Conversación no encontrada');
      err.status = 404;
      return err;
    };
    if (!threadId) throw notFound();

    const perfilPromise = pool.query(
      `
      WITH c AS (
        SELECT th.id AS thread_id,
               regexp_replace(th.id, '^.*:', '') AS cliente,
               th.title AS titulo_conversacion,
               th.metadata AS metadata_conversacion,
               rs.metadata AS metadata_recurso
        FROM agents_threads th
        LEFT JOIN agents_resources rs ON rs.id = th."resourceId"
        WHERE th.id = $1::text
      ),
      ut AS (${USERTXT_LATERAL_SQL('$1::text')})
      SELECT c.thread_id, c.cliente AS wa_id, c.titulo_conversacion, c.metadata_conversacion, c.metadata_recurso,
             ${CLIENTE_SQL_FIELDS}, ${PERFIL_FROM_USERTXT_SQL}
      FROM c LEFT JOIN ut ON TRUE
      `,
      [threadId]
    );

    const mensajesPromise = pool.query(
      `
      WITH msgs AS (
        SELECT
          m.id,
          m.role,
          m."createdAt" AS fecha,
          string_agg(p.elem->>'text', E'\\n' ORDER BY p.n) AS texto
        FROM agents_messages m
        CROSS JOIN LATERAL json_array_elements(
          CASE WHEN json_typeof(m.content->'content') = 'array'
               THEN m.content->'content'
               ELSE CAST('[]' AS json) END
        ) WITH ORDINALITY AS p(elem, n)
        WHERE m."threadId" = $1::text
          AND p.elem->>'type' = 'text'
          AND COALESCE(p.elem->>'text', '') <> ''
        GROUP BY m.id, m."createdAt", m.role
      ),
      marcados AS (
        SELECT msgs.*,
          CASE WHEN role = 'user' AND COALESCE(LAG(role) OVER w, 'assistant') <> 'user' THEN 1 ELSE 0 END AS inicia_turno
        FROM msgs
        WINDOW w AS (ORDER BY fecha, id)
      ),
      turnos AS (
        SELECT
          id,
          SUM(inicia_turno) OVER w2 AS turno,
          ROW_NUMBER() OVER w2 AS orden,
          fecha,
          CASE role WHEN 'user' THEN 'Cliente' ELSE 'Bot' END AS quien,
          texto AS mensaje,
          CAST(EXTRACT(EPOCH FROM (fecha - LAG(fecha) OVER w2)) AS integer) AS segundos_desde_anterior,
          COUNT(*) OVER () AS total_mensajes
        FROM marcados
        WINDOW w2 AS (ORDER BY fecha, id)
      ),
      pagina_reciente AS (
        SELECT * FROM turnos ORDER BY orden DESC LIMIT $2 OFFSET $3
      )
      SELECT * FROM pagina_reciente ORDER BY orden ASC
      `,
      [threadId, safeLimit, offset]
    );

    const [perfilRes, { rows: mensajes }] = await Promise.all([perfilPromise, mensajesPromise]);
    if (perfilRes.rows.length === 0) throw notFound();

    const perfil = enriquecerConVinculo(perfilRes.rows[0], indice);
    const totalMensajes = mensajes.length > 0 ? Number(mensajes[0].total_mensajes) : 0;

    return {
      perfil,
      mensajes: mensajes.map(({ total_mensajes: _t, ...m }) => ({
        ...m,
        orden: Number(m.orden),
        turno: Number(m.turno),
      })),
      pagination: {
        total: totalMensajes,
        page: safePage,
        limit: safeLimit,
        totalPages: Math.max(Math.ceil(totalMensajes / safeLimit), 1),
        hasMoreOlder: offset + safeLimit < totalMensajes,
      },
    };
  },
};
