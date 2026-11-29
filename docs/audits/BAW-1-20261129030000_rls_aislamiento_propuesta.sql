-- =============================================================================
-- BAW-1 · PROPUESTA de migración 20261129030000 — huecos H1, H2, H3, H7 y H8
-- =============================================================================
-- ⚠️ NO es una migración todavía: vive en docs/audits/ a propósito, fuera de
-- supabase/migrations/, para que la prueba tests/rls/ siga mostrando los
-- huecos como fallos esperados documentados hasta que Fran decida.
--
-- Para adoptarla (PR dedicado, con OK de Fran — CLAUDE.md §1.4):
--   1. Correr en prod la verificación de SOLO LECTURA de la sección PRE-FLIGHT.
--   2. git mv este archivo a supabase/migrations/20261129030000_rls_aislamiento_baw1.sql
--   3. Quitar de tests/rls/expected-failures.sql las filas con gap_id H1, H2, H3, H7, H8
--      (si no, la prueba marca XPASS y falla: así se detecta el cierre).
--   4. Aplicar en prod y agregar su sha256 a supabase/ci/applied-migrations.sha256.
--
-- Evidencia: el job db-reset corre la prueba dos veces — sobre la cadena
-- actual y sobre la cadena + este archivo — y exige que con el archivo estos
-- huecos queden PASS sin cambiar ningún resultado positivo (tests/rls/run.sh
-- --with-proposal). Ver docs/audits/BAW-1-aislamiento-rls.md.
--
-- rls-test-closes: H1 H2 H3 H7 H8
-- rls-test-accepts-change: CORE|anon|organizations|KIOSK_SLUG_LOOKUP (conserje)|allowed->denied — H1 deja sin org al kiosco conserje sin sesión si prod hoy NO tiene RLS en organizations; decidir antes de adoptar (ver PRE-FLIGHT)
-- Fuera de esta propuesta (no son pequeños): H4 miembros desactivados, H5
-- referencias a padres de otra org, H6 RPC user_org_ids/user_is_org_admin.
-- =============================================================================
--
-- PRE-FLIGHT (solo lectura, en prod, antes de adoptar):
--
--   SELECT c.relname, c.relrowsecurity
--   FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
--   WHERE n.nspname = 'public' AND c.relname IN ('organizations', 'escalation_rules', 'unit_prices');
--
--   * organizations.relrowsecurity = true  → la sección H1 es no-op en prod
--     (20260429203827_rls_hotfix_s9.sql:2 dice que prod ya la tenía habilitada).
--   * organizations.relrowsecurity = false → NO adoptar H1 sin decidir antes
--     el kiosco conserje: src/app/[orgSlug]/conserje/page.tsx:713-717 resuelve
--     la org por slug con el cliente del navegador (anon) y dejaría de cargar.
--
--   SELECT count(*) FROM public.media_assets m JOIN public.units u ON u.id = m.unit_id
--   WHERE m.org_id IS NOT NULL AND m.org_id <> u.org_id;   -- esperado 0
--   SELECT count(*) FROM public.unit_spaces s JOIN public.units u ON u.id = s.unit_id
--   WHERE s.org_id IS NOT NULL AND s.org_id <> u.org_id;   -- esperado 0
--   (si no da 0, esas filas ya no se podrían editar desde el navegador hasta corregirlas)
-- =============================================================================

BEGIN;

-- ---------------------------------------------------------------------------
-- H1 · organizations sin RLS en la cadena de migraciones
--   supabase/ci/bootstrap.sql:18 crea la tabla sin ENABLE ROW LEVEL SECURITY y
--   ninguna migración lo habilita; las policies organizations_select/update
--   (20260429203827) existen pero no aplican. En cualquier base reconstruida
--   desde el repo, anon y authenticated (que tienen ALL por los GRANT default)
--   leen, editan y borran (en cascada) cualquier org.
--   Con RLS: lectura/edición solo para miembros (policies vigentes), INSERT y
--   DELETE solo service-role (onboarding, admin) — lo que ya dice el código.
-- ---------------------------------------------------------------------------
ALTER TABLE public.organizations ENABLE ROW LEVEL SECURITY;

-- ---------------------------------------------------------------------------
-- H2 · escalation_rules y unit_prices sin RLS en la cadena
--   20261001010000 les quitó la policy allow_all pero no habilita RLS; en una
--   base reconstruida authenticated conserva SELECT/INSERT/UPDATE/DELETE.
--   Cero lectores en src/ (20261001010000:314-318). Sin policies → solo service-role.
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF to_regclass('public.escalation_rules') IS NOT NULL THEN
    EXECUTE 'ALTER TABLE public.escalation_rules ENABLE ROW LEVEL SECURITY';
  END IF;
  IF to_regclass('public.unit_prices') IS NOT NULL THEN
    EXECUTE 'ALTER TABLE public.unit_prices ENABLE ROW LEVEL SECURITY';
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- H3 · media_assets / unit_spaces: la policy valida la org de la UNIDAD pero no
--   la columna org_id. Hoy un miembro de A puede insertar/actualizar filas de
--   su unidad con org_id = B. El navegador siempre escribe org_id = unit.org_id
--   (units/[id]/media/page.tsx:68-70,116-118), así que exigir coherencia no
--   cambia ningún flujo; NULL se tolera por filas legacy.
-- ---------------------------------------------------------------------------
DROP POLICY IF EXISTS media_assets_insert ON public.media_assets;
DROP POLICY IF EXISTS media_assets_update ON public.media_assets;

CREATE POLICY media_assets_insert ON public.media_assets
  FOR INSERT TO authenticated
  WITH CHECK (EXISTS (
    SELECT 1 FROM public.units u
    WHERE u.id = media_assets.unit_id
      AND u.org_id IN (SELECT public.user_org_ids(auth.uid()))
      AND (media_assets.org_id IS NULL OR media_assets.org_id = u.org_id)
  ));

CREATE POLICY media_assets_update ON public.media_assets
  FOR UPDATE TO authenticated
  USING (EXISTS (
    SELECT 1 FROM public.units u
    WHERE u.id = media_assets.unit_id
      AND u.org_id IN (SELECT public.user_org_ids(auth.uid()))
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM public.units u
    WHERE u.id = media_assets.unit_id
      AND u.org_id IN (SELECT public.user_org_ids(auth.uid()))
      AND (media_assets.org_id IS NULL OR media_assets.org_id = u.org_id)
  ));

DROP POLICY IF EXISTS unit_spaces_insert ON public.unit_spaces;
DROP POLICY IF EXISTS unit_spaces_update ON public.unit_spaces;

CREATE POLICY unit_spaces_insert ON public.unit_spaces
  FOR INSERT TO authenticated
  WITH CHECK (EXISTS (
    SELECT 1 FROM public.units u
    WHERE u.id = unit_spaces.unit_id
      AND u.org_id IN (SELECT public.user_org_ids(auth.uid()))
      AND (unit_spaces.org_id IS NULL OR unit_spaces.org_id = u.org_id)
  ));

CREATE POLICY unit_spaces_update ON public.unit_spaces
  FOR UPDATE TO authenticated
  USING (EXISTS (
    SELECT 1 FROM public.units u
    WHERE u.id = unit_spaces.unit_id
      AND u.org_id IN (SELECT public.user_org_ids(auth.uid()))
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM public.units u
    WHERE u.id = unit_spaces.unit_id
      AND u.org_id IN (SELECT public.user_org_ids(auth.uid()))
      AND (unit_spaces.org_id IS NULL OR unit_spaces.org_id = u.org_id)
  ));

-- ---------------------------------------------------------------------------
-- H7 · property_owners_update sin WITH CHECK + rama "OR user_id = auth.uid()"
--   Postgres reutiliza el USING como check: un PM de A puede, en UNA sentencia,
--   ligarse un propietario propio (user_id := él) y moverlo a la org B
--   (org_id := B) — la fila nueva pasa por la rama user_id. Lo mismo un
--   propietario con portal sobre su propia fila. No se puede expresar "org_id
--   no cambia" en una policy sin recursión sobre la misma tabla, así que se
--   usa un trigger: desde el cliente (authenticated) solo se puede cambiar
--   org_id hacia una org donde el usuario es PM (misma regla que el USING).
--   service-role/postgres no pasan por aquí (current_user distinto).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.property_owners_guard_org_move()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     AND current_user IN ('authenticated', 'anon')
     AND NOT EXISTS (
       SELECT 1 FROM public.org_members om
       WHERE om.user_id = auth.uid()
         AND om.org_id = NEW.org_id
         AND om.is_active
         AND om.role IN ('pm_owner'::member_role, 'pm_admin'::member_role, 'pm_operator'::member_role)
     ) THEN
    RAISE EXCEPTION 'property_owners: no puedes mover un propietario a una org donde no eres PM'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS property_owners_guard_org_move ON public.property_owners;
CREATE TRIGGER property_owners_guard_org_move
  BEFORE UPDATE OF org_id ON public.property_owners
  FOR EACH ROW EXECUTE FUNCTION public.property_owners_guard_org_move();

-- ---------------------------------------------------------------------------
-- H8 · RPC SECURITY DEFINER internas ejecutables por authenticated
--   20260503133055_v1_security_hardening.sql:18-26 quiso dejarlas "solo
--   service_role" pero solo revocó a anon/public; authenticated conserva
--   EXECUTE por los default privileges de Supabase. Escriben sin filtro de org:
--   expire_pending_approvals() expira aprobaciones de TODAS las orgs,
--   purge_expired_idempotency() borra llaves de todas, touch_agent_credential(id)
--   toca cualquier credencial. Único caller: src/lib/agents/auth.ts:198,297 con
--   createServiceClient() → service_role, no se afecta.
-- ---------------------------------------------------------------------------
REVOKE EXECUTE ON FUNCTION public.expire_pending_approvals() FROM authenticated;
REVOKE EXECUTE ON FUNCTION public.purge_expired_idempotency() FROM authenticated;
REVOKE EXECUTE ON FUNCTION public.touch_agent_credential(uuid) FROM authenticated;

COMMIT;
