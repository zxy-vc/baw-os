-- #175 · Ninguna credencial de agente puede tener '*' ni 'approvals:resolve'
-- ============================================================================
-- Contexto: la emisión (POST /api/admin/agents/[id]/credentials) ya rechaza
-- ambos scopes desde BAW-26 (#173), pero una fila vieja o escrita directo en la
-- BD (las policies RLS de agent_credentials permiten INSERT/UPDATE a
-- owners/admins sin mirar `scopes`) los seguía trayendo. El código ya no los
-- honra (authenticateAgentRequest / verifyAgentBearer rechazan la credencial
-- entera); esta migración cierra la BD:
--
--   1. NEUTRALIZA: quita '*' y 'approvals:resolve' de TODAS las filas que los
--      tengan (activas, revocadas o expiradas). El resto de sus scopes queda
--      igual. Antes de correrla, revisa la auditoría de solo lectura
--      docs/audits/175-agent-credentials-forbidden-scopes.sql para saber qué
--      credenciales activas cambian (y decidir si conviene revocarlas).
--   2. RESTRINGE: CHECK agent_credentials_scopes_not_forbidden. Ningún INSERT
--      ni UPDATE (service-role incluido) puede volver a guardarlos.
--
-- Orden dentro de la transacción: primero (1) y luego (2), así el CHECK se
-- valida sobre filas ya limpias y nunca falla por datos existentes.
-- Idempotente: (1) no toca nada la segunda vez y (2) hace DROP … IF EXISTS.
-- No crea tablas ni cambia ninguna otra columna. scopes es NOT NULL.
--
-- ⚠️ NO EJECUTADA en prod. La corre Fran a mano después del merge.
-- Rollback (solo quita la restricción; los scopes quitados no se restauran):
--   ALTER TABLE public.agent_credentials
--     DROP CONSTRAINT IF EXISTS agent_credentials_scopes_not_forbidden;
-- ============================================================================

BEGIN;

-- 1) Neutralizar filas existentes.
UPDATE public.agent_credentials
   SET scopes = array_remove(array_remove(scopes, '*'), 'approvals:resolve')
 WHERE scopes && ARRAY['*', 'approvals:resolve']::text[];

-- 2) Restringir.
ALTER TABLE public.agent_credentials
  DROP CONSTRAINT IF EXISTS agent_credentials_scopes_not_forbidden;

ALTER TABLE public.agent_credentials
  ADD CONSTRAINT agent_credentials_scopes_not_forbidden
  CHECK (NOT (scopes && ARRAY['*', 'approvals:resolve']::text[]));

COMMENT ON CONSTRAINT agent_credentials_scopes_not_forbidden ON public.agent_credentials IS
  '#175: los agentes no tienen comodín ni resuelven aprobaciones (las resuelve un humano en /api/admin/approvals).';

COMMIT;
