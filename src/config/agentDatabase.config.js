import pg from 'pg';
import dotenv from 'dotenv';

dotenv.config();

const { Pool } = pg;

const globalForAgentPg = globalThis;

function buildPool() {
  const connectionString = process.env.AGENT_DATABASE_URL;
  if (!connectionString) {
    return null;
  }

  const requireSsl =
    process.env.AGENT_DATABASE_SSL === 'true' ||
    connectionString.includes('sslmode=require');

  return new Pool({
    connectionString,
    max: Number.parseInt(process.env.AGENT_DB_POOL_MAX, 10) || 10,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000,
    statement_timeout: 15000,
    // El proxy de Railway cierra conexiones ociosas: keepAlive evita reconectar (~300 ms) en cada ráfaga.
    keepAlive: true,
    keepAliveInitialDelayMillis: 10000,
    ...(requireSsl ? { ssl: { rejectUnauthorized: false } } : {}),
  });
}

export const agentPool = globalForAgentPg.agentPool ?? buildPool();

if (process.env.NODE_ENV !== 'production' && agentPool) {
  globalForAgentPg.agentPool = agentPool;
}

export function getAgentPool() {
  if (!agentPool) {
    const err = new Error(
      'Base de datos del agente no configurada. Define AGENT_DATABASE_URL en el archivo .env'
    );
    err.status = 503;
    throw err;
  }
  return agentPool;
}
