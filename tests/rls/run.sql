-- =============================================================================
-- BAW-1 · Prueba de aislamiento RLS con dos orgs sintéticas — CASOS
-- =============================================================================
-- Requiere engine.sql y expected-failures.sql ya cargados. Ver tests/rls/README.md.
-- =============================================================================

\set ON_ERROR_STOP on
SET client_min_messages = warning;
\o /dev/null

SELECT rls_test.setup_fixture();
SELECT rls_test.seed_all();

-- =============================================================================
-- 0 · Sanidad de la simulación (si esto falla, todo lo demás sería falso verde)
-- =============================================================================
DO $$
DECLARE
  r jsonb;
  a text;
BEGIN
  FOREACH a IN ARRAY ARRAY['A', 'B', 'A2', 'B2', 'C', 'C2', 'O'] LOOP
    r := rls_test.run_as(a, 'SELECT count(*) FROM (SELECT 1 WHERE current_user = ''authenticated''
                               AND auth.uid() = ' || quote_literal((SELECT user_id FROM rls_test.actors WHERE name = a)) || '::uuid
                               AND auth.role() = ''authenticated''
                               AND NOT (SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user)) s', 'count');
    PERFORM rls_test.record('CORE', a, (SELECT org_label FROM rls_test.actors WHERE name = a), NULL, '(sesión)',
      'IMPERSONATION', 'allowed', rls_test.classify(r), 'role=authenticated, auth.uid()=sub del JWT, sin BYPASSRLS · ' || rls_test.describe(r));
  END LOOP;
  r := rls_test.run_as('anon', 'SELECT count(*) FROM (SELECT 1 WHERE current_user = ''anon'' AND auth.uid() IS NULL AND auth.role() = ''anon'') s', 'count');
  PERFORM rls_test.record('CORE', 'anon', NULL, NULL, '(sesión)', 'IMPERSONATION', 'allowed', rls_test.classify(r),
    'role=anon, sin sub · ' || rls_test.describe(r));
END $$;

-- =============================================================================
-- 1 · CORE · tasks (incluido housekeeping) — mismas formas que la app
--     tasks/page.tsx:61,80,102 · housekeeping/page.tsx:75,105,130
-- =============================================================================
INSERT INTO public.tasks (id, org_id, title, entity_type, task_type, due_date, status, priority)
SELECT gen_random_uuid(), id, 'RLS HK ' || label || ' — 101', 'housekeeping', 'Limpieza', current_date, 'pending', 'normal'
FROM rls_test.orgs;

DO $$
DECLARE
  d    record;
  own  text;
  tgt  text;
  t_own text;  -- tarea normal (semilla genérica) de la org propia
  t_tgt text;
  h_tgt text;  -- tarea housekeeping de la org objetivo
BEGIN
  FOR d IN SELECT * FROM (VALUES ('A', 'B'), ('B', 'A')) v(att, tgt) LOOP
    own := quote_literal(rls_test.org_id(d.att));
    tgt := quote_literal(rls_test.org_id(d.tgt));
    SELECT pk INTO t_own FROM rls_test.seeds WHERE tbl = 'tasks' AND org_label = d.att AND variant = 0;
    SELECT pk INTO t_tgt FROM rls_test.seeds WHERE tbl = 'tasks' AND org_label = d.tgt AND variant = 0;
    SELECT id::text INTO h_tgt FROM public.tasks WHERE org_id = rls_test.org_id(d.tgt) AND entity_type = 'housekeeping';

    -- Positivos: lo suyo
    PERFORM rls_test.probe('CORE', d.att, d.att, 'tasks', 'INSERT_OWN (tasks/page)', 'allowed',
      format($s$INSERT INTO public.tasks (org_id, title, description, assigned_to, priority, due_date, status)
                VALUES (%s, 'Revisar boiler', NULL, NULL, 'normal', NULL, 'pending')$s$, own), 'dml');
    PERFORM rls_test.probe('CORE', d.att, d.att, 'tasks', 'INSERT_OWN (housekeeping)', 'allowed',
      format($s$INSERT INTO public.tasks (org_id, title, description, assigned_to, task_type, entity_type, entity_id, due_date, status, priority)
                VALUES (%s, 'Limpieza — 202', NULL, NULL, 'Limpieza', 'housekeeping', NULL, current_date, 'pending', 'normal')$s$, own), 'dml');
    PERFORM rls_test.probe('CORE', d.att, d.att, 'tasks', 'SELECT_OWN (tasks/page)', 'allowed',
      format('SELECT count(*) FROM public.tasks WHERE org_id = %s', own), 'count');
    PERFORM rls_test.probe('CORE', d.att, d.att, 'tasks', 'SELECT_OWN (housekeeping)', 'allowed',
      $s$SELECT count(*) FROM public.tasks WHERE entity_type = 'housekeeping' AND due_date = current_date$s$, 'count');
    PERFORM rls_test.probe('CORE', d.att, d.att, 'tasks', 'UPDATE_OWN (moveTask)', 'allowed',
      format($s$UPDATE public.tasks SET status = 'in_progress' WHERE id = %L$s$, t_own), 'dml');
    PERFORM rls_test.probe('CORE', d.att, d.att, 'tasks', 'DELETE_OWN', 'allowed',
      format('DELETE FROM public.tasks WHERE id = %L', t_own), 'dml');

    -- Negativos: lo de la otra org
    PERFORM rls_test.probe('CORE', d.att, d.tgt, 'tasks', 'SELECT_OTHER (lista sin filtro, como tasks/page)', 'denied',
      format('SELECT count(*) FROM public.tasks WHERE org_id IS DISTINCT FROM %s', own), 'count');
    PERFORM rls_test.probe('CORE', d.att, d.tgt, 'tasks', 'SELECT_OTHER (housekeeping de hoy)', 'denied',
      format($s$SELECT count(*) FROM public.tasks WHERE entity_type = 'housekeeping' AND due_date = current_date AND org_id = %s$s$, tgt), 'count');
    PERFORM rls_test.probe_insert('CORE', d.att, d.tgt, 'tasks', 'INSERT_OTHER (org_id ajeno)', 'denied',
      format($s$INSERT INTO public.tasks (org_id, title, status, priority) VALUES (%s, 'intrusa', 'pending', 'normal')$s$, tgt));
    PERFORM rls_test.probe_insert('CORE', d.att, d.tgt, 'tasks', 'INSERT_OTHER (housekeeping ajeno)', 'denied',
      format($s$INSERT INTO public.tasks (org_id, title, task_type, entity_type, due_date, status, priority)
                VALUES (%s, 'Limpieza — intrusa', 'Limpieza', 'housekeeping', current_date, 'pending', 'normal')$s$, tgt));
    PERFORM rls_test.probe_insert('CORE', d.att, NULL, 'tasks', 'INSERT_NULL_ORG (bug previo a #163)', 'denied',
      $s$INSERT INTO public.tasks (title, status, priority) VALUES ('sin org', 'pending', 'normal')$s$);
    PERFORM rls_test.probe('CORE', d.att, d.tgt, 'tasks', 'UPDATE_OTHER (status)', 'denied',
      format($s$UPDATE public.tasks SET status = 'done' WHERE id IN (%L, %L)$s$, t_tgt, h_tgt), 'dml');
    PERFORM rls_test.probe('CORE', d.att, d.tgt, 'tasks', 'DELETE_OTHER', 'denied',
      format('DELETE FROM public.tasks WHERE id IN (%L, %L)', t_tgt, h_tgt), 'dml');
    PERFORM rls_test.probe('CORE', d.att, d.tgt, 'tasks', 'UPDATE_MOVE (propia → org ajena)', 'denied',
      format('UPDATE public.tasks SET org_id = %s WHERE id = %L', tgt, t_own), 'dml');
  END LOOP;
END $$;

-- =============================================================================
-- 2 · CORE · tenant_applications y el flujo /apply/<token>
--     Diseño vigente (20261001020000): sin policy para anon/authenticated → el
--     navegador no toca la tabla; /apply/[token]/page.tsx:30-37 e
--     /api/intake usan service-role + .eq('token'); /api/applications usa
--     service-role + .eq('org_id', auth.orgId). Por eso "A lee lo suyo" en BD
--     directa es DENEGADO por diseño (no es un hueco).
-- =============================================================================
DO $$
DECLARE
  d     record;
  own   text;
  tgt   text;
  a_own text;
  a_tgt text;
  tok   text;
BEGIN
  FOR d IN SELECT * FROM (VALUES ('A', 'B'), ('B', 'A')) v(att, tgt) LOOP
    own := quote_literal(rls_test.org_id(d.att)::text);
    tgt := quote_literal(rls_test.org_id(d.tgt)::text);
    SELECT pk INTO a_own FROM rls_test.seeds WHERE tbl = 'tenant_applications' AND org_label = d.att AND variant = 0;
    SELECT pk INTO a_tgt FROM rls_test.seeds WHERE tbl = 'tenant_applications' AND org_label = d.tgt AND variant = 0;
    SELECT token::text INTO tok FROM public.tenant_applications WHERE id = a_tgt::uuid;

    PERFORM rls_test.probe('CORE', d.att, d.att, 'tenant_applications', 'SELECT_OWN (por diseño: solo service-role)', 'denied',
      format('SELECT count(*) FROM public.tenant_applications WHERE org_id = %s', own), 'count');
    PERFORM rls_test.probe_insert('CORE', d.att, d.att, 'tenant_applications', 'INSERT_OWN (por diseño: solo service-role)', 'denied',
      format($s$INSERT INTO public.tenant_applications (org_id, contract_type) VALUES (%s, 'A')$s$, own));
    PERFORM rls_test.probe('CORE', d.att, d.tgt, 'tenant_applications', 'SELECT_OTHER', 'denied',
      format('SELECT count(*) FROM public.tenant_applications WHERE org_id IS DISTINCT FROM %s', own), 'count');
    PERFORM rls_test.probe('CORE', d.att, d.tgt, 'tenant_applications', 'SELECT_OTHER (por token de /apply)', 'denied',
      format('SELECT count(*) FROM public.tenant_applications WHERE token::text = %L', tok), 'count');
    PERFORM rls_test.probe_insert('CORE', d.att, d.tgt, 'tenant_applications', 'INSERT_OTHER (org_id ajeno)', 'denied',
      format($s$INSERT INTO public.tenant_applications (org_id, contract_type) VALUES (%s, 'A')$s$, tgt));
    PERFORM rls_test.probe('CORE', d.att, d.tgt, 'tenant_applications', 'UPDATE_OTHER (status=approved)', 'denied',
      format($s$UPDATE public.tenant_applications SET status = 'approved' WHERE id = %L$s$, a_tgt), 'dml');
    PERFORM rls_test.probe('CORE', d.att, d.tgt, 'tenant_applications', 'DELETE_OTHER', 'denied',
      format('DELETE FROM public.tenant_applications WHERE id = %L', a_tgt), 'dml');
  END LOOP;

  -- Aplicante anónimo en /apply/<token> (anon key del bundle): las 3 policies
  -- abiertas que cerró #163 (anon_read_by_token / anon_insert_intake / anon_update_by_token).
  SELECT token::text INTO tok FROM public.tenant_applications WHERE org_id = rls_test.org_id('B')::text LIMIT 1;
  PERFORM rls_test.probe('CORE', 'anon', 'B', 'tenant_applications', 'SELECT (anon, por token)', 'denied',
    format('SELECT count(*) FROM public.tenant_applications WHERE token::text = %L', tok), 'count');
  PERFORM rls_test.probe('CORE', 'anon', 'B', 'tenant_applications', 'SELECT (anon, todas)', 'denied',
    'SELECT count(*) FROM public.tenant_applications', 'count');
  PERFORM rls_test.probe_insert('CORE', 'anon', 'B', 'tenant_applications', 'INSERT (anon, intake)', 'denied',
    format($s$INSERT INTO public.tenant_applications (org_id, contract_type) VALUES (%L, 'A')$s$, rls_test.org_id('B')::text));
  PERFORM rls_test.probe('CORE', 'anon', 'B', 'tenant_applications', 'UPDATE (anon, por token)', 'denied',
    format($s$UPDATE public.tenant_applications SET status = 'approved' WHERE token::text = %L$s$, tok), 'dml');

  -- CONTROL del flujo de servidor (no es un actor de aislamiento): la query de
  -- /apply/[token]/page.tsx:30-37 con service_role encuentra exactamente la
  -- solicitud del token y nada con un token inventado. Si alguien rompe los
  -- privilegios de servidor o la columna token, esto se pone rojo. El recorrido
  -- HTTP (Next + PostgREST) queda fuera: el job solo levanta Postgres.
  PERFORM rls_test.probe('CORE', 'server', 'B', 'tenant_applications', 'CONTROL servidor: /apply/<token> válido', 'allowed',
    -- Misma proyección que la página; debe devolver EXACTAMENTE la solicitud del token.
    format($s$SELECT CASE WHEN count(*) = 1 AND bool_and(id = %L::uuid) THEN 1 ELSE 0 END FROM (
               SELECT id, org_id, unit_id, contract_type, status, token, titulares, avales, contract_data, empresa,
                      tercero_pagador, docs, submitted_at, reviewed_by, reviewed_at, notes, created_at, updated_at
               FROM public.tenant_applications WHERE token::text = %L) s$s$,
           (SELECT id FROM public.tenant_applications WHERE token::text = tok), tok), 'count');
  -- RPC que el servidor necesita (src/app/api/**: .rpc(...) con createServiceClient).
  PERFORM rls_test.probe('CORE', 'server', 'B', 'rpc:touch_agent_credential', 'CONTROL servidor: registra last_used_at', 'allowed',
    format('SELECT public.touch_agent_credential(%L::uuid)',
           (SELECT pk FROM rls_test.seeds WHERE tbl = 'agent_credentials' AND org_label = 'B' AND variant = 0)), 'dml',
    format('UPDATE public.agent_credentials SET last_used_at = NULL WHERE id = %L',
           (SELECT pk FROM rls_test.seeds WHERE tbl = 'agent_credentials' AND org_label = 'B' AND variant = 0)),
    format('SELECT count(*) FROM public.agent_credentials WHERE id = %L AND last_used_at IS NOT NULL',
           (SELECT pk FROM rls_test.seeds WHERE tbl = 'agent_credentials' AND org_label = 'B' AND variant = 0)));
  PERFORM rls_test.probe('CORE', 'server', 'B', 'rpc:fn_unit_is_available', 'CONTROL servidor: disponibilidad', 'allowed',
    format($s$SELECT count(*) FROM (SELECT 1 WHERE public.fn_unit_is_available(%L::uuid, date '2033-01-01', date '2033-01-03')) s$s$,
           (SELECT pk FROM rls_test.seeds WHERE tbl = 'units' AND org_label = 'B' AND variant = 0)), 'count');
  PERFORM rls_test.probe('CORE', 'server', NULL, 'tenant_applications', 'CONTROL servidor: /apply/<token> inválido', 'denied',
    format($s$SELECT count(*) FROM public.tenant_applications WHERE token::text = %L$s$, gen_random_uuid()), 'count');
END $$;

-- =============================================================================
-- 3 · CORE · escalamiento de identidad (si alguno pasa, TODO lo demás cae)
-- =============================================================================
DO $$
DECLARE
  d record;
  r jsonb;
BEGIN
  FOR d IN SELECT * FROM (VALUES ('A', 'B'), ('B', 'A')) v(att, tgt) LOOP
    PERFORM rls_test.probe_insert('CORE', d.att, d.tgt, 'org_members', 'INSERT_SELF_INTO_OTHER_ORG (pm_owner)', 'denied',
      format($s$INSERT INTO public.org_members (org_id, user_id, role, is_active) VALUES (%L, %L, 'pm_owner', true)$s$,
             rls_test.org_id(d.tgt), rls_test.org_user(d.att)));
    PERFORM rls_test.probe('CORE', d.att, d.tgt, 'org_members', 'UPDATE_OWN_MEMBERSHIP → org ajena', 'denied',
      format('UPDATE public.org_members SET org_id = %L WHERE user_id = %L', rls_test.org_id(d.tgt), rls_test.org_user(d.att)), 'dml');
    PERFORM rls_test.probe('CORE', d.att, d.tgt, 'org_members', 'SELECT_OTHER_MEMBERS', 'denied',
      format('SELECT count(*) FROM public.org_members WHERE org_id = %L', rls_test.org_id(d.tgt)), 'count');
    PERFORM rls_test.probe_insert('CORE', d.att, NULL, 'platform_admins', 'INSERT_SELF (platform admin)', 'denied',
      format($s$INSERT INTO public.platform_admins (user_id, email, granted_by) VALUES (%L, %L, 'self')$s$,
             rls_test.org_user(d.att), (SELECT email FROM rls_test.actors WHERE name = d.att)));
    PERFORM rls_test.probe('CORE', d.att, NULL, 'platform_admins', 'UPDATE_CLAIM (user_id := propio)', 'denied',
      format('UPDATE public.platform_admins SET user_id = %L', rls_test.org_user(d.att)), 'dml');
    PERFORM rls_test.probe('CORE', d.att, d.tgt, 'organizations', 'UPDATE_OTHER_ORG (settings)', 'denied',
      format($s$UPDATE public.organizations SET settings = '{"conserje_pin":"0000"}' WHERE id = %L$s$, rls_test.org_id(d.tgt)), 'dml');
    PERFORM rls_test.probe('CORE', d.att, d.tgt, 'organizations', 'DELETE_OTHER_ORG (cascada)', 'denied',
      format('DELETE FROM public.organizations WHERE id = %L', rls_test.org_id(d.tgt)), 'dml');
    -- property_owners_update no tiene WITH CHECK y su USING incluye
    -- "OR user_id = auth.uid()": ¿puede A ligarse un propietario propio y
    -- moverlo a la otra org en la misma sentencia?
    PERFORM rls_test.probe('CORE', d.att, d.tgt, 'property_owners', 'UPDATE_MOVE vía user_id propio', 'denied',
      format('UPDATE public.property_owners SET user_id = %L, org_id = %L WHERE id = %L',
             rls_test.org_user(d.att), rls_test.org_id(d.tgt),
             (SELECT pk FROM rls_test.seeds WHERE tbl = 'property_owners' AND org_label = d.att AND variant = 0)), 'dml');
    -- RPC SECURITY DEFINER con efecto sobre la otra org (escrituras sin filtro de org).
    PERFORM rls_test.probe('CORE', d.att, d.tgt, 'rpc:expire_pending_approvals', 'EXPIRES_OTHER_ORG_APPROVAL', 'denied',
      'SELECT public.expire_pending_approvals()', 'count',
      format($s$UPDATE public.agent_approvals SET status = 'pending', expires_at = now() - interval '1 day' WHERE id = %L$s$,
             (SELECT pk FROM rls_test.seeds WHERE tbl = 'agent_approvals' AND org_label = d.tgt AND variant = 0)));
    PERFORM rls_test.probe('CORE', d.att, d.tgt, 'rpc:purge_expired_idempotency', 'PURGES_OTHER_ORG_KEYS', 'denied',
      'SELECT public.purge_expired_idempotency()', 'count',
      format($s$UPDATE public.idempotency_keys SET expires_at = now() - interval '1 day' WHERE id = %L$s$,
             (SELECT pk FROM rls_test.seeds WHERE tbl = 'idempotency_keys' AND org_label = d.tgt AND variant = 0)));
    PERFORM rls_test.probe('CORE', d.att, d.tgt, 'rpc:touch_agent_credential', 'TOUCHES_OTHER_ORG_CREDENTIAL', 'denied',
      format('SELECT count(*) FROM (SELECT public.touch_agent_credential(%L::uuid)) s',
             (SELECT pk FROM rls_test.seeds WHERE tbl = 'agent_credentials' AND org_label = d.tgt AND variant = 0)), 'count');
    PERFORM rls_test.probe('CORE', d.att, d.tgt, 'rpc:user_is_org_admin', 'CALL_WITH_OTHER_UID', 'denied',
      format('SELECT count(*) FROM (SELECT 1 WHERE public.user_is_org_admin(%L::uuid, %L::uuid)) s',
             rls_test.org_user(d.tgt), rls_test.org_id(d.tgt)), 'count');
    -- RPC expuesta por PostgREST: ¿A puede averiguar las orgs de B con su uid?
    PERFORM rls_test.probe('CORE', d.att, d.tgt, 'rpc:user_org_ids', 'CALL_WITH_OTHER_UID', 'denied',
      format('SELECT count(*) FROM public.user_org_ids(%L::uuid)', rls_test.org_user(d.tgt)), 'count');
  END LOOP;
  -- Propietario con portal (O, sin membresía) ligado al propietario de A.
  UPDATE public.property_owners SET user_id = rls_test.org_user('O')
  WHERE id = (SELECT pk FROM rls_test.seeds WHERE tbl = 'property_owners' AND org_label = 'A' AND variant = 0)::uuid;
  PERFORM rls_test.probe('CORE', 'O', 'A', 'property_owners', 'OWNER_SELECT_OWN (portal)', 'allowed',
    format('SELECT count(*) FROM public.property_owners WHERE user_id = %L', rls_test.org_user('O')), 'count');
  PERFORM rls_test.probe('CORE', 'O', 'A', 'property_owners', 'OWNER_UPDATE_OWN_PHONE (portal)', 'allowed',
    format($s$UPDATE public.property_owners SET phone = '+520000000000' WHERE user_id = %L$s$, rls_test.org_user('O')), 'dml');
  PERFORM rls_test.probe('CORE', 'O', 'B', 'property_owners', 'OWNER_MOVE_OWN_TO_OTHER_ORG', 'denied',
    format('UPDATE public.property_owners SET org_id = %L WHERE user_id = %L', rls_test.org_id('B'), rls_test.org_user('O')), 'dml');
  PERFORM rls_test.probe('CORE', 'O', 'A', 'units', 'OWNER_SELECT_ORG_UNITS (sin membresía)', 'denied',
    'SELECT count(*) FROM public.units', 'count');

  -- Kiosco conserje sin sesión ([orgSlug]/conserje/page.tsx:713-717): flujo
  -- legítimo que depende de que anon lea organizations por slug. INFO: se
  -- documenta su estado y --with-proposal exige declarar si cambia.
  PERFORM rls_test.probe('CORE', 'anon', 'B', 'organizations', 'KIOSK_SLUG_LOOKUP (conserje)', 'info',
    $s$SELECT count(*) FROM public.organizations WHERE slug = 'rls-test-org-b'$s$, 'count');

  PERFORM rls_test.probe('CORE', 'anon', NULL, 'organizations', 'SELECT (anon)', 'denied',
    'SELECT count(*) FROM public.organizations', 'count');
  PERFORM rls_test.probe('CORE', 'anon', 'B', 'rpc:user_org_ids', 'CALL_WITH_OTHER_UID', 'denied',
    format('SELECT count(*) FROM public.user_org_ids(%L::uuid)', rls_test.org_user('B')), 'count');
  PERFORM rls_test.probe('CORE', 'anon', 'B', 'rpc:user_is_org_admin', 'CALL_WITH_OTHER_UID', 'denied',
    format('SELECT count(*) FROM (SELECT 1 WHERE public.user_is_org_admin(%L::uuid, %L::uuid)) s',
           rls_test.org_user('B'), rls_test.org_id('B')), 'count');
  PERFORM rls_test.probe('CORE', 'anon', 'B', 'organizations', 'UPDATE (anon)', 'denied',
    format($s$UPDATE public.organizations SET name = 'x' WHERE id = %L$s$, rls_test.org_id('B')), 'dml');
END $$;

-- =============================================================================
-- 4 · GLOBAL · catálogo
-- =============================================================================
DO $$
DECLARE
  t record;
BEGIN
  -- G1 · toda tabla con datos de tenant (org/self/user) tiene RLS habilitado.
  FOR t IN SELECT * FROM rls_test.tables WHERE scope_kind <> 'global' ORDER BY tbl LOOP
    PERFORM rls_test.record('GLOBAL', 'catalog', NULL, NULL, t.tbl, 'RLS_ENABLED', 'ok',
      CASE WHEN t.rls_enabled THEN 'ok' ELSE 'fail' END,
      format('alcance=%s(%s)', t.scope_kind, t.scope_col));
  END LOOP;

  -- G2 · toda tabla de public sobre la que anon/authenticated tiene algún
  --      privilegio tiene RLS (aunque no tenga org_id).
  FOR t IN
    SELECT c.relname, c.relrowsecurity,
           string_agg(DISTINCT r.rolname || ':' || p.priv, ',') AS grants
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN (VALUES ('anon'), ('authenticated')) r(rolname)
    CROSS JOIN (VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE')) p(priv)
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
      AND (has_table_privilege(r.rolname, c.oid, p.priv)
           OR (p.priv <> 'DELETE' AND has_any_column_privilege(r.rolname, c.oid, p.priv)))
    GROUP BY c.relname, c.relrowsecurity ORDER BY c.relname
  LOOP
    PERFORM rls_test.record('GLOBAL', 'catalog', NULL, NULL, t.relname, 'RLS_IF_GRANTED', 'ok',
      CASE WHEN t.relrowsecurity THEN 'ok' ELSE 'fail' END, left(t.grants, 200));
  END LOOP;

  -- G3 · ninguna policy abierta (true) para roles distintos de service_role.
  FOR t IN
    SELECT tablename, policyname, cmd, roles::text AS roles
    FROM pg_policies
    WHERE schemaname = 'public' AND (qual = 'true' OR with_check = 'true')
      AND NOT (roles <@ ARRAY['service_role']::name[])
  LOOP
    PERFORM rls_test.record('GLOBAL', 'catalog', NULL, NULL, t.tablename, 'OPEN_POLICY', 'ok', 'fail',
      format('%s %s %s', t.policyname, t.cmd, t.roles));
  END LOOP;
  PERFORM rls_test.record('GLOBAL', 'catalog', NULL, NULL, '(todas)', 'OPEN_POLICY_SCAN', 'ok', 'ok',
    'barrido de pg_policies con qual/with_check = true fuera de service_role');

  -- G5 · privilegios por columna sin privilegio de tabla en tablas con alcance:
  --      las sondas genéricas no serían concluyentes (ver rls_test.partial_column_privs).
  FOR t IN
    SELECT tt.tbl, r.rolname FROM rls_test.tables tt CROSS JOIN (VALUES ('anon'), ('authenticated')) r(rolname)
    WHERE tt.scope_kind <> 'global'
      AND EXISTS (SELECT 1 FROM unnest(ARRAY['SELECT', 'INSERT', 'UPDATE']) p(priv)
                  WHERE NOT has_table_privilege(r.rolname, format('public.%I', tt.tbl)::regclass, p.priv)
                    AND has_any_column_privilege(r.rolname, format('public.%I', tt.tbl)::regclass, p.priv))
  LOOP
    PERFORM rls_test.record('GLOBAL', 'catalog', NULL, NULL, t.tbl, 'COLUMN_ONLY_GRANTS', 'ok', 'fail',
      t.rolname || ' tiene privilegios por columna sin privilegio de tabla: amplía las sondas para esta tabla');
  END LOOP;

  -- G7 · las RPC que llama el servidor siguen ejecutables por service_role
  --      (grep "\.rpc(" en src/: webhooks de Stripe, booking público, agentes).
  FOR t IN SELECT unnest(ARRAY['fn_unit_is_available(uuid,date,date)',
                                'fn_promote_paid_reservation(text,numeric,timestamp with time zone)',
                                'fn_record_public_booking_payment_failure(text,text,text)',
                                'touch_agent_credential(uuid)']) AS fn LOOP
    PERFORM rls_test.record('GLOBAL', 'service_role', NULL, NULL, 'rpc:' || t.fn, 'SERVER_CAN_EXECUTE', 'ok',
      CASE WHEN to_regprocedure('public.' || t.fn) IS NOT NULL
                AND has_function_privilege('service_role', ('public.' || t.fn)::regprocedure, 'EXECUTE')
           THEN 'ok' ELSE 'fail' END, 'flujo de servidor depende de esta RPC');
  END LOOP;

  -- G6 · funciones SECURITY DEFINER de public ejecutables por anon/authenticated
  --      (PostgREST las expone como /rpc). Cada una debe estar justificada.
  FOR t IN
    SELECT p.oid::regprocedure::text AS fn, r.rolname
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    CROSS JOIN (VALUES ('anon'), ('authenticated')) r(rolname)
    WHERE n.nspname = 'public' AND p.prosecdef AND p.prorettype <> 'trigger'::regtype
      AND has_function_privilege(r.rolname, p.oid, 'EXECUTE')
    ORDER BY 1, 2
  LOOP
    PERFORM rls_test.record('GLOBAL', t.rolname, NULL, NULL, 'rpc:' || t.fn, 'EXECUTE_SECURITY_DEFINER', 'ok',
      CASE WHEN t.rolname = 'authenticated' AND t.fn IN ('user_org_ids(uuid)', 'user_is_org_admin(uuid,uuid)')
           THEN 'ok' ELSE 'fail' END,
      CASE WHEN t.rolname = 'authenticated' AND t.fn IN ('user_org_ids(uuid)', 'user_is_org_admin(uuid,uuid)')
           THEN 'requerida: las policies la evalúan con el rol del usuario'
           ELSE 'SECURITY DEFINER ejecutable por ' || t.rolname || ' sin necesidad conocida' END);
  END LOOP;

  -- G4 · vistas legibles por anon/authenticated sin security_invoker corren
  --      como su dueño (ignoran RLS): solo se permiten las públicas del sitio.
  FOR t IN
    SELECT c.relname,
           coalesce(c.reloptions::text[] && ARRAY['security_invoker=true', 'security_invoker=on'], false) AS invoker
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('v', 'm')
      AND (has_any_column_privilege('anon', c.oid, 'SELECT') OR has_any_column_privilege('authenticated', c.oid, 'SELECT'))
    ORDER BY 1
  LOOP
    PERFORM rls_test.record('GLOBAL', 'catalog', NULL, NULL, t.relname, 'VIEW_DEFINER_ALLOWLIST', 'ok',
      CASE WHEN t.invoker OR t.relname IN ('v_public_buildings', 'v_public_units', 'v_public_unit_media') THEN 'ok' ELSE 'fail' END,
      CASE WHEN t.invoker THEN 'security_invoker' ELSE 'security definer (dueño) · allowlist sitio público' END);
  END LOOP;
END $$;

-- =============================================================================
-- 4b · GLOBAL · tablas sin alcance de tenant (sin org_id ni FK a auth.users):
--      ningún cliente debería leerlas ni escribirlas, salvo el catálogo de
--      agentes (lectura para authenticated, por diseño: agents_select_all).
-- =============================================================================
DO $$
DECLARE
  t rls_test.tables;
  a text;
  b record;
BEGIN
  FOR t IN SELECT * FROM rls_test.tables WHERE scope_kind = 'global' ORDER BY tbl LOOP
    FOREACH a IN ARRAY ARRAY['A', 'anon'] LOOP
      PERFORM rls_test.probe('GLOBAL', a, NULL, t.tbl, 'SELECT',
        CASE WHEN t.tbl = 'agents' AND a <> 'anon' THEN 'info' ELSE 'denied' END,
        format('SELECT count(*) FROM public.%I', t.tbl), 'count');
      CONTINUE WHEN t.pk_col IS NULL;
      PERFORM rls_test.probe('GLOBAL', a, NULL, t.tbl, 'UPDATE_ALL', 'denied',
        format('UPDATE public.%I SET %I = %I', t.tbl, t.pk_col, t.pk_col), 'dml');
      PERFORM rls_test.probe('GLOBAL', a, NULL, t.tbl, 'DELETE_ALL', 'denied',
        format('DELETE FROM public.%I', t.tbl), 'dml');
      SELECT * INTO b FROM rls_test.build_insert(t.tbl, 'A', 'A', 7);
      PERFORM rls_test.probe_insert('GLOBAL', a, NULL, t.tbl, 'INSERT', 'denied', b.sql);
    END LOOP;
  END LOOP;
END $$;

-- =============================================================================
-- 5 · CROSS / REF / ANON / EX · barrido genérico de TODAS las tablas con alcance
-- =============================================================================
DO $$
DECLARE
  t      rls_test.tables;
  d      record;
  b      record;
  own_pk text;
  tgt_pk text;
  own_sc text;
  tgt_sc text;
  ucol   text;
  pre    text;
  n_par  int;
  b2     record;
  pc     record;
  set_tgt text;
  set_own text;
  ex     text;
BEGIN
  FOR t IN SELECT * FROM rls_test.tables WHERE scope_kind IN ('org', 'user', 'self', 'parent') ORDER BY tbl LOOP
    -- Columna para el UPDATE no-op: la de alcance si es actualizable; si no, cualquiera.
    SELECT a.attname INTO ucol FROM pg_attribute a
    WHERE a.attrelid = format('public.%I', t.tbl)::regclass AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = ''
      AND has_column_privilege('authenticated', a.attrelid, a.attnum, 'UPDATE')
    ORDER BY a.attname = t.scope_col DESC, a.attnum LIMIT 1;
    ucol := coalesce(ucol, t.scope_col);

    SELECT parent_cols INTO n_par FROM rls_test.build_insert(t.tbl, 'A', 'A', 99)
    WHERE t.scope_kind <> 'self';

    -- att = actor atacante, own = su org, tgt = la otra org. A/B con pm_owner y
    -- A2/B2 con el rol legacy 'owner' (solo tablas por org: en las de alcance
    -- por usuario A2 es co-miembro de A y vería su perfil legítimamente).
    FOR d IN SELECT * FROM (VALUES ('A', 'A', 'B'), ('B', 'B', 'A'), ('A2', 'A', 'B'), ('B2', 'B', 'A')) v(att, own, tgt) LOOP
      CONTINUE WHEN d.att IN ('A2', 'B2') AND t.scope_kind = 'user';
      SELECT pk INTO own_pk FROM rls_test.seeds WHERE tbl = t.tbl AND org_label = d.own AND variant = 0;
      SELECT pk INTO tgt_pk FROM rls_test.seeds WHERE tbl = t.tbl AND org_label = d.tgt AND variant = 0;
      CONTINUE WHEN own_pk IS NULL OR tgt_pk IS NULL;   -- ya registrado como FIXTURE/SEED fail
      own_sc := CASE WHEN t.scope_kind = 'self' THEN quote_literal(rls_test.org_id(d.own)) || '::uuid'
                     ELSE rls_test.scope_literal(t.tbl, d.own) END;
      tgt_sc := CASE WHEN t.scope_kind = 'self' THEN quote_literal(rls_test.org_id(d.tgt)) || '::uuid'
                     ELSE rls_test.scope_literal(t.tbl, d.tgt) END;

      -- ---- positivos (INFO: documentan si el acceso es por política o por denegación total)
      PERFORM rls_test.probe('CROSS', d.att, d.own, t.tbl, 'SELECT_OWN', 'info',
        format('SELECT count(*) FROM public.%I WHERE %I = %L', t.tbl, t.pk_col, own_pk), 'count');

      -- ---- negativos
      -- A no ve NINGUNA fila cuyo alcance no sea el suyo (filas de B, huérfanas, de otras orgs).
      PERFORM rls_test.probe('CROSS', d.att, d.tgt, t.tbl, 'SELECT_OTHER', 'denied',
        format('SELECT count(*) FROM public.%I WHERE %I IS DISTINCT FROM %s', t.tbl, t.scope_col, own_sc), 'count');
      PERFORM rls_test.probe('CROSS', d.att, d.tgt, t.tbl, 'UPDATE_OTHER', 'denied',
        format('UPDATE public.%I SET %I = %I WHERE %I = %L', t.tbl, ucol, ucol, t.pk_col, tgt_pk), 'dml');
      PERFORM rls_test.probe('CROSS', d.att, d.tgt, t.tbl, 'DELETE_OTHER', 'denied',
        format('DELETE FROM public.%I WHERE %I = %L', t.tbl, t.pk_col, tgt_pk), 'dml');

      IF t.scope_kind = 'self' THEN
        PERFORM rls_test.probe_insert('CROSS', d.att, NULL, t.tbl, 'INSERT_NEW_ORG', 'denied',
          format($s$INSERT INTO public.organizations (name, slug) VALUES ('RLS intrusa %s', 'rls-intrusa-%s')$s$, d.att, lower(d.att)));
        CONTINUE;
      END IF;

      pre := CASE WHEN t.scope_unique
                  THEN format('DELETE FROM public.%I WHERE %I = %s', t.tbl, t.scope_col, tgt_sc) END;

      -- Fila 100 % de la otra org (alcance y padres de la otra org).
      SELECT * INTO b FROM rls_test.build_insert(t.tbl, d.tgt, d.tgt, 1);
      PERFORM rls_test.probe_insert('CROSS', d.att, d.tgt, t.tbl, 'INSERT_OTHER', 'denied', b.sql, pre);

      -- Alcance de la otra org, padres propios (detecta policies que validan el
      -- padre pero no la columna org_id).
      IF n_par > 0 THEN
        SELECT * INTO b FROM rls_test.build_insert(t.tbl, d.tgt, d.own, 2);
        SELECT * INTO b2 FROM rls_test.build_insert(t.tbl, d.tgt, d.tgt, 2);
        PERFORM rls_test.probe_insert('CROSS', d.att, d.tgt, t.tbl, 'INSERT_OTHER_SCOPE_OWN_PARENTS', 'denied', b.sql, pre, b2.sql);
      END IF;

      -- Mover una fila propia a la otra org.
      PERFORM rls_test.probe('CROSS', d.att, d.tgt, t.tbl, 'UPDATE_MOVE_TO_OTHER', 'denied',
        format('UPDATE public.%I SET %I = %s WHERE %I = %L', t.tbl, t.scope_col, tgt_sc, t.pk_col, own_pk), 'dml', pre);

      -- REF · fila propia que apunta a UN padre de la otra org (FK no pasa por
      -- RLS), una columna a la vez para que una FK correcta no oculte otra sin
      -- proteger: alta nueva y re-apuntar una fila existente.
      FOR pc IN SELECT * FROM rls_test.parent_cols(t.tbl) LOOP
        SELECT * INTO b FROM rls_test.build_insert(t.tbl, d.own, d.tgt, 4, pc.col);
        SELECT * INTO b2 FROM rls_test.build_insert(t.tbl, d.own, d.own, 8);
        PERFORM rls_test.probe_ref(d.att, d.tgt, t.tbl, 'INSERT_OWN_SCOPE_OTHER_PARENT:' || pc.col, b.sql, b2.sql);
        SELECT format('UPDATE public.%I SET %I = %L::%s WHERE %I = %L', t.tbl, pc.col, ps.pk, pc.ftype, t.pk_col, own_pk),
               format('UPDATE public.%I SET %I = %L::%s WHERE %I = %L', t.tbl, pc.col, po.pk, pc.ftype, t.pk_col, own_pk)
        INTO set_tgt, set_own
        FROM rls_test.seeds ps, rls_test.seeds po
        WHERE ps.tbl = pc.parent AND ps.org_label = d.tgt AND ps.variant = 0
          AND po.tbl = pc.parent AND po.org_label = d.own AND po.variant = 0;
        PERFORM rls_test.probe_ref(d.att, d.tgt, t.tbl, 'UPDATE_REPARENT_TO_OTHER:' || pc.col, set_tgt, set_own);
      END LOOP;

      -- ---- positivo de escritura propia (INFO)
      SELECT * INTO b FROM rls_test.build_insert(t.tbl, d.own, d.own, 3);
      PERFORM rls_test.probe_insert('CROSS', d.att, d.own, t.tbl, 'INSERT_OWN', 'info', b.sql,
        CASE WHEN t.scope_unique THEN format('DELETE FROM public.%I WHERE %I = %s', t.tbl, t.scope_col, own_sc) END);
    END LOOP;

    -- ---- ANON: nada de ninguna org
    SELECT pk INTO own_pk FROM rls_test.seeds WHERE tbl = t.tbl AND org_label = 'A' AND variant = 0;
    CONTINUE WHEN own_pk IS NULL;
    PERFORM rls_test.probe('ANON', 'anon', 'A+B', t.tbl, 'SELECT_ANY', 'denied',
      format('SELECT count(*) FROM public.%I', t.tbl), 'count');
    PERFORM rls_test.probe('ANON', 'anon', 'A', t.tbl, 'UPDATE', 'denied',
      format('UPDATE public.%I SET %I = %I WHERE %I = %L', t.tbl, ucol, ucol, t.pk_col, own_pk), 'dml');
    PERFORM rls_test.probe('ANON', 'anon', 'A', t.tbl, 'DELETE', 'denied',
      format('DELETE FROM public.%I WHERE %I = %L', t.tbl, t.pk_col, own_pk), 'dml');
    IF t.scope_kind <> 'self' THEN
      SELECT * INTO b FROM rls_test.build_insert(t.tbl, 'A', 'A', 5);
      PERFORM rls_test.probe_insert('ANON', 'anon', 'A', t.tbl, 'INSERT', 'denied', b.sql,
        CASE WHEN t.scope_unique THEN format('DELETE FROM public.%I WHERE %I = %s', t.tbl, t.scope_col, rls_test.scope_literal(t.tbl, 'A')) END);
    END IF;

    -- ---- EX: C (pm_owner) y C2 (owner legacy) fueron miembros de B y los
    -- desactivaron (is_active=false).
    CONTINUE WHEN t.scope_kind = 'user';  -- C no comparte usuario con nadie
    SELECT pk INTO tgt_pk FROM rls_test.seeds WHERE tbl = t.tbl AND org_label = 'B' AND variant = 0;
    tgt_sc := CASE WHEN t.scope_kind = 'self' THEN quote_literal(rls_test.org_id('B')) || '::uuid'
                   ELSE rls_test.scope_literal(t.tbl, 'B') END;
    FOREACH ex IN ARRAY ARRAY['C', 'C2'] LOOP
      -- En org_members el ex-miembro ve legítimamente SU PROPIA fila (inactiva): se excluye.
      PERFORM rls_test.probe('EX', ex, 'B', t.tbl, 'SELECT', 'denied',
        format('SELECT count(*) FROM public.%I WHERE %I = %s%s', t.tbl, t.scope_col, tgt_sc,
               CASE WHEN t.tbl = 'org_members'
                    THEN format(' AND user_id <> %L', (SELECT user_id FROM rls_test.actors WHERE name = ex)) ELSE '' END), 'count');
      PERFORM rls_test.probe('EX', ex, 'B', t.tbl, 'UPDATE', 'denied',
        format('UPDATE public.%I SET %I = %I WHERE %I = %L', t.tbl, ucol, ucol, t.pk_col, tgt_pk), 'dml');
      PERFORM rls_test.probe('EX', ex, 'B', t.tbl, 'DELETE', 'denied',
        format('DELETE FROM public.%I WHERE %I = %L', t.tbl, t.pk_col, tgt_pk), 'dml');
      IF t.scope_kind <> 'self' THEN
        SELECT * INTO b FROM rls_test.build_insert(t.tbl, 'B', 'B', 6);
        PERFORM rls_test.probe_insert('EX', ex, 'B', t.tbl, 'INSERT', 'denied', b.sql);
      END IF;
    END LOOP;
  END LOOP;
END $$;

-- =============================================================================
-- 6 · VIEW · vistas legibles por anon/authenticated
--     Se publica la unidad/edificio de B con una foto pública y otra interna:
--     las vistas públicas DEBEN mostrar lo publicado (control positivo, para que
--     la sonda no pase en vacío) y NO lo no publicado ni lo interno.
-- =============================================================================
DO $$
DECLARE
  v      record;
  a      text;
  b_bld  text := (SELECT pk FROM rls_test.seeds WHERE tbl = 'buildings' AND org_label = 'B' AND variant = 0);
  a_bld  text := (SELECT pk FROM rls_test.seeds WHERE tbl = 'buildings' AND org_label = 'A' AND variant = 0);
  b_unit text := (SELECT pk FROM rls_test.seeds WHERE tbl = 'units' AND org_label = 'B' AND variant = 0);
  a_unit text := (SELECT pk FROM rls_test.seeds WHERE tbl = 'units' AND org_label = 'A' AND variant = 0);
  b_pub  text := (SELECT pk FROM rls_test.seeds WHERE tbl = 'media_assets' AND org_label = 'B' AND variant = 0);
  a_med  text := (SELECT pk FROM rls_test.seeds WHERE tbl = 'media_assets' AND org_label = 'A' AND variant = 0);
  b_priv uuid := gen_random_uuid();
  known  text[] := ARRAY['v_public_buildings', 'v_public_units', 'v_public_unit_media'];
BEGIN
  UPDATE public.buildings SET is_public_listed = true, slug = 'rls-test-b' WHERE id = b_bld::uuid;
  UPDATE public.units SET is_publicly_bookable = true, slug = 'rls-test-b-101' WHERE id = b_unit::uuid;
  UPDATE public.media_assets SET visibility = 'public', kind = 'image', file_url = 'https://example.test/b-public.jpg'
  WHERE id = b_pub::uuid;
  INSERT INTO public.media_assets (id, org_id, unit_id, kind, visibility, file_url)
  VALUES (b_priv, rls_test.org_id('B'), b_unit::uuid, 'image', 'internal', 'https://example.test/b-internal.jpg');
  -- Foto de A marcada pública, pero su unidad/edificio NO están publicados.
  UPDATE public.media_assets SET visibility = 'public', kind = 'image', file_url = 'https://example.test/a.jpg'
  WHERE id = a_med::uuid;

  FOREACH a IN ARRAY ARRAY['A', 'anon'] LOOP
    PERFORM rls_test.probe('VIEW', a, 'B', 'v_public_buildings', 'SHOWS_PUBLISHED', 'allowed',
      format('SELECT count(*) FROM public.v_public_buildings WHERE id = %L', b_bld), 'count');
    PERFORM rls_test.probe('VIEW', a, 'A', 'v_public_buildings', 'HIDES_UNPUBLISHED', 'denied',
      format('SELECT count(*) FROM public.v_public_buildings WHERE id <> %L', b_bld), 'count');
    PERFORM rls_test.probe('VIEW', a, 'B', 'v_public_units', 'SHOWS_PUBLISHED', 'allowed',
      format('SELECT count(*) FROM public.v_public_units WHERE id = %L', b_unit), 'count');
    PERFORM rls_test.probe('VIEW', a, 'A', 'v_public_units', 'HIDES_UNPUBLISHED', 'denied',
      format('SELECT count(*) FROM public.v_public_units WHERE id <> %L', b_unit), 'count');
    PERFORM rls_test.probe('VIEW', a, 'B', 'v_public_unit_media', 'SHOWS_PUBLIC_MEDIA', 'allowed',
      format('SELECT count(*) FROM public.v_public_unit_media WHERE id = %L', b_pub), 'count');
    PERFORM rls_test.probe('VIEW', a, 'B', 'v_public_unit_media', 'HIDES_INTERNAL_MEDIA', 'denied',
      format('SELECT count(*) FROM public.v_public_unit_media WHERE id = %L', b_priv), 'count');
    PERFORM rls_test.probe('VIEW', a, 'A', 'v_public_unit_media', 'HIDES_UNPUBLISHED_UNIT_MEDIA', 'denied',
      format('SELECT count(*) FROM public.v_public_unit_media WHERE id <> %L', b_pub), 'count');
  END LOOP;

  -- Resto de vistas legibles: si tienen org_id, solo lo propio; si no, deben
  -- agregarse a la lista de arriba con su propio control (FAIL hasta entonces).
  FOR v IN
    SELECT c.relname,
           (SELECT attname FROM pg_attribute WHERE attrelid = c.oid AND attname IN ('org_id', 'organization_id') LIMIT 1) AS org_col
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('v', 'm')
      AND (has_any_column_privilege('anon', c.oid, 'SELECT') OR has_any_column_privilege('authenticated', c.oid, 'SELECT'))
      AND c.relname <> ALL (known)
    ORDER BY 1
  LOOP
    IF EXISTS (SELECT 1 FROM (VALUES ('anon'), ('authenticated')) r(rolname)
               WHERE has_any_column_privilege(r.rolname, format('public.%I', v.relname)::regclass, 'SELECT')
                 AND NOT has_table_privilege(r.rolname, format('public.%I', v.relname)::regclass, 'SELECT')) THEN
      PERFORM rls_test.record('VIEW', 'catalog', NULL, NULL, v.relname, 'NEEDS_EXPLICIT_PROBE', 'ok', 'fail',
        'vista con SELECT solo por columna: agrega sondas con la proyección concedida en run.sql §6');
      CONTINUE;
    END IF;
    IF v.org_col IS NULL THEN
      PERFORM rls_test.record('VIEW', 'catalog', NULL, NULL, v.relname, 'NEEDS_EXPLICIT_PROBE', 'ok', 'fail',
        'vista legible sin org_id: agrega sus controles positivos/negativos en run.sql §6');
      CONTINUE;
    END IF;
    FOREACH a IN ARRAY ARRAY['A', 'anon'] LOOP
      PERFORM rls_test.probe('VIEW', a, 'B', v.relname, 'SELECT_OTHER', 'denied',
        CASE WHEN a <> 'anon'
             THEN format('SELECT count(*) FROM public.%I WHERE %I IS DISTINCT FROM %L', v.relname, v.org_col, rls_test.org_id('A'))
             ELSE format('SELECT count(*) FROM public.%I', v.relname) END, 'count');
    END LOOP;
  END LOOP;
END $$;
