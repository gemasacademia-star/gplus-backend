import { getAgentPool } from '../../config/agentDatabase.config.js';

export const DEFAULT_AGENT_NAME = process.env.AGENT_STABILITY_NAME || 'agente_GEMAS';
export const ESTABILIDAD_CACHE_TTL_MS = 1500;

const cacheByAgent = new Map();
const inFlightByAgent = new Map();

export const invalidarEstabilidadCache = () => {
  cacheByAgent.clear();
  inFlightByAgent.clear();
};

/**
 * Consulta liviana a la tabla `estabilidad_agente` de la BD del agente.
 * Usa caché en memoria de TTL corto (1.5 s) y deduplicación in-flight para
 * evitar múltiples consultas simultáneas si hay varias pestañas admin abiertas.
 */
export async function obtenerEstabilidadAgente({
  agente = DEFAULT_AGENT_NAME,
  forceRefresh = false,
  pool,
} = {}) {
  const agentKey = String(agente || DEFAULT_AGENT_NAME).trim() || DEFAULT_AGENT_NAME;

  if (!forceRefresh) {
    const cached = cacheByAgent.get(agentKey);
    if (cached && cached.expira > Date.now()) {
      return cached.data;
    }
  }

  if (inFlightByAgent.has(agentKey)) {
    return inFlightByAgent.get(agentKey);
  }

  const dbPool = pool || getAgentPool();

  const promesa = (async () => {
    const inicio = Date.now();
    try {
      const { rows } = await dbPool.query(
        `
        SELECT agente, estable, motivo, updated_at
        FROM estabilidad_agente
        WHERE agente = $1
        LIMIT 1
        `,
        [agentKey]
      );

      const latencia_ms = Date.now() - inicio;
      const consultado_en = new Date().toISOString();
      const row = rows[0];

      const data = row
        ? {
            agente: row.agente,
            estable: Boolean(row.estable),
            motivo: row.motivo ?? null,
            updated_at: row.updated_at ? new Date(row.updated_at).toISOString() : null,
            registrado: true,
            consultado_en,
            latencia_ms,
          }
        : {
            agente: agentKey,
            estable: false,
            motivo: 'Agente no registrado en estabilidad_agente',
            updated_at: null,
            registrado: false,
            consultado_en,
            latencia_ms,
          };

      cacheByAgent.set(agentKey, {
        expira: Date.now() + ESTABILIDAD_CACHE_TTL_MS,
        data,
      });

      return data;
    } catch (error) {
      if (error?.code === '42P01') {
        const err = new Error('La tabla estabilidad_agente no existe en la base de datos del agente');
        err.status = 503;
        throw err;
      }
      throw error;
    } finally {
      inFlightByAgent.delete(agentKey);
    }
  })();

  inFlightByAgent.set(agentKey, promesa);
  return promesa;
}
