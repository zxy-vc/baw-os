-- Resumen en Markdown de rls_test.results (para $GITHUB_STEP_SUMMARY y el artefacto).
\pset footer off
\pset tuples_only on
\pset format unaligned

SELECT '## BAW-1 · aislamiento RLS con dos orgs sintéticas';
SELECT '';
SELECT format('Actores: **A**/**B** (pm_owner de su org) · **A2**/**B2** (rol legacy owner) · **C**/**C2** (ex-miembros de B, is_active=false) · **O** (propietario con portal) · **anon** · **server** (solo 2 controles de servidor). '
  'Rol de base `authenticated`/`anon` + `request.jwt.claims`; service_role nunca actúa como actor de aislamiento. Tablas con alcance descubiertas en el catálogo: **%s** '
  '(org: %s · usuario: %s · heredado por FK: %s · organizations: 1).',
  (SELECT count(*) FROM rls_test.tables WHERE scope_kind <> 'global'),
  (SELECT count(*) FROM rls_test.tables WHERE scope_kind = 'org'),
  (SELECT count(*) FROM rls_test.tables WHERE scope_kind = 'user'),
  (SELECT count(*) FROM rls_test.tables WHERE scope_kind = 'parent'));
SELECT '';
SELECT '| status | casos |';
SELECT '|---|---|';
SELECT format('| %s | %s |', status, count(*)) FROM rls_test.results GROUP BY status
ORDER BY array_position(ARRAY['FAIL','ERROR','XPASS','XFAIL','PASS','INFO'], status);
SELECT '';
SELECT '### Casos que no son PASS/INFO';
SELECT '';
SELECT '| status | hueco | sección | actor | org objetivo | tabla | operación | resultado | detalle |';
SELECT '|---|---|---|---|---|---|---|---|---|';
SELECT format('| %s | %s | %s | %s | %s | `%s` | %s | %s | %s |', status, coalesce(gap_id, ''), section, actor,
              coalesce(target_org, ''), tbl, operation, outcome, replace(left(coalesce(detail, ''), 120), '|', '/'))
FROM rls_test.results WHERE status NOT IN ('PASS', 'INFO')
ORDER BY array_position(ARRAY['FAIL','ERROR','XPASS','XFAIL'], status), gap_id, tbl, section, operation, actor;
SELECT '';
SELECT '### Cobertura por tabla (A→B y B→A)';
SELECT '';
SELECT '| tabla | alcance | RLS | A ve lo suyo | casos | PASS | XFAIL | FAIL/ERROR |';
SELECT '|---|---|---|---|---|---|---|---|';
SELECT format('| `%s` | %s(%s) | %s | %s | %s | %s | %s | %s |', t.tbl, t.scope_kind, t.scope_col,
  CASE WHEN t.rls_enabled THEN 'sí' ELSE '**NO**' END,
  coalesce((SELECT CASE WHEN bool_or(r.outcome = 'allowed') THEN 'sí (política)' ELSE 'no (denegación total)' END
            FROM rls_test.results r WHERE r.tbl = t.tbl AND r.section = 'CROSS' AND r.operation = 'SELECT_OWN'), '—'),
  count(r.id), count(r.id) FILTER (WHERE r.status = 'PASS'), count(r.id) FILTER (WHERE r.status = 'XFAIL'),
  count(r.id) FILTER (WHERE r.status IN ('FAIL', 'ERROR', 'XPASS')))
FROM rls_test.tables t LEFT JOIN rls_test.results r ON r.tbl = t.tbl
WHERE t.scope_kind <> 'global'
GROUP BY t.tbl, t.scope_kind, t.scope_col, t.rls_enabled ORDER BY t.tbl;
