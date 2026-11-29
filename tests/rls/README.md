# tests/rls — BAW-1 · aislamiento RLS con dos orgs sintéticas

Prueba automática de que RLS aísla a los tenants. Corre en CI en el job `db-reset` (`.github/workflows/migrations.yml`), sobre la base recién reconstruida desde `supabase/migrations/`. Los hallazgos están en [`docs/audits/BAW-1-aislamiento-rls.md`](../../docs/audits/BAW-1-aislamiento-rls.md).

## Reglas

- **Solo contra una base efímera reconstruida.** `run.sh` aborta si encuentra organizaciones que no sean de la fixture. Nada contra prod.
- **Datos 100 % inventados:** UUIDs con prefijo `0000b1a1-…`, emails `@example.test`. No hay nada del 809.
- **Roles reales de PostgREST:** cada sonda corre con `SET LOCAL ROLE authenticated|anon` y `request.jwt.claims` (`sub`, `role`, `email`). `service_role` no se usa nunca como actor. `postgres` solo siembra la fixture y corre los controles.

## Cómo correrla localmente

```bash
bash supabase/ci/prepare-rebuild.sh   # ⚠️ modifica supabase/migrations/ en tu copia; hazlo en un clon desechable
supabase db start                     # CLI 2.119.0, igual que CI
bash tests/rls/run.sh                 # cadena actual
bash tests/rls/run.sh --with-proposal docs/audits/BAW-1-20261129030000_rls_aislamiento_propuesta.sql
```

`RLS_PSQL` cambia el comando psql (default: `docker exec -i supabase_db_baw-os psql -U postgres -d postgres`). La salida queda en `tests/rls/out/` (en `.gitignore`): `rls-results.csv` (actor, org, operación, resultado, detalle) y `rls-summary.md`.

## Qué prueba

| Sección | Qué cubre |
|---|---|
| `CORE` | Sanidad de la simulación (`auth.uid()` = `sub`, sin BYPASSRLS). `tasks` y housekeeping con las mismas formas de query que `tasks/page.tsx` y `housekeeping/page.tsx`. `tenant_applications` y el flujo `/apply/<token>`: anon, más dos CONTROLES de la query de servidor con `service_role`, que nunca actúa como actor de aislamiento. Escalamiento: `org_members`, `platform_admins`, `organizations`, `property_owners` (incluido el propietario con portal O) y las RPC `SECURITY DEFINER` con efecto sobre la otra org. Kiosco conserje (INFO). |
| `GLOBAL` | Catálogo: RLS habilitado en toda tabla con datos de tenant y en toda tabla con GRANT a anon/authenticated. Ninguna policy `true` fuera de service_role. Sin grants solo por columna en tablas tenant. Vistas *definer* solo en la allowlist pública. Inventario de RPC `SECURITY DEFINER` ejecutables por anon/authenticated. Tablas sin tenant (agents, stripe_*, …): nadie lee ni escribe. |
| `CROSS` | **Todas** las tablas de `public` con `org_id`/`organization_id`, con FK a `auth.users`, con cualquier FK a `organizations`, o que heredan la org por una FK (obligatoria u opcional) a una tabla tenant (`scope_kind=parent`), descubiertas en `pg_catalog`, en ambas direcciones (A→B, B→A). Actores con `pm_owner` y con el rol legacy `owner`. Casos: `SELECT_OTHER` (no ve ninguna fila fuera de su org), `INSERT_OTHER`, `INSERT_OTHER_SCOPE_OWN_PARENTS`, `UPDATE_OTHER`, `DELETE_OTHER` y `UPDATE_MOVE_TO_OTHER`. Los positivos propios quedan como `INFO`. |
| `REF` | Fila propia que apunta a UN padre (unidad, contrato…) de la otra org, una columna a la vez, por alta nueva o re-apuntando con UPDATE. Lleva un control de forma (padres propios) y un control cruzado como postgres: si una FK compuesta o un trigger rechaza la referencia incluso a postgres, cuenta como denegado. |
| `ANON` | anon no lee, inserta, actualiza ni borra nada de ninguna org. |
| `EX` | C (`pm_owner`) y C2 (`owner` legacy), miembros de B desactivados (`is_active=false`, el botón Activo/Inactivo de /settings), ya no ven ni escriben nada de B. |
| `VIEW` | Se publican la unidad y el edificio de B, con una foto pública y otra interna. Las vistas públicas deben mostrar lo publicado (control positivo) y ocultar lo no publicado y lo interno. Cualquier otra vista legible necesita `org_id` o sondas explícitas. |

## Cómo evita falsos verdes

- **Clasificación conservadora.** «Denegado» solo puede ser `42501` o 0 filas. En DML, un error de integridad (clase 23) cuenta como **permitido**: RLS ya dejó pasar la fila. Cualquier otro error es `ERROR` y pone CI en rojo.
- **Privilegios por columna.** Un `42501` cuando el rol tiene privilegios parciales de columna cuenta como `ERROR` (no concluyente), y GLOBAL marca la tabla.
- **Control por cada INSERT negativo.** La misma sentencia corrida como postgres tiene que funcionar. Si no funciona, la fixture está rota y el caso sale `ERROR`, no `PASS`.
- **Subtransacción revertida en cada sonda.** Una escritura que se cuela no contamina las siguientes.
- **Ningún actor es platform admin.** Las policies tienen `OR platform_admins`; si un actor lo fuera, la fixture aborta.
- **Cobertura por catálogo.** Una tabla nueva con `org_id` entra sola al barrido. Si no se puede sembrar, sale `FIXTURE/SEED` en rojo hasta ajustar `rls_test.override()`.
- **Fallos esperados honestos y exactos.** `expected-failures.sql` lista los huecos documentados (`XFAIL`), cada uno por (sección, tabla, operación, actor), sin comodines. Si un caso listado deja de fallar, sale `XPASS` y CI se pone rojo. Si otro actor u otra operación empieza a fallar en una tabla que ya tiene huecos, sale `FAIL`.
- **`--with-proposal`.** Compara todos los positivos e INFO con la cadena actual. Un cambio solo se tolera si la propuesta lo declara con su transición (`-- rls-test-accepts-change: SECCIÓN|ACTOR|TABLA|OPERACIÓN|antes->después — razón`); un cambio declarado que no ocurre también falla.
- **Mutación verificada.** La suite se puso roja con cada una de estas mutaciones:
  - `allow_all` en `tasks`;
  - RLS apagado en `units`;
  - una policy con fuga en `reservations`;
  - una tabla nueva con `org_id` sin RLS;
  - una tabla con solo `unit_id` y sin RLS;
  - una tabla con policy con fuga oculta tras grants por columna;
  - `v_public_unit_media` sin su filtro de visibilidad;
  - `units_insert` abierta al rol legacy, en una tabla que ya tenía XFAIL para otros actores;
  - una RPC `SECURITY DEFINER` nueva para authenticated;
  - una vista *definer* con SELECT solo por columna;
  - una tabla con `workspace_id → organizations` sin RLS;
  - `service_role` sin acceso a la proyección de `/apply` o sin EXECUTE en `touch_agent_credential`.
- **Contraprueba.** Una FK compuesta `(unit_id, org_id)` correcta queda verde y sin ERROR: el cruce cuenta como denegado por constraint.
- **INFO con error = ERROR.** Las excepciones de `--with-proposal` se fijan a la transición exacta (`antes->después`).

## Mantenimiento

- **Tabla nueva que no se puede sembrar:** agrega el valor en `rls_test.override()` (`engine.sql`).
- **Hueco arreglado:** borra sus filas de `expected-failures.sql` y actualiza el doc.
- **Hueco nuevo aceptado:** agrégalo con su `gap_id` y documéntalo. Nunca lo agregues sin documentarlo.
