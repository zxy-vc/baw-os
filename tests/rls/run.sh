#!/usr/bin/env bash
# BAW-1 · prueba de aislamiento RLS con dos orgs sintéticas.
#
# SOLO contra la base efímera del job db-reset o una base local reconstruida
# con `supabase db start` desde supabase/migrations/. NUNCA contra prod: el
# script se niega a correr si encuentra organizaciones que no son de la fixture.
#
# Uso:
#   bash tests/rls/run.sh [dir_salida]
#       Corre la prueba sobre la cadena actual. Falla si hay FAIL/ERROR/XPASS.
#       Guarda los resultados en el esquema rls_baseline (para el modo siguiente).
#   bash tests/rls/run.sh --with-proposal <archivo.sql> [dir_salida]
#       Aplica <archivo.sql> a la base efímera, vuelve a correr y exige que:
#         · los huecos de su línea "-- rls-test-closes: H…" queden PASS
#           (se quitan de los fallos esperados antes de evaluar);
#         · ningún resultado positivo/INFO cambie respecto de la corrida base, salvo
#           los declarados como "-- rls-test-accepts-change: SEC|ACTOR|TABLA|OP|antes->después — razón".
# Env:
#   RLS_PSQL  comando psql (default: docker exec -i supabase_db_baw-os psql -U postgres -d postgres)
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"

proposal=""
if [ "${1:-}" = "--with-proposal" ]; then
  proposal="${2:?falta el archivo de la propuesta}"
  shift 2
fi
out="${1:-$here/out}"
mkdir -p "$out"

PSQL="${RLS_PSQL:-docker exec -i supabase_db_baw-os psql -U postgres -d postgres}"
psqlq() { $PSQL -X -v ON_ERROR_STOP=1 -q "$@"; }

foreign=$(psqlq -At -c "select count(*) from public.organizations where id::text not like '0000b1a1-%'")
if [ "$foreign" != "0" ]; then
  echo "::error::La base tiene $foreign organizaciones que no son de la fixture: esta prueba solo corre sobre la base efímera reconstruida desde migraciones."
  exit 2
fi

closes=""
if [ -n "$proposal" ]; then
  closes=$(sed -n 's/^-- rls-test-closes: *//p' "$proposal" | head -1)
  [ -n "$closes" ] || { echo "::error::$proposal no declara '-- rls-test-closes: H…'"; exit 2; }
  psqlq -At -c "select 1 from information_schema.schemata where schema_name = 'rls_baseline'" | grep -q 1 \
    || { echo "::error::corre primero la prueba base (sin --with-proposal)"; exit 2; }
  echo "Aplicando propuesta $proposal (solo en esta base efímera) · cierra: $closes"
  psqlq < "$proposal"
fi

psqlq < "$here/engine.sql"
psqlq < "$here/expected-failures.sql"
psqlq < "$here/run.sql"

if [ -n "$proposal" ]; then
  gaps=$(printf "'%s'," $closes); gaps="${gaps%,}"
  psqlq -c "delete from rls_test.expected_failures where gap_id in ($gaps)"
fi
psqlq -c "select rls_test.finalize()" > /dev/null

if [ -n "$proposal" ]; then
  # Cambios aceptados declarados en la propuesta (flujos legítimos que la
  # propuesta cambia a sabiendas y que requieren decisión humana).
  psqlq -c "create table rls_test.accepted_changes (section text, actor text, tbl text, operation text, from_outcome text, to_outcome text, reason text)"
  sed -n 's/^-- rls-test-accepts-change: *//p' "$proposal" | while IFS= read -r line; do
    key="${line%% — *}"; reason="${line#* — }"
    IFS='|' read -r a_sec a_act a_tbl a_op a_tr <<<"$key"
    a_from="${a_tr%%->*}"; a_to="${a_tr#*->}"
    psqlq -c "insert into rls_test.accepted_changes values (\$q\$$a_sec\$q\$, \$q\$$a_act\$q\$, \$q\$$a_tbl\$q\$, \$q\$$a_op\$q\$, \$q\$$a_from\$q\$, \$q\$$a_to\$q\$, \$q\$$reason\$q\$)"
  done
  # Todo resultado positivo/informativo (lo que cada actor SÍ puede hacer, y las
  # denegaciones INFO) debe ser idéntico a la cadena actual, salvo lo aceptado.
  psqlq -c "
    insert into rls_test.results (section, actor, tbl, operation, expected, outcome, status, detail)
    select 'PROPOSAL', coalesce(n.actor, b.actor), coalesce(n.tbl, b.tbl), coalesce(n.operation, b.operation),
           coalesce(b.outcome, 'ausente'), coalesce(n.outcome, 'ausente'),
           case when ac.reason is not null then 'INFO' else 'FAIL' end,
           case when ac.reason is not null
                then 'CAMBIO ACEPTADO (declarado en la propuesta, requiere decisión): ' || ac.reason
                else 'resultado positivo distinto al de la cadena actual: la propuesta cambia un flujo legítimo' end
    from (select * from rls_baseline.results where expected in ('info', 'allowed') and section <> 'PROPOSAL') b
    full join (select * from rls_test.results where expected in ('info', 'allowed') and section <> 'PROPOSAL') n
      on n.section = b.section and n.actor = b.actor and n.tbl = b.tbl and n.operation = b.operation
    left join rls_test.accepted_changes ac
      on ac.section = coalesce(n.section, b.section) and ac.actor = coalesce(n.actor, b.actor)
     and ac.tbl = coalesce(n.tbl, b.tbl) and ac.operation = coalesce(n.operation, b.operation)
     and ac.from_outcome = coalesce(b.outcome, 'ausente') and ac.to_outcome = coalesce(n.outcome, 'ausente')
    where n.outcome is distinct from b.outcome;
    insert into rls_test.results (section, actor, tbl, operation, expected, outcome, status, detail)
    select 'PROPOSAL', ac.actor, ac.tbl, ac.operation, 'cambio', 'sin cambio', 'FAIL',
           'cambio aceptado declarado que no ocurre: quita la línea rls-test-accepts-change'
    from rls_test.accepted_changes ac
    where not exists (select 1 from rls_test.results r where r.section = 'PROPOSAL' and r.actor = ac.actor
                        and r.tbl = ac.tbl and r.operation = ac.operation);
    insert into rls_test.results (section, actor, tbl, operation, expected, outcome, status, detail)
    select 'PROPOSAL', '-', '(positivos)', 'SAME_AS_BASELINE', 'ok', 'ok', 'PASS',
           (select count(*) from rls_test.results where expected in ('info', 'allowed') and section <> 'PROPOSAL')::text
           || ' resultados positivos/INFO comparados con la cadena actual';"
else
  psqlq -c "drop schema if exists rls_baseline cascade; create schema rls_baseline;
            revoke all on schema rls_baseline from public;
            create table rls_baseline.results as select * from rls_test.results;"
fi

psqlq -c "\copy (select id, section, actor, actor_org, target_org, tbl, operation, expected, outcome, status, gap_id, detail from rls_test.results order by id) to stdout with csv header" > "$out/rls-results.csv"
psqlq -At < "$here/summary.sql" > "$out/rls-summary.md"
if [ -n "$proposal" ]; then
  sed -i "1s|.*|## BAW-1 · aislamiento RLS — cadena actual + propuesta \`$(basename "$proposal")\` (cierra: $closes)|" "$out/rls-summary.md"
fi

cat "$out/rls-summary.md"
echo
psqlq -At -c "select rls_test.assert_clean()"
