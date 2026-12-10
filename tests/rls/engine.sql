-- =============================================================================
-- BAW-1 · Prueba de aislamiento RLS con dos orgs sintéticas — MOTOR
-- =============================================================================
-- SOLO para la base efímera del job `db-reset` (.github/workflows/migrations.yml)
-- o una base local reconstruida desde supabase/migrations/. NUNCA contra prod.
--
-- Qué hace:
--   * Crea el esquema `rls_test` (fixture + resultados). anon/authenticated no
--     tienen USAGE sobre él.
--   * Genera la lista de tablas DESDE EL CATÁLOGO (pg_class/pg_attribute), no a
--     mano: toda tabla de `public` con columna org_id / organization_id (o la
--     propia `organizations`, o con FK a auth.users si no tiene org).
--   * Siembra filas inventadas para dos orgs (A y B) con un generador genérico
--     (tipos, enums, CHECK con literales, FKs reales y "suaves").
--   * Ejecuta cada sonda con el rol real de PostgREST: `SET LOCAL ROLE
--     authenticated|anon` + `request.jwt.claims` (sub/role/email). Nunca
--     service_role: postgres solo siembra y corre los "controles".
--   * Cada sonda corre en una subtransacción que SIEMPRE se revierte, así que
--     una escritura que se cuela no contamina las siguientes.
--
-- Clasificación (conservadora, para evitar falsos verdes):
--   denied  = SQLSTATE 42501 (RLS o privilegio) o 0 filas afectadas/visibles
--   allowed = ≥1 fila afectada/visible
--   error   = cualquier otro error → cuenta como FALLO (nunca como "denegado")
-- Además, cada INSERT negativo tiene un CONTROL: la misma sentencia corrida como
-- postgres (que ignora RLS) debe tener éxito; si no, la fixture está rota y el
-- caso falla con status ERROR en vez de pasar en falso.
-- =============================================================================

\set ON_ERROR_STOP on
SET client_min_messages = warning;

-- Re-corridas (local y el paso --with-proposal de CI): borra la fixture anterior
-- con el MISMO alcance que el descubrimiento. En una base nueva no encuentra nada.
--   1. semillas registradas de la corrida anterior (incluye hijos con alcance
--      heredado, cuyo id no lleva el prefijo), con reintentos por orden de FKs;
--   2. filas con prefijo 0000b1a1-… en columnas org_id/organization_id, en
--      cualquier columna con FK a organizations o a auth.users;
--   3. orgs y usuarios de la fixture.
-- Si aun así quedan orgs de la fixture, aborta con un mensaje claro.
DO $$
DECLARE
  t      record;
  v_left int;
  v_try  int := 0;
BEGIN
  LOOP
    v_left := 0;
    IF to_regclass('rls_test.seeds') IS NOT NULL AND to_regclass('rls_test.tables') IS NOT NULL THEN
      FOR t IN
        SELECT s.tbl, tt.pk_col, s.pk FROM rls_test.seeds s JOIN rls_test.tables tt ON tt.tbl = s.tbl
        WHERE tt.pk_col IS NOT NULL AND s.tbl NOT IN ('organizations', 'org_members')
          AND to_regclass(format('public.%I', s.tbl)) IS NOT NULL
      LOOP
        BEGIN
          EXECUTE format('DELETE FROM public.%I WHERE %I::text = %L', t.tbl, t.pk_col, t.pk);
        EXCEPTION WHEN OTHERS THEN
          v_left := v_left + 1;
        END;
      END LOOP;
    END IF;
    FOR t IN
      SELECT DISTINCT c.relname, a.attname, c.relname = 'organizations' AS is_org
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
      WHERE n.nspname = 'public' AND c.relkind = 'r'
        AND (a.attname IN ('org_id', 'organization_id')
             OR (c.relname = 'organizations' AND a.attname = 'id')
             OR EXISTS (SELECT 1 FROM pg_constraint k
                        WHERE k.conrelid = c.oid AND k.contype = 'f' AND k.conkey = ARRAY[a.attnum]
                          AND k.confrelid IN ('public.organizations'::regclass, 'auth.users'::regclass)))
      ORDER BY is_org
    LOOP
      BEGIN
        EXECUTE format($q$DELETE FROM public.%I WHERE %I::text LIKE '0000b1a1-%%'$q$, t.relname, t.attname);
      EXCEPTION WHEN OTHERS THEN
        v_left := v_left + 1;
      END;
    END LOOP;
    v_try := v_try + 1;
    EXIT WHEN v_left = 0 OR v_try > 15;
  END LOOP;
  DELETE FROM auth.users WHERE id::text LIKE '0000b1a1-%';
  IF EXISTS (SELECT 1 FROM public.organizations WHERE id::text LIKE '0000b1a1-%') THEN
    RAISE EXCEPTION 'rls_test: no se pudo limpiar la fixture anterior (alguna FK impide borrar las orgs sintéticas). Reconstruye la base (supabase db reset --local) o amplía esta limpieza.';
  END IF;
END $$;

DROP SCHEMA IF EXISTS rls_test CASCADE;
CREATE SCHEMA rls_test;
REVOKE ALL ON SCHEMA rls_test FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- Tablas de la fixture
-- ---------------------------------------------------------------------------
CREATE TABLE rls_test.orgs (
  label text PRIMARY KEY,            -- 'A' | 'B'
  id    uuid NOT NULL UNIQUE
);

CREATE TABLE rls_test.actors (
  name        text PRIMARY KEY,      -- 'A' | 'B' | 'C' (ex-miembro de B) | 'anon'
  db_role     text NOT NULL,         -- authenticated | anon
  user_id     uuid,
  email       text,
  org_label   text,
  member_role text,
  active      boolean
);

CREATE TABLE rls_test.spare_users (n int PRIMARY KEY, user_id uuid NOT NULL);

CREATE TABLE rls_test.tables (
  tbl          text PRIMARY KEY,
  scope_kind   text NOT NULL,        -- org | self | user | global
  scope_col    text,
  scope_type   text,
  pk_col       text,
  pk_type      text,
  rls_enabled  boolean NOT NULL,
  scope_unique boolean NOT NULL DEFAULT false,
  scope_parent text                  -- scope_kind='parent': tabla tenant de la que hereda la org
);

CREATE TABLE rls_test.seeds (
  tbl       text,
  org_label text,
  variant   int,
  pk        text NOT NULL,
  PRIMARY KEY (tbl, org_label, variant)
);

-- Fallos esperados DOCUMENTADOS (docs/audits/BAW-1-aislamiento-rls.md). Un caso
-- listado que falla queda XFAIL (no rompe CI); uno listado que ya PASA queda
-- XPASS y SÍ rompe CI, para que la lista no envejezca en silencio.
CREATE TABLE rls_test.expected_failures (
  section   text NOT NULL,
  tbl       text NOT NULL,
  operation text NOT NULL,
  actor     text NOT NULL,            -- exacto: cada exención es por actor (sin comodines)
  gap_id    text NOT NULL,           -- p.ej. H1 → ancla en el doc
  reason    text NOT NULL,
  PRIMARY KEY (section, tbl, operation, actor)
);

CREATE TABLE rls_test.results (
  id         bigserial PRIMARY KEY,
  section    text NOT NULL,          -- CORE | GLOBAL | CROSS | REF | ANON | EX | VIEW
  actor      text NOT NULL,
  actor_org  text,
  target_org text,
  tbl        text NOT NULL,
  operation  text NOT NULL,
  expected   text NOT NULL,          -- denied | allowed | info | ok
  outcome    text NOT NULL,          -- denied | allowed | error | ok | fail
  status     text,                   -- PASS | FAIL | XFAIL | XPASS | ERROR | INFO
  gap_id     text,
  detail     text
);

-- ---------------------------------------------------------------------------
-- Helpers de identidad
-- ---------------------------------------------------------------------------
CREATE FUNCTION rls_test.org_id(p_label text) RETURNS uuid
LANGUAGE sql STABLE AS $$ SELECT id FROM rls_test.orgs WHERE label = p_label $$;

CREATE FUNCTION rls_test.org_user(p_label text) RETURNS uuid
LANGUAGE sql STABLE AS $$
  SELECT user_id FROM rls_test.actors WHERE name = p_label
$$;

-- Simula la petición de PostgREST: rol de base + claims del JWT. Siempre LOCAL.
CREATE FUNCTION rls_test.become(p_actor text) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  a rls_test.actors;
BEGIN
  IF p_actor = 'postgres' THEN
    RETURN;
  END IF;
  SELECT * INTO STRICT a FROM rls_test.actors WHERE name = p_actor;
  -- Los GUC "legacy" (request.jwt.claim.*) tienen prioridad en auth.uid()/role();
  -- se vacían para que solo cuente request.jwt.claims.
  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claim.role', '', true);
  PERFORM set_config('request.jwt.claim', '', true);
  IF a.db_role IN ('anon', 'service_role') THEN
    PERFORM set_config('request.jwt.claims', json_build_object('role', a.db_role)::text, true);
  ELSE
    PERFORM set_config('request.jwt.claims', json_build_object(
      'sub', a.user_id, 'role', 'authenticated', 'aud', 'authenticated', 'email', a.email
    )::text, true);
  END IF;
  EXECUTE format('SET LOCAL ROLE %I', a.db_role);
END $$;

-- Corre p_sql como p_actor dentro de una subtransacción que SIEMPRE se revierte.
-- p_mode: 'count' (p_sql devuelve un número) | 'dml' (filas afectadas).
-- p_prelude: SQL opcional que corre como postgres antes, dentro de la misma
-- subtransacción (p.ej. liberar una UNIQUE para que la sonda sea concluyente).
CREATE FUNCTION rls_test.run_as(p_actor text, p_sql text, p_mode text, p_prelude text DEFAULT NULL, p_check text DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
  v_n     bigint;
  v_out   jsonb;
  v_state text;
  v_msg   text;
  v_uid   text;
BEGIN
  BEGIN
    IF p_prelude IS NOT NULL THEN
      EXECUTE p_prelude;
    END IF;
    PERFORM rls_test.become(p_actor);
    v_uid := coalesce(auth.uid()::text, '-');
    IF p_mode = 'count' THEN
      EXECUTE p_sql INTO v_n;
    ELSE
      EXECUTE p_sql;
      GET DIAGNOSTICS v_n = ROW_COUNT;
    END IF;
    IF p_check IS NOT NULL THEN
      EXECUTE p_check INTO v_n;   -- verificación posterior, mismo actor y misma subtransacción
    END IF;
    v_out := jsonb_build_object('ok', true, 'n', v_n, 'role', current_user, 'uid', v_uid);
    RAISE EXCEPTION USING ERRCODE = 'RT001', MESSAGE = 'rls_test rollback';
  EXCEPTION
    WHEN SQLSTATE 'RT001' THEN
      NULL;
    WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT;
      v_out := jsonb_build_object('ok', false, 'sqlstate', v_state, 'msg', v_msg, 'uid', coalesce(v_uid, '-'));
  END;
  RETURN v_out;
END $$;

-- En DML, un error de integridad (clase 23: FK, UNIQUE, CHECK, EXCLUDE) solo
-- puede ocurrir DESPUÉS de que la fila pasó RLS (USING filtra antes; el WITH
-- CHECK de RLS se evalúa antes que las constraints), así que cuenta como
-- 'allowed': la escritura cruzó la barrera de tenant y solo la frenó otra regla.
CREATE FUNCTION rls_test.classify(p jsonb, p_mode text DEFAULT 'count') RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN (p->>'ok')::boolean AND (p->>'n')::bigint = 0 THEN 'denied'
    WHEN (p->>'ok')::boolean THEN 'allowed'
    WHEN p->>'sqlstate' = '42501' THEN 'denied'
    WHEN p_mode = 'dml' AND left(p->>'sqlstate', 2) = '23' THEN 'allowed'
    ELSE 'error'
  END
$$;

CREATE FUNCTION rls_test.describe(p jsonb) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN (p->>'ok')::boolean THEN format('filas=%s uid=%s', p->>'n', p->>'uid')
    ELSE format('%s: %s', p->>'sqlstate', left(p->>'msg', 160))
  END
$$;

CREATE FUNCTION rls_test.record(
  p_section text, p_actor text, p_actor_org text, p_target_org text,
  p_tbl text, p_op text, p_expected text, p_outcome text, p_detail text
) RETURNS void
LANGUAGE sql AS $$
  INSERT INTO rls_test.results (section, actor, actor_org, target_org, tbl, operation, expected, outcome, detail)
  VALUES (p_section, p_actor, p_actor_org, p_target_org, p_tbl, p_op, p_expected, p_outcome, p_detail)
$$;

-- ¿El rol del actor tiene algún privilegio de columna sin tener el de tabla?
CREATE FUNCTION rls_test.partial_column_privs(p_actor text, p_tbl text) RETURNS boolean
LANGUAGE plpgsql STABLE AS $$
DECLARE
  v_role text;
  v_rel  regclass := to_regclass(format('public.%I', p_tbl));
  v_priv text;
BEGIN
  IF v_rel IS NULL THEN RETURN false; END IF;
  SELECT db_role INTO v_role FROM rls_test.actors WHERE name = p_actor;
  IF v_role IS NULL THEN RETURN false; END IF;
  FOREACH v_priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE'] LOOP
    IF NOT has_table_privilege(v_role, v_rel, v_priv) AND has_any_column_privilege(v_role, v_rel, v_priv) THEN
      RETURN true;
    END IF;
  END LOOP;
  RETURN false;
END $$;

-- Corre una sonda y la registra.
CREATE FUNCTION rls_test.probe(
  p_section text, p_actor text, p_target_org text, p_tbl text, p_op text,
  p_expected text, p_sql text, p_mode text, p_prelude text DEFAULT NULL, p_check text DEFAULT NULL
) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
  r jsonb;
  v_outcome text;
BEGIN
  r := rls_test.run_as(p_actor, p_sql, p_mode, p_prelude, p_check);
  v_outcome := rls_test.classify(r, p_mode);
  -- Un "permission denied" con privilegios PARCIALES de columna no prueba nada:
  -- el rol podría leer/escribir otras columnas de las filas ajenas (la sonda
  -- solo tocó una sin permiso). Se marca no concluyente → ERROR.
  IF r->>'sqlstate' = '42501' AND coalesce(r->>'msg', '') NOT LIKE '%row-level security%'
     AND rls_test.partial_column_privs(p_actor, p_tbl) THEN
    v_outcome := 'error';
    r := jsonb_set(r, '{msg}', to_jsonb('privilegios parciales de columna: sonda no concluyente · ' || coalesce(r->>'msg', '')));
  END IF;
  PERFORM rls_test.record(
    p_section, p_actor, (SELECT org_label FROM rls_test.actors WHERE name = p_actor),
    p_target_org, p_tbl, p_op, p_expected, v_outcome, rls_test.describe(r)
  );
  RETURN v_outcome;
END $$;

-- INSERT negativo con control: la sentencia debe ser válida como postgres.
CREATE FUNCTION rls_test.probe_insert(
  p_section text, p_actor text, p_target_org text, p_tbl text, p_op text,
  p_expected text, p_sql text, p_prelude text DEFAULT NULL, p_sql_shape text DEFAULT NULL
) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  c jsonb;
  s jsonb;
BEGIN
  IF p_sql IS NULL THEN
    PERFORM rls_test.record(p_section, p_actor, NULL, p_target_org, p_tbl, p_op, p_expected, 'error',
      'el generador no pudo construir la fila (falta padre sembrado)');
    RETURN;
  END IF;
  c := rls_test.run_as('postgres', p_sql, 'dml', p_prelude);
  -- UNIQUE sobre combinaciones de padres (p.ej. agent_policies(org_id, agent_id)):
  -- se libera quitando, dentro de la misma subtransacción revertida, las
  -- semillas de esa tabla.
  IF c->>'sqlstate' = '23505' AND p_prelude IS NULL
     AND EXISTS (SELECT 1 FROM rls_test.tables WHERE tbl = p_tbl AND pk_col IS NOT NULL) THEN
    SELECT format('DELETE FROM public.%I WHERE %I::text IN (%s)', t.tbl, t.pk_col,
                  (SELECT string_agg(quote_literal(s.pk), ', ') FROM rls_test.seeds s WHERE s.tbl = t.tbl))
    INTO p_prelude FROM rls_test.tables t WHERE t.tbl = p_tbl;
    c := rls_test.run_as('postgres', p_sql, 'dml', p_prelude);
  END IF;
  -- Fila mixta (alcance de una org, padres de otra) que una constraint/trigger de
  -- tenant rechaza incluso a postgres (p.ej. FK compuesta (unit_id, org_id)),
  -- mientras la misma forma con padres coherentes sí entra: el cruce está
  -- cerrado por constraint → denied. 23505 no cuenta (UNIQUE no es de tenant).
  IF p_sql_shape IS NOT NULL AND NOT (c->>'ok')::boolean
     AND (left(c->>'sqlstate', 2) = '23' AND c->>'sqlstate' <> '23505' OR c->>'sqlstate' = 'P0001') THEN
    s := rls_test.run_as('postgres', p_sql_shape, 'dml', p_prelude);
    IF (s->>'ok')::boolean AND (s->>'n')::bigint = 1 THEN
      PERFORM rls_test.record(p_section, p_actor, (SELECT org_label FROM rls_test.actors WHERE name = p_actor),
        p_target_org, p_tbl, p_op, p_expected, 'denied',
        'cruce rechazado por constraint/trigger incluso para postgres (la forma coherente sí entra): ' || rls_test.describe(c));
      RETURN;
    END IF;
  END IF;
  IF NOT (c->>'ok')::boolean OR (c->>'n')::bigint <> 1 THEN
    PERFORM rls_test.record(p_section, p_actor, (SELECT org_label FROM rls_test.actors WHERE name = p_actor),
      p_target_org, p_tbl, p_op, p_expected, 'error',
      'CONTROL como postgres falló (fixture rota): ' || rls_test.describe(c) || ' · sql=' || left(p_sql, 300));
    RETURN;
  END IF;
  PERFORM rls_test.probe(p_section, p_actor, p_target_org, p_tbl, p_op, p_expected, p_sql, 'dml', p_prelude);
END $$;

-- ---------------------------------------------------------------------------
-- Catálogo → lista de tablas
-- ---------------------------------------------------------------------------
CREATE FUNCTION rls_test.discover() RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM rls_test.tables;
  INSERT INTO rls_test.tables (tbl, scope_kind, scope_col, scope_type, pk_col, pk_type, rls_enabled)
  SELECT c.relname,
         CASE
           WHEN c.relname = 'organizations' THEN 'self'
           -- platform_admins confiere L0 (todas las policies tienen "OR platform_admins"):
           -- sembrarla para A/B invalidaría la prueba. Se cubre en CORE (INSERT_SELF / UPDATE_CLAIM).
           WHEN c.relname = 'platform_admins' THEN 'global'
           WHEN orgc.attname IS NOT NULL THEN 'org'
           WHEN usrc.attname IS NOT NULL THEN 'user'
           ELSE 'global'
         END,
         CASE
           WHEN c.relname = 'organizations' THEN 'id'
           WHEN c.relname = 'platform_admins' THEN NULL
           ELSE coalesce(orgc.attname, usrc.attname)
         END,
         CASE
           WHEN c.relname = 'organizations' THEN 'uuid'
           WHEN c.relname = 'platform_admins' THEN NULL
           ELSE coalesce(orgc.ftype, usrc.ftype)
         END,
         pk.attname, pk.ftype,
         c.relrowsecurity
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  LEFT JOIN LATERAL (
    -- Alcance por org: columna org_id/organization_id, o CUALQUIER columna con FK
    -- a organizations(id) (p.ej. workspace_id), obligatoria u opcional.
    SELECT a.attname, format_type(a.atttypid, a.atttypmod) AS ftype
    FROM pg_attribute a
    WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped AND c.relname <> 'organizations'
      AND (a.attname IN ('org_id', 'organization_id')
           OR EXISTS (SELECT 1 FROM pg_constraint k
                      WHERE k.conrelid = c.oid AND k.contype = 'f' AND k.conkey = ARRAY[a.attnum]
                        AND k.confrelid = 'public.organizations'::regclass))
    ORDER BY a.attname IN ('org_id', 'organization_id') DESC, a.attname = 'org_id' DESC, a.attnotnull DESC, a.attname
    LIMIT 1
  ) orgc ON true
  LEFT JOIN LATERAL (
    SELECT a.attname, format_type(a.atttypid, a.atttypmod) AS ftype
    FROM pg_constraint k
    JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = k.conkey[1]
    WHERE k.conrelid = c.oid AND k.contype = 'f' AND k.confrelid = 'auth.users'::regclass
      AND array_length(k.conkey, 1) = 1
    ORDER BY a.attname = 'user_id' DESC, a.attname = 'id' DESC
    LIMIT 1
  ) usrc ON true
  LEFT JOIN LATERAL (
    SELECT a.attname, format_type(a.atttypid, a.atttypmod) AS ftype
    FROM pg_index i
    JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0]
    WHERE i.indrelid = c.oid AND i.indisprimary AND i.indnatts = 1
  ) pk ON true
  WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p');

  -- La PK de discord_approvers es compuesta. Cada ID de Discord sintético
  -- identifica una sola fila de la fixture, incluso entre organizaciones.
  UPDATE rls_test.tables SET pk_col = 'discord_user_id', pk_type = 'text'
  WHERE tbl = 'discord_approvers' AND pk_col IS NULL;

  -- Alcance HEREDADO: tablas sin org ni FK a auth.users pero con una FK
  -- (obligatoria u opcional) a una tabla tenant (p.ej. solo unit_id → units).
  -- Exenciones explícitas: ninguna hoy (agrégalas aquí con su razón). Se repite
  -- hasta estabilizar para cubrir cadenas (hijo de hijo).
  LOOP
    UPDATE rls_test.tables t SET scope_kind = 'parent', scope_col = x.attname, scope_type = x.ftype, scope_parent = x.parent
    FROM (
      SELECT DISTINCT ON (c.relname) c.relname, a.attname, format_type(a.atttypid, a.atttypmod) AS ftype, cf.relname AS parent
      FROM pg_constraint k
      JOIN pg_class c ON c.oid = k.conrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
      JOIN pg_class cf ON cf.oid = k.confrelid
      JOIN pg_namespace nf ON nf.oid = cf.relnamespace AND nf.nspname = 'public'
      JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = k.conkey[1]
      JOIN rls_test.tables pt ON pt.tbl = cf.relname AND pt.scope_kind IN ('org', 'parent') AND pt.tbl <> c.relname
      WHERE k.contype = 'f' AND array_length(k.conkey, 1) = 1
      ORDER BY c.relname, a.attnotnull DESC, a.attname
    ) x
    WHERE t.tbl = x.relname AND t.scope_kind = 'global' AND t.tbl <> 'platform_admins';
    EXIT WHEN NOT FOUND;
  END LOOP;

  -- ¿La columna de alcance sola es UNIQUE? (user_profiles.id, user_preferences.user_id)
  UPDATE rls_test.tables t SET scope_unique = true
  WHERE t.scope_kind = 'user' AND EXISTS (
    SELECT 1 FROM pg_index i
    JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0]
    WHERE i.indrelid = format('public.%I', t.tbl)::regclass
      AND i.indisunique AND i.indnatts = 1 AND a.attname = t.scope_col
  );
END $$;

CREATE FUNCTION rls_test.scope_literal(p_tbl text, p_org text) RETURNS text
LANGUAGE plpgsql STABLE AS $$
DECLARE
  t rls_test.tables;
  v text;
BEGIN
  SELECT * INTO STRICT t FROM rls_test.tables WHERE tbl = p_tbl;
  IF t.scope_kind = 'user' THEN
    v := rls_test.org_user(p_org)::text;
  ELSIF t.scope_kind = 'parent' THEN
    SELECT s.pk INTO v FROM rls_test.seeds s WHERE s.tbl = t.scope_parent AND s.org_label = p_org AND s.variant = 0;
    IF v IS NULL THEN RETURN NULL; END IF;
  ELSE
    v := rls_test.org_id(p_org)::text;
  END IF;
  RETURN quote_literal(v) || '::' || t.scope_type;
END $$;

-- ---------------------------------------------------------------------------
-- Generador genérico de filas
-- ---------------------------------------------------------------------------
-- Columnas uuid sin FK declarada que en la práctica apuntan a otra tabla.
CREATE FUNCTION rls_test.soft_fk(p_col text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE p_col
    WHEN 'contract_id'    THEN 'contracts'
    WHEN 'unit_id'        THEN 'units'
    WHEN 'building_id'    THEN 'buildings'
    WHEN 'occupant_id'    THEN 'occupants'
    WHEN 'reservation_id' THEN 'reservations'
    WHEN 'payment_id'     THEN 'payments'
  END
$$;

-- Valores que el generador no puede deducir del catálogo. Devuelve una
-- expresión SQL, 'NULL', o NULL (= sin override).
CREATE FUNCTION rls_test.override(p_tbl text, p_col text, p_org text, p_porg text, p_variant int)
RETURNS text
LANGUAGE plpgsql STABLE AS $$
DECLARE
  v_period text := quote_literal(format('20%s-%s', 31 + p_variant, CASE p_org WHEN 'A' THEN '01' ELSE '02' END));
BEGIN
  RETURN CASE p_tbl || '.' || p_col
    WHEN 'connector_keys.datasets'          THEN $q$ARRAY['units']::text[]$q$
    WHEN 'connector_access_log.http_status' THEN '200'
    WHEN 'org_usage_snapshots.period'       THEN v_period
    WHEN 'owner_statements.period'          THEN v_period
    WHEN 'owner_invites.email'              THEN quote_literal(format('rls-invite-%s%s@example.test', lower(p_org), p_variant))
    WHEN 'platform_admins.email'            THEN quote_literal(format('rls-pa-%s%s@example.test', lower(p_org), p_variant))
    WHEN 'stay_occupants.reservation_id'    THEN 'NULL'   -- CHECK one_parent: se usa contract_id
    WHEN 'crm_contacts.occupant_id'         THEN 'NULL'   -- el trigger de occupants ya crea su contacto (UNIQUE)
    WHEN 'org_members.user_id'              THEN quote_literal((SELECT user_id FROM rls_test.spare_users
                                                   WHERE n = p_variant + CASE p_org WHEN 'A' THEN 0 ELSE 10 END)) || '::uuid'
    ELSE NULL
  END;
END $$;

CREATE FUNCTION rls_test.default_literal(
  p_tbl text, p_col text, p_attnum int2, p_typid oid, p_ftype text, p_org text, p_variant int
) RETURNS text
LANGUAGE plpgsql STABLE AS $$
DECLARE
  ty     pg_type;
  v_lit  text;
  v_def  text;
  v_base date := date '2031-01-01' + (p_variant * 15 + CASE p_org WHEN 'A' THEN 0 ELSE 300 END);
  v_end  boolean := p_col IN ('end_date', 'to_date', 'check_out', 'effective_to', 'period_end', 'ends_at');
BEGIN
  SELECT * INTO ty FROM pg_type WHERE oid = p_typid;

  IF ty.typtype = 'e' THEN
    SELECT quote_literal(enumlabel) INTO v_lit FROM pg_enum WHERE enumtypid = p_typid ORDER BY enumsortorder LIMIT 1;
    RETURN v_lit || '::' || p_ftype;
  END IF;

  -- CHECK de la columna con lista de literales → el primero.
  FOR v_def IN
    SELECT pg_get_constraintdef(k.oid) FROM pg_constraint k
    WHERE k.conrelid = format('public.%I', p_tbl)::regclass AND k.contype = 'c' AND k.conkey = ARRAY[p_attnum]
  LOOP
    v_lit := coalesce((regexp_match(v_def, $r$ARRAY\['([^']*)'$r$))[1], (regexp_match(v_def, $r$= '([^']*)'::$r$))[1]);
    IF v_lit IS NOT NULL THEN
      RETURN quote_literal(v_lit) || '::' || p_ftype;
    END IF;
  END LOOP;

  IF ty.typcategory = 'A' THEN RETURN quote_literal('{}') || '::' || p_ftype; END IF;

  RETURN CASE
    WHEN ty.typname IN ('text', 'varchar', 'bpchar', 'citext') THEN
      quote_literal(format('rls %s %s %s%s', left(p_tbl, 14), p_col, p_org, p_variant))
    WHEN ty.typname = 'uuid' THEN quote_literal(gen_random_uuid()::text) || '::uuid'
    WHEN ty.typname IN ('int2', 'int4', 'int8', 'numeric', 'float4', 'float8') THEN '1'
    WHEN ty.typname = 'date' THEN quote_literal((v_base + CASE WHEN v_end THEN 3 ELSE 0 END)::text) || '::date'
    WHEN ty.typname IN ('timestamptz', 'timestamp') THEN
      quote_literal(((v_base + CASE WHEN v_end THEN 3 ELSE 0 END)::timestamp)::text) || '::' || p_ftype
    WHEN ty.typname = 'bool' THEN 'false'
    WHEN ty.typname IN ('json', 'jsonb') THEN quote_literal('{}') || '::' || p_ftype
    WHEN ty.typname = 'time' THEN quote_literal('12:00') || '::time'
    ELSE NULL   -- tipo desconocido → la siembra falla con mensaje explícito
  END;
END $$;

-- Construye `INSERT INTO public.<tbl> (...) VALUES (...)` para una fila de la
-- org p_org cuyos padres (FKs a otras tablas tenant) son de p_porg.
-- Devuelve (sql, pk). sql NULL = falta un padre obligatorio o un tipo.
CREATE FUNCTION rls_test.build_insert(p_tbl text, p_org text, p_porg text, p_variant int, p_only_col text DEFAULT NULL,
                                      OUT sql text, OUT pk text, OUT parent_cols int, OUT missing_opt int)
LANGUAGE plpgsql AS $$
DECLARE
  t        rls_test.tables;
  col      record;
  v_cols   text[] := '{}';
  v_vals   text[] := '{}';
  v_expr   text;
  v_parent text;
  v_pnsp   text;
  v_ppk    text;
BEGIN
  parent_cols := 0;
  missing_opt := 0;
  SELECT * INTO STRICT t FROM rls_test.tables WHERE tbl = p_tbl;

  FOR col IN
    SELECT a.attname, a.attnum, a.attnotnull, a.atthasdef, a.atttypid,
           format_type(a.atttypid, a.atttypmod) AS ftype,
           fk.relname AS fk_table, fk.nspname AS fk_nsp
    FROM pg_attribute a
    LEFT JOIN LATERAL (
      SELECT cf.relname, cn.nspname
      FROM pg_constraint k
      JOIN pg_class cf ON cf.oid = k.confrelid
      JOIN pg_namespace cn ON cn.oid = cf.relnamespace
      WHERE k.conrelid = a.attrelid AND k.contype = 'f' AND k.conkey = ARRAY[a.attnum]
      LIMIT 1
    ) fk ON true
    WHERE a.attrelid = format('public.%I', p_tbl)::regclass
      AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = '' AND a.attidentity = ''
    ORDER BY a.attnum
  LOOP
    v_expr := rls_test.override(p_tbl, col.attname, p_org, p_porg, p_variant);

    IF v_expr IS NULL THEN
      IF col.attname = t.scope_col THEN
        v_expr := rls_test.scope_literal(p_tbl, p_org);
        IF v_expr IS NULL THEN sql := NULL; RETURN; END IF;   -- padre de alcance aún no sembrado
      ELSIF col.attname = t.pk_col THEN
        pk := CASE WHEN p_tbl = 'discord_approvers' THEN
                     ((CASE p_org WHEN 'A' THEN 100000 ELSE 200000 END) + p_variant)::text
                   WHEN t.pk_type = 'uuid' THEN gen_random_uuid()::text
                   ELSE format('rls-%s-%s-%s', p_tbl, p_org, p_variant) END;
        v_expr := quote_literal(pk) || '::' || col.ftype;
      ELSIF col.fk_table IS NOT NULL
         OR (col.ftype = 'uuid' AND rls_test.soft_fk(col.attname) IN (SELECT tbl FROM rls_test.tables)) THEN
        v_parent := coalesce(col.fk_table, rls_test.soft_fk(col.attname));
        v_pnsp   := coalesce(col.fk_nsp, 'public');
        IF v_pnsp = 'public' AND v_parent = 'organizations' THEN
          v_expr := quote_literal(rls_test.org_id(p_porg)::text) || '::uuid';
        ELSIF v_pnsp = 'auth' AND v_parent = 'users' THEN
          v_expr := CASE WHEN col.attnotnull THEN quote_literal(rls_test.org_user(p_porg)::text) || '::uuid' END;
        ELSIF v_pnsp = 'public' AND v_parent IN (SELECT tbl FROM rls_test.tables WHERE scope_kind IN ('org', 'parent')) THEN
          -- p_only_col: solo ESA columna toma el padre de p_porg; las demás, de p_org.
          SELECT s.pk INTO v_ppk FROM rls_test.seeds s WHERE s.tbl = v_parent AND s.variant = 0
            AND s.org_label = CASE WHEN p_only_col IS NULL OR col.attname = p_only_col THEN p_porg ELSE p_org END;
          IF v_ppk IS NOT NULL THEN
            v_expr := quote_literal(v_ppk) || '::' || col.ftype;
            parent_cols := parent_cols + 1;
          ELSIF col.attnotnull THEN
            sql := NULL;   -- padre obligatorio aún no sembrado
            RETURN;
          ELSE
            missing_opt := missing_opt + 1;   -- padre opcional aún no sembrado
          END IF;
        ELSIF col.attnotnull AND NOT col.atthasdef THEN
          -- Padre global (p.ej. agents): cualquier fila existente.
          EXECUTE format('SELECT quote_literal(min(%I::text)) FROM %I.%I',
            (SELECT a2.attname FROM pg_constraint k JOIN pg_attribute a2 ON a2.attrelid = k.confrelid AND a2.attnum = k.confkey[1]
             WHERE k.conrelid = format('public.%I', p_tbl)::regclass AND k.contype = 'f' AND k.conkey = ARRAY[col.attnum] LIMIT 1),
            v_pnsp, v_parent) INTO v_expr;
          IF v_expr IS NULL THEN sql := NULL; RETURN; END IF;
          v_expr := v_expr || '::' || col.ftype;
        END IF;
      ELSIF col.attnotnull AND NOT col.atthasdef THEN
        v_expr := rls_test.default_literal(p_tbl, col.attname, col.attnum, col.atttypid, col.ftype, p_org, p_variant);
        IF v_expr IS NULL THEN
          RAISE EXCEPTION 'rls_test: no sé generar %.% (%)', p_tbl, col.attname, col.ftype;
        END IF;
      END IF;
    END IF;

    IF v_expr IS NOT NULL THEN
      v_cols := v_cols || quote_ident(col.attname);
      v_vals := v_vals || v_expr;
    END IF;
  END LOOP;

  IF pk IS NULL AND t.pk_col = t.scope_col THEN
    pk := CASE WHEN t.scope_kind = 'user' THEN rls_test.org_user(p_org)::text ELSE rls_test.org_id(p_org)::text END;
  END IF;

  sql := format('INSERT INTO public.%I (%s) VALUES (%s)', p_tbl,
                array_to_string(v_cols, ', '), array_to_string(v_vals, ', '));
END $$;

-- Columnas "padre tenant" de una tabla (FK real o suave a una tabla con alcance
-- por org/heredado), excluida la columna de alcance. Misma regla que build_insert.
CREATE FUNCTION rls_test.parent_cols(p_tbl text)
RETURNS TABLE (col text, parent text, ftype text)
LANGUAGE sql STABLE AS $$
  SELECT a.attname::text, coalesce(fk.relname, rls_test.soft_fk(a.attname))::text, format_type(a.atttypid, a.atttypmod)
  FROM pg_attribute a
  JOIN rls_test.tables t ON t.tbl = p_tbl
  LEFT JOIN LATERAL (
    SELECT cf.relname FROM pg_constraint k
    JOIN pg_class cf ON cf.oid = k.confrelid
    JOIN pg_namespace cn ON cn.oid = cf.relnamespace AND cn.nspname = 'public'
    WHERE k.conrelid = a.attrelid AND k.contype = 'f' AND k.conkey = ARRAY[a.attnum]
    LIMIT 1
  ) fk ON true
  WHERE a.attrelid = format('public.%I', p_tbl)::regclass AND a.attnum > 0 AND NOT a.attisdropped
    AND a.attname IS DISTINCT FROM t.scope_col
    AND coalesce(fk.relname, CASE WHEN format_type(a.atttypid, a.atttypmod) = 'uuid' THEN rls_test.soft_fk(a.attname) END)
        IN (SELECT tbl FROM rls_test.tables WHERE scope_kind IN ('org', 'parent'))
    AND rls_test.override(p_tbl, a.attname, 'A', 'A', 0) IS NULL
  ORDER BY a.attnum
$$;

-- Sonda REF: fila propia que apunta a padres de la otra org.
--   1. control de forma: la misma escritura con padres PROPIOS debe funcionar
--      como postgres (si no, la fixture está rota → ERROR; salvo UPDATE
--      bloqueado para todos por trigger/constraint → nadie puede re-apuntar).
--   2. control cruzado como postgres: si una FK compuesta / trigger / CHECK
--      rechaza la referencia cruzada incluso a postgres, el cruce está
--      cerrado por constraint → 'denied' (así el arreglo que propone H5 no
--      queda como ERROR).
--   3. si postgres sí puede, la sonda del actor decide (clasificación normal).
CREATE FUNCTION rls_test.probe_ref(
  p_actor text, p_target_org text, p_tbl text, p_op text, p_sql_cross text, p_sql_shape text
) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  c jsonb;
  v_pre text;
  v_org text := (SELECT org_label FROM rls_test.actors WHERE name = p_actor);
BEGIN
  IF p_sql_cross IS NULL OR p_sql_shape IS NULL THEN
    PERFORM rls_test.record('REF', p_actor, v_org, p_target_org, p_tbl, p_op, 'denied', 'error',
      'el generador no pudo construir la fila (falta padre sembrado)');
    RETURN;
  END IF;
  c := rls_test.run_as('postgres', p_sql_shape, 'dml');
  -- UNIQUE sobre combinaciones de padres: libera las semillas de la tabla (en la
  -- misma subtransacción revertida) para los tres pasos.
  IF c->>'sqlstate' = '23505' AND p_op LIKE 'INSERT%' THEN
    SELECT format('DELETE FROM public.%I WHERE %I::text IN (%s)', t.tbl, t.pk_col,
                  (SELECT string_agg(quote_literal(s.pk), ', ') FROM rls_test.seeds s WHERE s.tbl = t.tbl))
    INTO v_pre FROM rls_test.tables t WHERE t.tbl = p_tbl;
    c := rls_test.run_as('postgres', p_sql_shape, 'dml', v_pre);
  END IF;
  IF NOT (c->>'ok')::boolean OR (c->>'n')::bigint <> 1 THEN
    IF p_op LIKE 'UPDATE%' AND (left(c->>'sqlstate', 2) = '23' OR c->>'sqlstate' = 'P0001') THEN
      PERFORM rls_test.record('REF', p_actor, v_org, p_target_org, p_tbl, p_op, 'denied', 'denied',
        'UPDATE bloqueado para cualquier rol: ' || rls_test.describe(c));
    ELSE
      PERFORM rls_test.record('REF', p_actor, v_org, p_target_org, p_tbl, p_op, 'denied', 'error',
        'CONTROL de forma (padres propios, como postgres) falló: ' || rls_test.describe(c) || ' · sql=' || left(p_sql_shape, 300));
    END IF;
    RETURN;
  END IF;
  c := rls_test.run_as('postgres', p_sql_cross, 'dml', v_pre);
  IF NOT (c->>'ok')::boolean THEN
    IF left(c->>'sqlstate', 2) = '23' OR c->>'sqlstate' = 'P0001' THEN
      PERFORM rls_test.record('REF', p_actor, v_org, p_target_org, p_tbl, p_op, 'denied', 'denied',
        'referencia cruzada rechazada por constraint/trigger (también para postgres): ' || rls_test.describe(c));
    ELSE
      PERFORM rls_test.record('REF', p_actor, v_org, p_target_org, p_tbl, p_op, 'denied', 'error',
        'CONTROL cruzado como postgres con error inesperado: ' || rls_test.describe(c));
    END IF;
    RETURN;
  END IF;
  PERFORM rls_test.probe('REF', p_actor, p_target_org, p_tbl, p_op, 'denied', p_sql_cross, 'dml', v_pre);
END $$;

-- ---------------------------------------------------------------------------
-- Fixture: dos orgs, un usuario por org, ex-miembro, siembra
-- ---------------------------------------------------------------------------
CREATE FUNCTION rls_test.setup_fixture() RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  i int;
  v_uid uuid;
BEGIN
  -- UUIDs fijos e inventados (prefijo 0000b1a1 = "BAW-1"); emails @example.test.
  INSERT INTO rls_test.orgs VALUES
    ('A', '0000b1a1-0000-4000-8000-00000000000a'),
    ('B', '0000b1a1-0000-4000-8000-00000000000b');

  INSERT INTO public.organizations (id, name, slug)
  SELECT id, 'RLS Test Org ' || label, 'rls-test-org-' || lower(label) FROM rls_test.orgs;

  INSERT INTO rls_test.actors VALUES
    ('A',    'authenticated', '0000b1a1-0000-4000-8000-0000000000a1', 'rls-a@example.test', 'A', 'pm_owner', true),
    ('B',    'authenticated', '0000b1a1-0000-4000-8000-0000000000b1', 'rls-b@example.test', 'B', 'pm_owner', true),
    -- A2/B2: misma org con el rol LEGACY 'owner' (issue #23). Varias policies
    -- (agent_credentials, agent_policies, agent_approvals) solo listan roles
    -- legacy; sin estos actores esas tablas quedarían probadas en vacío.
    ('A2',   'authenticated', '0000b1a1-0000-4000-8000-0000000000a2', 'rls-a2@example.test', 'A', 'owner', true),
    ('B2',   'authenticated', '0000b1a1-0000-4000-8000-0000000000b2', 'rls-b2@example.test', 'B', 'owner', true),
    ('C',    'authenticated', '0000b1a1-0000-4000-8000-0000000000c1', 'rls-c@example.test', 'B', 'pm_owner', false),
    -- C2: ex-miembro de B con rol legacy 'owner' (agent_credentials solo mira roles legacy).
    ('C2',   'authenticated', '0000b1a1-0000-4000-8000-0000000000c2', 'rls-c2@example.test', 'B', 'owner', false),
    -- O: propietario con portal (sin membresía), ligado a property_owners de A.
    ('O',    'authenticated', '0000b1a1-0000-4000-8000-0000000000d1', 'rls-o@example.test', NULL, NULL, NULL),
    -- server: SOLO para CONTROLES del flujo de servidor (/apply/<token>), nunca como actor de aislamiento.
    ('server', 'service_role', NULL, NULL, NULL, NULL, NULL),
    ('anon', 'anon',          NULL, NULL, NULL, NULL, NULL);

  FOR i IN 1..20 LOOP
    INSERT INTO rls_test.spare_users VALUES (i, ('0000b1a1-0000-4000-8000-0000000005' || lpad(i::text, 2, '0'))::uuid);
  END LOOP;

  INSERT INTO auth.users (id, email, aud, role, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
  SELECT user_id, email, 'authenticated', 'authenticated', '{}'::jsonb, '{}'::jsonb, now(), now()
  FROM rls_test.actors WHERE user_id IS NOT NULL
  UNION ALL
  SELECT user_id, format('rls-spare-%s@example.test', n), 'authenticated', 'authenticated', '{}'::jsonb, '{}'::jsonb, now(), now()
  FROM rls_test.spare_users;

  -- Membresías: A y B pm_owner (rol con más permisos dentro de su org, para que
  -- una negativa no sea "porque el rol no alcanza"). C = ex-miembro de B
  -- (is_active=false, flujo real de /settings "Activo/Inactivo").
  INSERT INTO public.org_members (org_id, user_id, role, is_active)
  SELECT rls_test.org_id(org_label), user_id, member_role::member_role, active
  FROM rls_test.actors WHERE db_role = 'authenticated' AND org_label IS NOT NULL;

  PERFORM rls_test.discover();

  -- Ningún actor puede ser platform admin (las policies tienen "OR platform_admins").
  IF EXISTS (SELECT 1 FROM public.platform_admins pa JOIN rls_test.actors a
             ON pa.user_id = a.user_id OR lower(pa.email) = lower(a.email)) THEN
    RAISE EXCEPTION 'rls_test: un actor sintético quedó como platform admin; la prueba no sería válida';
  END IF;

  -- Semillas de identidad que no pasan por el generador.
  INSERT INTO rls_test.seeds SELECT 'organizations', label, 0, id::text FROM rls_test.orgs;
  INSERT INTO rls_test.seeds
  SELECT 'org_members', a.org_label, 0, m.id::text
  FROM rls_test.actors a JOIN public.org_members m ON m.user_id = a.user_id
  WHERE a.name IN ('A', 'B');
END $$;

-- Siembra genérica (como postgres, ignora RLS) en orden topológico por pasadas.
CREATE FUNCTION rls_test.seed_all() RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  t       record;
  o       text;
  b       record;
  v_pass  int;
  v_prog  boolean;
  v_exist text;
  v_last  boolean := false;
  v_err   text;
BEGIN
  FOR v_pass IN 1..30 LOOP
    v_prog := false;
    FOR t IN SELECT * FROM rls_test.tables WHERE scope_kind IN ('org', 'user', 'parent') ORDER BY tbl LOOP
      FOREACH o IN ARRAY ARRAY['A', 'B'] LOOP
        CONTINUE WHEN EXISTS (SELECT 1 FROM rls_test.seeds WHERE tbl = t.tbl AND org_label = o AND variant = 0);
        -- Fila ya creada por un trigger (p.ej. perfiles por usuario): se adopta.
        IF t.scope_unique THEN
          EXECUTE format('SELECT %I::text FROM public.%I WHERE %I = %s LIMIT 1',
                         t.pk_col, t.tbl, t.scope_col, rls_test.scope_literal(t.tbl, o)) INTO v_exist;
          IF v_exist IS NOT NULL THEN
            INSERT INTO rls_test.seeds VALUES (t.tbl, o, 0, v_exist);
            v_prog := true;
            CONTINUE;
          END IF;
        END IF;
        SELECT * INTO b FROM rls_test.build_insert(t.tbl, o, o, 0);
        CONTINUE WHEN b.sql IS NULL;
        -- Mientras haya progreso, se espera a que existan también los padres
        -- opcionales (la fila queda "completa" de su org).
        CONTINUE WHEN b.missing_opt > 0 AND NOT v_last;
        BEGIN
          -- RETURNING solo en la siembra (como postgres): en las sondas exigiría
          -- además pasar las policies de SELECT y cambiaría lo que se mide.
          EXECUTE b.sql || format(' RETURNING %I::text', t.pk_col) INTO v_exist;
          INSERT INTO rls_test.seeds VALUES (t.tbl, o, 0, v_exist);
          v_prog := true;
        EXCEPTION WHEN OTHERS THEN
          GET STACKED DIAGNOSTICS v_err = MESSAGE_TEXT;
          IF v_last THEN
            PERFORM rls_test.record('FIXTURE', 'postgres', NULL, o, t.tbl, 'SEED', 'ok', 'fail',
              left(v_err, 200) || ' · sql=' || left(b.sql, 300));
          END IF;
        END;
      END LOOP;
    END LOOP;
    -- Sin progreso: una última pasada que acepta padres opcionales vacíos y
    -- registra los errores de siembra.
    EXIT WHEN v_last AND NOT v_prog;
    IF NOT v_prog THEN v_last := true; END IF;
  END LOOP;

  -- Tablas globales vacías: una fila inventada para que las sondas de
  -- SELECT/UPDATE/DELETE no pasen en vacío.
  FOR t IN SELECT * FROM rls_test.tables WHERE scope_kind = 'global' AND pk_col IS NOT NULL ORDER BY tbl LOOP
    EXECUTE format('SELECT count(*)::text FROM public.%I', t.tbl) INTO v_exist;
    CONTINUE WHEN v_exist <> '0';
    SELECT * INTO b FROM rls_test.build_insert(t.tbl, 'A', 'A', 0);
    BEGIN
      EXECUTE b.sql || format(' RETURNING %I::text', t.pk_col) INTO v_exist;
      INSERT INTO rls_test.seeds VALUES (t.tbl, 'global', 0, v_exist);
    EXCEPTION WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS v_err = MESSAGE_TEXT;
      PERFORM rls_test.record('FIXTURE', 'postgres', NULL, NULL, t.tbl, 'SEED', 'ok', 'fail', left(v_err, 200));
    END;
  END LOOP;

  -- Toda tabla con alcance debe quedar sembrada para ambas orgs.
  FOR t IN
    SELECT tt.tbl, o2.label FROM rls_test.tables tt CROSS JOIN rls_test.orgs o2
    WHERE tt.scope_kind IN ('org', 'user', 'self', 'parent')
      AND NOT EXISTS (SELECT 1 FROM rls_test.seeds s WHERE s.tbl = tt.tbl AND s.org_label = o2.label AND s.variant = 0)
  LOOP
    PERFORM rls_test.record('FIXTURE', 'postgres', NULL, t.label, t.tbl, 'SEED', 'ok', 'fail',
      'no se pudo sembrar la fila de la org ' || t.label || ' (revisa rls_test.override / padres)');
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- Resultado final
-- ---------------------------------------------------------------------------
CREATE FUNCTION rls_test.finalize() RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  -- Cada fallo esperado aplica a UN caso exacto (sección, tabla, operación, actor).
  UPDATE rls_test.results r SET gap_id = e.gap_id
  FROM rls_test.expected_failures e
  WHERE e.section = r.section AND e.tbl = r.tbl AND e.operation = r.operation AND e.actor = r.actor;

  UPDATE rls_test.results r SET status = CASE
    WHEN r.status IS NOT NULL THEN r.status          -- ya resuelto (p.ej. comparación de propuesta)
    WHEN r.outcome = 'error' THEN 'ERROR'             -- también en sondas INFO: una sonda rota no es información
    WHEN r.expected = 'info' THEN 'INFO'
    WHEN r.outcome <> r.expected AND r.gap_id IS NOT NULL THEN 'XFAIL'
    WHEN r.outcome <> r.expected THEN 'FAIL'
    WHEN r.gap_id IS NOT NULL THEN 'XPASS'            -- el hueco se cerró: actualiza la lista y el doc
    ELSE 'PASS'
  END;

  -- Fallos esperados que ya no corresponden a ningún caso ejecutado.
  INSERT INTO rls_test.results (section, actor, tbl, operation, expected, outcome, status, gap_id, detail)
  SELECT e.section, e.actor, e.tbl, e.operation, 'listed', 'missing', 'XPASS', e.gap_id,
         'fallo esperado documentado que no corresponde a ningún caso ejecutado: actualiza expected-failures.sql y el doc'
  FROM rls_test.expected_failures e
  WHERE NOT EXISTS (
    SELECT 1 FROM rls_test.results r
    WHERE r.section = e.section AND r.tbl = e.tbl AND r.operation = e.operation AND r.actor = e.actor
  );
END $$;

CREATE FUNCTION rls_test.assert_clean() RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
  v_bad   bigint;
  v_lines text;
BEGIN
  SELECT count(*), string_agg(format('  [%s] %s %s · %s · %s → %s (%s)', status, section, actor, tbl, operation, outcome, left(detail, 140)), E'\n' ORDER BY id)
  INTO v_bad, v_lines
  FROM rls_test.results WHERE status IN ('FAIL', 'ERROR', 'XPASS');
  IF v_bad > 0 THEN
    RAISE EXCEPTION E'BAW-1 RLS: % caso(s) FAIL/ERROR/XPASS\n%', v_bad, v_lines;
  END IF;
  RETURN format('BAW-1 RLS OK: %s casos (%s PASS, %s XFAIL documentados, %s INFO)',
    (SELECT count(*) FROM rls_test.results),
    (SELECT count(*) FROM rls_test.results WHERE status = 'PASS'),
    (SELECT count(*) FROM rls_test.results WHERE status = 'XFAIL'),
    (SELECT count(*) FROM rls_test.results WHERE status = 'INFO'));
END $$;
