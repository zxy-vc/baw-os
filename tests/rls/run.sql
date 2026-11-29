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
  FOREACH a IN ARRAY ARRAY['A', 'B', 'A2', 'B2', 'C'] LOOP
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
    -- RPC expuesta por PostgREST: ¿A puede averiguar las orgs de B con su uid?
    PERFORM rls_test.probe('CORE', d.att, d.tgt, 'rpc:user_org_ids', 'CALL_WITH_OTHER_UID', 'denied',
      format('SELECT count(*) FROM public.user_org_ids(%L::uuid)', rls_test.org_user(d.tgt)), 'count');
  END LOOP;
  PERFORM rls_test.probe('CORE', 'anon', NULL, 'organizations', 'SELECT (anon)', 'denied',
    'SELECT count(*) FROM public.organizations', 'count');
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
           string_agg(DISTINCT g.grantee || ':' || g.privilege_type, ',') AS grants
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN information_schema.role_table_grants g ON g.table_schema = 'public' AND g.table_name = c.relname
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND g.grantee IN ('anon', 'authenticated')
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

  -- G4 · vistas legibles por anon/authenticated sin security_invoker corren
  --      como su dueño (ignoran RLS): solo se permiten las públicas del sitio.
  FOR t IN
    SELECT c.relname,
           coalesce(c.reloptions::text[] && ARRAY['security_invoker=true', 'security_invoker=on'], false) AS invoker
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('v', 'm')
      AND (has_table_privilege('anon', c.oid, 'SELECT') OR has_table_privilege('authenticated', c.oid, 'SELECT'))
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
BEGIN
  FOR t IN SELECT * FROM rls_test.tables WHERE scope_kind IN ('org', 'user', 'self') ORDER BY tbl LOOP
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
        PERFORM rls_test.probe_insert('CROSS', d.att, d.tgt, t.tbl, 'INSERT_OTHER_SCOPE_OWN_PARENTS', 'denied', b.sql, pre);
      END IF;

      -- Mover una fila propia a la otra org.
      PERFORM rls_test.probe('CROSS', d.att, d.tgt, t.tbl, 'UPDATE_MOVE_TO_OTHER', 'denied',
        format('UPDATE public.%I SET %I = %s WHERE %I = %L', t.tbl, t.scope_col, tgt_sc, t.pk_col, own_pk), 'dml', pre);

      -- REF · fila propia que apunta a padres de la otra org (FK no pasa por RLS).
      IF n_par > 0 THEN
        SELECT * INTO b FROM rls_test.build_insert(t.tbl, d.own, d.tgt, 4);
        PERFORM rls_test.probe_insert('REF', d.att, d.tgt, t.tbl, 'INSERT_OWN_SCOPE_OTHER_PARENTS', 'denied', b.sql);
      END IF;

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

    -- ---- EX: C fue miembro de B y lo desactivaron (is_active=false)
    CONTINUE WHEN t.scope_kind = 'user';  -- C no comparte usuario con nadie
    SELECT pk INTO tgt_pk FROM rls_test.seeds WHERE tbl = t.tbl AND org_label = 'B' AND variant = 0;
    tgt_sc := CASE WHEN t.scope_kind = 'self' THEN quote_literal(rls_test.org_id('B')) || '::uuid'
                   ELSE rls_test.scope_literal(t.tbl, 'B') END;
    -- En org_members C ve legítimamente SU PROPIA fila (inactiva): se excluye.
    PERFORM rls_test.probe('EX', 'C', 'B', t.tbl, 'SELECT', 'denied',
      format('SELECT count(*) FROM public.%I WHERE %I = %s%s', t.tbl, t.scope_col, tgt_sc,
             CASE WHEN t.tbl = 'org_members'
                  THEN format(' AND user_id <> %L', (SELECT user_id FROM rls_test.actors WHERE name = 'C')) ELSE '' END), 'count');
    PERFORM rls_test.probe('EX', 'C', 'B', t.tbl, 'UPDATE', 'denied',
      format('UPDATE public.%I SET %I = %I WHERE %I = %L', t.tbl, ucol, ucol, t.pk_col, tgt_pk), 'dml');
    PERFORM rls_test.probe('EX', 'C', 'B', t.tbl, 'DELETE', 'denied',
      format('DELETE FROM public.%I WHERE %I = %L', t.tbl, t.pk_col, tgt_pk), 'dml');
    IF t.scope_kind <> 'self' THEN
      SELECT * INTO b FROM rls_test.build_insert(t.tbl, 'B', 'B', 6);
      PERFORM rls_test.probe_insert('EX', 'C', 'B', t.tbl, 'INSERT', 'denied', b.sql);
    END IF;
  END LOOP;
END $$;

-- =============================================================================
-- 6 · VIEW · vistas legibles por anon/authenticated
-- =============================================================================
DO $$
DECLARE
  v record;
  a text;
BEGIN
  FOR v IN
    SELECT c.relname,
           (SELECT attname FROM pg_attribute WHERE attrelid = c.oid AND attname IN ('org_id', 'organization_id') LIMIT 1) AS org_col
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('v', 'm')
      AND (has_table_privilege('anon', c.oid, 'SELECT') OR has_table_privilege('authenticated', c.oid, 'SELECT'))
    ORDER BY 1
  LOOP
    FOREACH a IN ARRAY ARRAY['A', 'anon'] LOOP
      -- Ninguna fila de la fixture está publicada (is_public_listed/is_publicly_bookable
      -- = false), así que una vista pública debe devolver 0; una con org_id, solo lo propio.
      PERFORM rls_test.probe('VIEW', a, 'B', v.relname, 'SELECT_OTHER', 'denied',
        CASE WHEN v.org_col IS NOT NULL AND a <> 'anon'
             THEN format('SELECT count(*) FROM public.%I WHERE %I IS DISTINCT FROM %L', v.relname, v.org_col, rls_test.org_id('A'))
             ELSE format('SELECT count(*) FROM public.%I', v.relname) END, 'count');
    END LOOP;
  END LOOP;
END $$;


