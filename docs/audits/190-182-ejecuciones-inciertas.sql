-- =============================================================================
-- #190 / #182 · Auditoría de SOLO LECTURA: ejecuciones inciertas de agentes
-- =============================================================================
-- Proyecto: zlcgxmllaeweypyodvzk (prod). LO CORRE FRAN, A MANO, EN EL SQL EDITOR.
-- Es un único SELECT: no escribe ni bloquea. Se puede correr cuando quieras.
--
-- Muestra lo que el sistema dejó «a lo más una vez» para revisión humana:
--   · aprobacion  — agent_approvals en 'granted' cuyo result dice
--                   execution = 'unknown' (excepción o error sin SQLSTATE: la
--                   acción PUDO ejecutarse) o 'in_progress' por más de 10 min
--                   (se perdió la respuesta al guardar o la función murió).
--                   Revisa si el efecto existe (p.ej. el pago) antes de pedirle
--                   al agente que la vuelva a solicitar.
--   · auditoria   — agent_approvals en 'granted' con resultado final (la acción
--                   SÍ se ejecutó; result trae el id de la entidad) pero sin un
--                   agent_runs 'succeeded' con su agent_actions: falló la
--                   auditoría tras el efecto. No re-ejecutar: solo falta el
--                   registro (agent_runs.input.approval_id = id de la aprobación).
--   · idempotencia — idempotency_keys con response_status = 102 por más de
--                   10 min: la llamada terminó en 5xx tras intentar el efecto o
--                   murió. Esa clave responde 409; el agente debe revisar antes
--                   de reintentar con otra clave. Excluye los reclamos de
--                   prueba humana (prefijo human-proof:).
-- Resultado esperado en operación normal: 0 filas.
-- =============================================================================

SELECT 'aprobacion'                         AS tipo,
       a.id::text                           AS id,
       a.org_id,
       a.agent_id,
       a.action_type                        AS operacion,
       a.result->>'execution'               AS estado,
       a.result->>'error'                   AS error,
       coalesce((a.result->>'claimed_at')::timestamptz, a.resolved_at) AS desde
  FROM public.agent_approvals a
 WHERE a.status = 'granted'
   AND (a.result->>'execution' = 'unknown'
        OR (a.result->>'execution' = 'in_progress'
            AND coalesce((a.result->>'claimed_at')::timestamptz, a.resolved_at) < now() - interval '10 minutes'))
UNION ALL
SELECT 'auditoria',
       a.id::text,
       a.org_id,
       a.agent_id,
       a.action_type,
       'sin_auditoria',
       NULL,
       a.resolved_at
  FROM public.agent_approvals a
 WHERE a.status = 'granted'
   AND coalesce(a.result->>'execution', '') NOT IN ('in_progress', 'unknown')
   AND a.resolved_at < now() - interval '10 minutes'
   -- La auditoría de la resolución: run de la misma org y agente, con el
   -- approval_id y el action_type de la aprobación, y su acción 'ok' del mismo
   -- tipo. Un run ajeno que solo mencione el approval_id no la oculta.
   AND NOT EXISTS (
         SELECT 1
           FROM public.agent_runs r
           JOIN public.agent_actions x ON x.run_id = r.id
          WHERE r.org_id = a.org_id
            AND r.agent_id = a.agent_id
            AND r.input->>'approval_id' = a.id::text
            AND r.input->>'action_type' = a.action_type
            AND r.status = 'succeeded'
            AND x.org_id = a.org_id
            AND x.action_type = a.action_type
            AND x.status = 'ok')
UNION ALL
SELECT 'idempotencia',
       k.idempotency_key,
       k.org_id,
       k.agent_id,
       k.method || ' ' || k.endpoint,
       'in_progress',
       NULL,
       k.created_at
  FROM public.idempotency_keys k
 WHERE k.response_status = 102
   AND k.created_at < now() - interval '10 minutes'
   AND k.idempotency_key NOT ILIKE 'human-proof:%'
 ORDER BY desde;
