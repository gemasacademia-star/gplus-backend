-- ============================================================================
--  Índices propuestos para la base del AGENTE (agents_messages / agents_threads)
--  Úsalos SOLO si el benchmark de escala (--scale=25 --indexes) muestra mejora.
--
--  * CONCURRENTLY: no bloquea al bot mientras se crean. Ejecuta cada sentencia por
--    separado y FUERA de una transacción (en DBeaver: modo Auto-commit).
--  * IF NOT EXISTS: se puede correr más de una vez sin error.
--  * Ya existen (no los repitas): PK(id) e índice (threadId, createdAt) en agents_messages.
-- ============================================================================

-- 1) Resumen por hilo (último mensaje, conteos) sin leer el JSON `content`:
--    la agregación GROUP BY "threadId" pasa a ser un index-only scan.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_agents_messages_thread_cover
  ON agents_messages ("threadId") INCLUDE ("createdAt", role);

-- 2) Conteo de "mensajes de hoy" y filtros por rango de fecha.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_agents_messages_created_at
  ON agents_messages ("createdAt");

-- 3) (OPCIONAL) Búsqueda de texto dentro de mensajes (buscador con "buscar en mensajes").
--    Requiere la extensión pg_trgm. Revisa antes: SELECT * FROM pg_available_extensions WHERE name = 'pg_trgm';
--    CREATE EXTENSION IF NOT EXISTS pg_trgm;
--    CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_agents_messages_content_trgm
--      ON agents_messages USING gin ((content::text) gin_trgm_ops);
--    ⚠ Ocupa bastante disco (similar al tamaño de la tabla); actívalo solo si esa búsqueda se vuelve lenta.

-- Después de crearlos:
-- VACUUM (ANALYZE) agents_messages;   -- actualiza estadísticas y el mapa de visibilidad (necesario para index-only scan)
