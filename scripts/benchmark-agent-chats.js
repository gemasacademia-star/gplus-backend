/**
 * Pruebas de rendimiento de /api/agente-chats (solo lectura sobre datos reales).
 *
 *   node scripts/benchmark-agent-chats.js                 -> datos reales + concurrencia
 *   node scripts/benchmark-agent-chats.js --scale=25      -> simula ~25x el volumen con TABLAS TEMPORALES
 *   node scripts/benchmark-agent-chats.js --scale=25 --indexes
 *                                                         -> igual, pero probando los índices propuestos
 *
 * La prueba de escala corre SOLO en tu Postgres local: copia (solo lectura) los datos del agente y los multiplica
 * en tablas TEMP locales (desaparecen al terminar). Nunca escribe en el servidor del agente.
 * Límite de disco: --max-mb=600 (por defecto).
 */
import 'dotenv/config';
import { performance } from 'node:perf_hooks';
import pg from 'pg';

const arg = (name) => process.argv.find((a) => a.startsWith(`--${name}`));
const SCALE = Number(arg('scale')?.split('=')[1] || 0);
const WITH_INDEXES = Boolean(arg('indexes'));
const RUNS = Number(arg('runs')?.split('=')[1] || (SCALE ? 5 : 12));

const MAX_MB = Number(arg('max-mb')?.split('=')[1] || 600);
const REMOTE_URL = process.env.AGENT_DATABASE_URL;

// La escala usa tablas TEMP => una sola conexión, y SIEMPRE contra un Postgres LOCAL:
// multiplicar datos en el servidor del agente llenaría su disco (ya pasó una vez: "No space left on device").
if (SCALE) {
  const local = (process.env.BENCH_LOCAL_DATABASE_URL || process.env.DATABASE_URL || '').split('?')[0];
  if (!/@(localhost|127\.0\.0\.1)[:/]/.test(local)) {
    console.error('La prueba de escala solo corre en un Postgres LOCAL (BENCH_LOCAL_DATABASE_URL o DATABASE_URL a localhost).');
    process.exit(1);
  }
  process.env.AGENT_DATABASE_URL = local;
  process.env.AGENT_DATABASE_SSL = 'false';
}
// Sin escala, un pool pequeño para medir concurrencia contra el servidor real (solo lectura).
process.env.AGENT_DB_POOL_MAX = SCALE ? '1' : '6';

const { getAgentPool } = await import('../src/config/agentDatabase.config.js');
const { agenteChatsService, invalidarResumenCache, TELEFONO_EN_TEXTO_REGEX } = await import('../src/features/agente_chats/agente_chats.service.js');
const { __fijarIndiceParaPruebas, __armarIndice, invalidarIndiceVinculos } = await import('../src/features/agente_chats/agente_chats.vinculos.js');
const { prisma } = await import('../src/config/database.config.js');

const pool = getAgentPool();
const ms = (n) => Math.round(n * 10) / 10;
const pct = (arr, p) => arr[Math.min(arr.length - 1, Math.floor((p / 100) * arr.length))];

const medir = async (nombre, fn, { runs = RUNS, antes } = {}) => {
  const tiempos = [];
  let ultimo;
  for (let i = 0; i < runs; i++) {
    if (antes) antes();
    const t0 = performance.now();
    ultimo = await fn();
    tiempos.push(performance.now() - t0);
  }
  const orden = [...tiempos].sort((a, b) => a - b);
  return {
    escenario: nombre,
    runs,
    'min ms': ms(orden[0]),
    'prom ms': ms(tiempos.reduce((a, b) => a + b, 0) / tiempos.length),
    'p95 ms': ms(pct(orden, 95)),
    'max ms': ms(orden[orden.length - 1]),
    filas: Array.isArray(ultimo?.conversaciones) ? ultimo.conversaciones.length : ultimo?.mensajes?.length ?? '-',
    total: ultimo?.pagination?.total ?? ultimo?.total_conversaciones ?? '-',
  };
};

// ---------------------------------------------------------------- escala (tablas TEMP, SOLO en Postgres local)
const tamMB = async (rel) => {
  const { rows } = await pool.query(`SELECT pg_total_relation_size($1::regclass) / 1048576.0 AS mb`, [rel]);
  return Number(rows[0].mb);
};

const prepararEscala = async () => {
  console.log(`\n== Prueba de escala x${SCALE + 1} en Postgres LOCAL (tablas TEMP, desaparecen al terminar) ==`);
  const t0 = performance.now();
  const K = SCALE;

  // 1) Muestra real, SOLO LECTURA, desde el servidor del agente (no se escribe ni se crea nada allí).
  const remoto = new pg.Client({
    connectionString: REMOTE_URL,
    ssl: process.env.BENCH_REMOTE_SSL === 'true' ? { rejectUnauthorized: false } : undefined,
  });
  await remoto.connect();
  await remoto.query('SET default_transaction_read_only = on');
  const [th, rs, ms_] = await Promise.all([
    remoto.query(`SELECT id, "resourceId", title, metadata, "createdAt", "updatedAt" FROM agents_threads`),
    remoto.query(`SELECT id, metadata, "createdAt", "updatedAt" FROM agents_resources`),
    remoto.query(`SELECT id, "threadId", "resourceId", role, content, "createdAt" FROM agents_messages`),
  ]);
  await remoto.end();
  console.log(`Muestra leída: ${th.rows.length} hilos, ${ms_.rows.length} mensajes`);

  // 2) Base local (temporal) + control de espacio ANTES de multiplicar.
  await pool.query(
    `CREATE TEMP TABLE base_threads AS SELECT * FROM json_to_recordset($1::json)
       AS x(id text, "resourceId" text, title text, metadata text, "createdAt" timestamptz, "updatedAt" timestamptz)`,
    [JSON.stringify(th.rows)]
  );
  await pool.query(
    `CREATE TEMP TABLE base_resources AS SELECT * FROM json_to_recordset($1::json)
       AS x(id text, metadata text, "createdAt" timestamptz, "updatedAt" timestamptz)`,
    [JSON.stringify(rs.rows)]
  );
  await pool.query(
    `CREATE TEMP TABLE base_messages AS SELECT * FROM json_to_recordset($1::json)
       AS x(id text, "threadId" text, "resourceId" text, role text, content json, "createdAt" timestamptz)`,
    [JSON.stringify(ms_.rows)]
  );
  const baseMB = await tamMB('pg_temp.base_messages');
  const estimadoMB = baseMB * (K + 1) * 1.5; // tabla + índices
  console.log(`Base de mensajes: ${ms(baseMB)} MB -> el x${K + 1} ocuparía ~${Math.round(estimadoMB)} MB en disco local`);
  if (estimadoMB > MAX_MB) {
    throw new Error(`Se necesitarían ~${Math.round(estimadoMB)} MB (límite ${MAX_MB} MB). Usa --scale más bajo o --max-mb=<n>.`);
  }

  // 3) Multiplicación local: las tablas TEMP "tapan" a agents_* solo en esta sesión.
  await pool.query(`
    CREATE TEMP TABLE agents_threads AS
    SELECT th.id || CASE WHEN g = 0 THEN '' ELSE g::text END AS id,
           th."resourceId" || CASE WHEN g = 0 THEN '' ELSE g::text END AS "resourceId",
           th.title, th.metadata, th."createdAt", th."updatedAt"
    FROM base_threads th CROSS JOIN generate_series(0, ${K}) g`);
  await pool.query(`
    CREATE TEMP TABLE agents_resources AS
    SELECT rs.id || CASE WHEN g = 0 THEN '' ELSE g::text END AS id, rs.metadata, rs."createdAt", rs."updatedAt"
    FROM base_resources rs CROSS JOIN generate_series(0, ${K}) g`);
  await pool.query(`
    CREATE TEMP TABLE agents_messages AS
    SELECT m.id || '-' || g AS id,
           m."threadId" || CASE WHEN g = 0 THEN '' ELSE g::text END AS "threadId",
           m."resourceId", m.role, m.content, m."createdAt"
    FROM base_messages m CROSS JOIN generate_series(0, ${K}) g`);
  await pool.query('DROP TABLE base_threads, base_resources, base_messages');

  // Equivalente a lo que YA existe en producción.
  await pool.query(`CREATE UNIQUE INDEX ON agents_threads (id)`);
  await pool.query(`CREATE UNIQUE INDEX ON agents_messages (id)`);
  await pool.query(`CREATE INDEX ON agents_messages ("threadId", "createdAt")`);

  if (WITH_INDEXES) {
    console.log('== Aplicando índices propuestos (scripts/agent-db-indexes.sql) ==');
    await pool.query(`CREATE INDEX ON agents_messages ("threadId") INCLUDE ("createdAt", role)`);
    await pool.query(`CREATE INDEX ON agents_messages ("createdAt")`);
    await pool.query(`VACUUM (ANALYZE) agents_messages`);
  }
  await pool.query(`ANALYZE agents_threads`);
  await pool.query(`ANALYZE agents_messages`);
  await pool.query(`ANALYZE agents_resources`);

  const { rows } = await pool.query(
    `SELECT (SELECT COUNT(*) FROM agents_threads) hilos, (SELECT COUNT(*) FROM agents_messages) mensajes`
  );
  console.log(`Volumen simulado: ${rows[0].hilos} hilos, ${rows[0].mensajes} mensajes (${Math.round(await tamMB('pg_temp.agents_messages'))} MB). Preparado en ${ms(performance.now() - t0)} ms`);
};

// ---------------------------------------------------------------- EXPLAIN de la consulta pesada
const explicarStats = async () => {
  const { rows } = await pool.query(`
    EXPLAIN (ANALYZE, FORMAT JSON)
    SELECT "threadId", MAX("createdAt"), MIN("createdAt"), COUNT(*),
           COUNT(*) FILTER (WHERE role='user'), COUNT(*) FILTER (WHERE role<>'user')
    FROM agents_messages GROUP BY "threadId"`);
  const plan = rows[0]['QUERY PLAN'][0];
  const nodos = [];
  const walk = (n) => { nodos.push(n['Node Type'] + (n['Relation Name'] ? `(${n['Relation Name']})` : '')); (n.Plans || []).forEach(walk); };
  walk(plan.Plan);
  console.log(`\nEXPLAIN thread_stats: ${ms(plan['Execution Time'])} ms  ->  ${nodos.join(' > ')}`);
};

// ---------------------------------------------------------------- escenarios
const main = async () => {
  console.log(`Modo: ${SCALE ? `ESCALA x${SCALE + 1}${WITH_INDEXES ? ' + índices propuestos' : ''}` : 'datos reales'} | repeticiones: ${RUNS}`);

  if (SCALE) await prepararEscala();
  await explicarStats();

  // Datos de ejemplo para armar las búsquedas.
  const muestra = await pool.query(`
    SELECT regexp_replace(id, '^.*:', '') AS wa FROM agents_threads
    WHERE regexp_replace(id, '^.*:', '') ~ '^51[0-9]{9}$' LIMIT 1`);
  const waEjemplo = muestra.rows[0]?.wa || '51907249324';
  const nueve = waEjemplo.slice(2);
  const conFormato = `+51 ${nueve.slice(0, 3)} ${nueve.slice(3, 6)} ${nueve.slice(6)}`;

  const hilosGrandes = await pool.query(`
    SELECT "threadId" FROM agents_messages GROUP BY 1 ORDER BY COUNT(*) DESC LIMIT 1`);
  const hiloMayor = hilosGrandes.rows[0]?.threadId;

  const escenarios = [
    ['LÍNEA BASE: SELECT 1 (solo red)', () => pool.query('SELECT 1')],
    ['resumen (sin caché)', () => agenteChatsService.obtenerResumen(), { antes: invalidarResumenCache }],
    ['resumen (con caché)', () => agenteChatsService.obtenerResumen()],
    ['bandeja p1 (todos)', () => agenteChatsService.listarConversaciones({ page: 1 })],
    ['bandeja p10', () => agenteChatsService.listarConversaciones({ page: 10 })],
    ['filtro: alumnos', () => agenteChatsService.listarConversaciones({ tipo: 'alumnos' })],
    ['filtro: sueltos', () => agenteChatsService.listarConversaciones({ tipo: 'sueltos' })],
    ['filtro: sin teléfono (PE.*)', () => agenteChatsService.listarConversaciones({ tipo: 'sin_telefono' })],
    ['buscar teléfono "907249324"', () => agenteChatsService.listarConversaciones({ search: nueve })],
    [`buscar teléfono "${conFormato}"`, () => agenteChatsService.listarConversaciones({ search: conFormato })],
    ['buscar teléfono "51"+9 dígitos', () => agenteChatsService.listarConversaciones({ search: waEjemplo })],
    ['buscar texto "tottus" (+mensajes)', () => agenteChatsService.listarConversaciones({ search: 'tottus', enMensajes: true })],
    ['buscar texto "tottus" (por defecto: título/id/nombre)', () => agenteChatsService.listarConversaciones({ search: 'tottus' })],
    ['buscar "PE.1730"', () => agenteChatsService.listarConversaciones({ search: 'PE.1730' })],
    ['filtro fechas (7 días)', () => agenteChatsService.listarConversaciones({
      fechaDesde: new Date(Date.now() - 7 * 864e5).toISOString().slice(0, 10),
      fechaHasta: new Date().toISOString().slice(0, 10) })],
  ];
  if (hiloMayor) {
    escenarios.push(
      ['chat: hilo más largo (p1)', () => agenteChatsService.obtenerMensajesPorThread(hiloMayor, { page: 1, limit: 100 })],
      ['chat: hilo más largo (p2 anteriores)', () => agenteChatsService.obtenerMensajesPorThread(hiloMayor, { page: 2, limit: 100 })]
    );
  }

  const resultados = [];
  for (const [nombre, fn, opts] of escenarios) {
    try {
      resultados.push(await medir(nombre, fn, opts));
    } catch (e) {
      resultados.push({ escenario: nombre, error: e.message.slice(0, 80) });
    }
  }
  console.log('\n== Latencias ==');
  console.table(resultados);

  // Corrección del cruce de teléfonos (solo con datos reales).
  if (!SCALE) {
    console.log('\n== Verificación del cruce wa_id <-> alumnos ==');
    const indice = await (await import('../src/features/agente_chats/agente_chats.vinculos.js')).obtenerIndiceVinculos();
    const resumen = await agenteChatsService.obtenerResumen();
    console.log(`Claves de teléfono en el sistema (alumnos + apoderados): ${indice.claves.length}`);
    console.log('Hilos por tipo:', resumen.por_tipo);
    const a = await agenteChatsService.listarConversaciones({ tipo: 'alumnos', limit: 100 });
    const incoherentes = a.conversaciones.filter((c) => !c.vinculo);
    console.log(`Hilos "alumnos" listados: ${a.conversaciones.length} | sin vínculo resuelto en JS (debe ser 0): ${incoherentes.length}`);
    const formatos = [waEjemplo, conFormato, nueve, `+${waEjemplo}`, nueve.replace(/(\d{3})(\d{3})(\d{3})/, '$1-$2-$3')];
    const cuenta = [];
    for (const f of formatos) cuenta.push([f, (await agenteChatsService.listarConversaciones({ search: f })).pagination.total]);
    console.log('Mismo teléfono en distintos formatos (debe dar el mismo total):', cuenta);
    const pe = await agenteChatsService.listarConversaciones({ tipo: 'sin_telefono', limit: 100 });
    const conTel = pe.conversaciones.filter((c) => c.telefono_detectado);
    const conAlumno = pe.conversaciones.filter((c) => c.vinculo);
    console.log(`PE.* en la página: ${pe.conversaciones.length} | con teléfono escrito en el chat: ${conTel.length} | vinculados a alumno por ese teléfono: ${conAlumno.length}`);

    // Con la BD local de demo ningún alumno coincide con los números reales del bot, así que para
    // probar el cruce de punta a punta inyectamos un índice artificial con wa_id REALES (solo lectura).
    console.log('\n== Cruce con índice artificial (wa_id reales del bot asignados a alumnos ficticios) ==');
    const reales = await pool.query(`
      SELECT regexp_replace(id, '^.*:', '') AS wa FROM agents_threads
      WHERE regexp_replace(id, '^.*:', '') ~ '^51[0-9]{9}$' ORDER BY id LIMIT 4`);
    const [w1, w2, w3] = reales.rows.map((r) => r.wa);
    __fijarIndiceParaPruebas(__armarIndice([
      { telefono: `+${w1}`, tipo: 'alumno', alumno_id: 9001, nombre: 'Alumna Prueba Uno', activo: true },
      { telefono: w2.slice(2).replace(/(\d{3})(\d{3})(\d{3})/, '$1 $2 $3'), tipo: 'alumno', alumno_id: 9002, nombre: 'Alumno Prueba Dos', activo: true },
      { telefono: w3, tipo: 'contacto', alumno_id: 9003, nombre: 'Alumno Prueba Tres', contacto: 'Rosa Prueba', relacion: 'Madre', activo: true },
    ]));
    invalidarResumenCache();
    const r2 = await agenteChatsService.obtenerResumen();
    console.log('Hilos por tipo con índice artificial:', r2.por_tipo, '(alumnos debe ser 3; alumnos+sueltos+sin_telefono = total)');
    const lAl = await agenteChatsService.listarConversaciones({ tipo: 'alumnos' });
    console.log('Pestaña Alumnos:', lAl.pagination.total, '->', lAl.conversaciones.map((c) => `${c.wa_id}=${c.vinculo?.coincidencias?.[0]?.nombre}[${c.vinculo?.coincidencias?.[0]?.tipo}]`));
    const lSu = await agenteChatsService.listarConversaciones({ tipo: 'sueltos' });
    console.log('Pestaña Sueltos:', lSu.pagination.total, '| ninguno vinculado:', lSu.conversaciones.every((c) => !c.vinculo));
    const porNombre = await agenteChatsService.listarConversaciones({ search: 'prueba dos' });
    console.log('Buscar por nombre "prueba dos":', porNombre.pagination.total, porNombre.conversaciones.map((c) => c.wa_id), '(esperado:', [w2], ')');
    const porApoderada = await agenteChatsService.listarConversaciones({ search: 'rosa prueba' });
    console.log('Buscar por nombre del apoderado "rosa prueba":', porApoderada.pagination.total);
    const chat = await agenteChatsService.obtenerMensajesPorThread(lAl.conversaciones[0].thread_id, { limit: 20 });
    console.log('Perfil del chat:', { vinculo: chat.perfil.vinculo?.origen, tipo_id: chat.perfil.tipo_id, mensajes: chat.mensajes.length, fecha: chat.mensajes[0]?.fecha });
    invalidarIndiceVinculos();
    invalidarResumenCache();

    // Regex que detecta teléfonos escritos en el chat (para los usuarios PE.* de Meta).
    console.log('\n== Regex de teléfono escrito en el chat (SQL real) ==');
    const casos = [
      ['mi cel es 907 249 324 gracias', ['907249324']],
      ['escríbeme al +51 955-111-222', ['955111222']],
      ['51907249324', ['907249324']],
      ['9 0 7 2 4 9 3 2 4', ['907249324']], // dígitos sueltos: tambi\u00e9n es un tel\u00e9fono
      ['pedido 19072493245 listo', []],
      ['hola, soy mamá de Luis 944 333 222 y 988777666', ['944333222', '988777666']],
    ];
    for (const [texto, esperado] of casos) {
      const { rows: rx } = await pool.query(
        `SELECT COALESCE(array_agg(DISTINCT regexp_replace(mt[1], '[^0-9]', '', 'g')), '{}') AS tels
         FROM regexp_matches($1::text, '${TELEFONO_EN_TEXTO_REGEX}', 'g') AS mt`, [texto]);
      const ok = JSON.stringify([...rx[0].tels].sort()) === JSON.stringify([...esperado].sort());
      console.log(ok ? 'OK  ' : 'FALLA', JSON.stringify(texto), '->', JSON.stringify(rx[0].tels), ok ? '' : `(esperado ${JSON.stringify(esperado)})`);
    }

    // Concurrencia: 6 usuarios admin abriendo la bandeja a la vez.
    console.log('\n== Concurrencia (pool=6) ==');
    for (const n of [1, 3, 6, 12]) {
      const t0 = performance.now();
      await Promise.all(Array.from({ length: n }, (_, i) => agenteChatsService.listarConversaciones({ page: (i % 5) + 1 })));
      console.log(`${String(n).padStart(2)} bandejas simultáneas: ${ms(performance.now() - t0)} ms en total`);
    }
  }
};

try {
  await main();
} catch (e) {
  console.error('Fallo en benchmark:', e);
  process.exitCode = 1;
} finally {
  await pool.end();
  await prisma.$disconnect();
}
