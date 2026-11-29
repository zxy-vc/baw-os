-- =============================================================================
-- #175 · Auditoría de SOLO LECTURA: credenciales de agente con '*' o
-- 'approvals:resolve'
-- =============================================================================
-- Proyecto: zlcgxmllaeweypyodvzk (prod). LO CORRE FRAN, A MANO, EN EL SQL EDITOR.
-- Es un único SELECT: no escribe, no bloquea y se puede correr cuantas veces se
-- quiera (antes y después de la migración 20261129010000).
--
-- Qué muestra: cada credencial ACTIVA que trae alguno de los dos scopes que los
-- agentes ya no pueden tener, scopes multidimensionales (la migración los
-- vacía) o elementos NULL (la migración los quita). Todas responden 403/401
-- desde el deploy. Desde que se despliegue el PR de #174/#175, esas
-- credenciales responden 403 forbidden_credential_scope en /api/v1 y 401 en
-- /api/mcp. La migración 20261129010000 les quita esos scopes (conservan los
-- demás); si prefieres revocarlas y emitir otras, hazlo en
-- /agents/<agente>/credentials.
--
-- Resultado esperado:
--   · Antes de la migración: 0 filas = no había ninguna; si hay filas, son las
--     que cambian.
--   · Después de la migración: siempre 0 filas.
-- =============================================================================

SELECT
  c.id                                   AS credential_id,
  o.name                                 AS org,
  c.org_id,
  c.agent_id,
  c.label,
  c.api_key_prefix,
  ARRAY(
    SELECT s FROM unnest(c.scopes) AS s
     WHERE s IN ('*', 'approvals:resolve')
  )                                      AS scopes_prohibidos,
  CASE WHEN array_ndims(c.scopes) > 1 THEN '{}'::text[]  -- la migración la vacía
       ELSE ARRAY(
         SELECT s FROM unnest(c.scopes) AS s
          WHERE s IS NOT NULL AND s NOT IN ('*', 'approvals:resolve')
       )
  END                                    AS scopes_que_conserva,
  array_ndims(c.scopes) > 1               AS multidimensional,
  CASE WHEN coalesce(array_ndims(c.scopes), 1) = 1
       THEN array_position(c.scopes, NULL) IS NOT NULL
       ELSE false END                    AS tiene_null,
  c.rate_limit_tier,
  c.expires_at,
  (c.expires_at IS NOT NULL AND c.expires_at <= now()) AS ya_expirada,
  c.last_used_at,
  c.created_at,
  c.created_by
FROM public.agent_credentials c
LEFT JOIN public.organizations o ON o.id = c.org_id
WHERE c.status = 'active'
  AND (c.scopes && ARRAY['*', 'approvals:resolve']::text[]
       OR array_ndims(c.scopes) > 1
       OR CASE WHEN coalesce(array_ndims(c.scopes), 1) = 1
               THEN array_position(c.scopes, NULL) IS NOT NULL
               ELSE false END)
ORDER BY c.last_used_at DESC NULLS LAST, c.created_at DESC;
