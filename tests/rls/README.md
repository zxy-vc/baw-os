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
| `CORE` | Sanidad de la simulación (`auth.uid()` = `sub`, sin BYPASSRLS). `tasks` y housekeeping con las mismas formas de query que `tasks/page.tsx` y `housekeeping/page.tsx`. `tenant_applications` y el flujo `/apply/<token>` (anon). Escalamiento: autoalta en `org_members` de otra org, `platform_admins`, editar o borrar otra `organizations`, `property_owners`, RPC `user_org_ids`. |
| `GLOBAL` | Catálogo: RLS habilitado en toda tabla con datos de tenant y en toda tabla con GRANT a anon/authenticated. Ninguna policy `true` fuera de service_role. Vistas *definer* solo en la allowlist pública. Tablas sin tenant (agents, stripe_*, …): nadie lee ni escribe. |
| `CROSS` | **Todas** las tablas de `public` con `org_id`/`organization_id` (o FK a `auth.users`), descubiertas en `pg_catalog`, en ambas direcciones (A→B, B→A). Actores con `pm_owner` y con el rol legacy `owner`. Casos: `SELECT_OTHER` (no ve ninguna fila fuera de su org), `INSERT_OTHER`, `INSERT_OTHER_SCOPE_OWN_PARENTS`, `UPDATE_OTHER`, `DELETE_OTHER` y `UPDATE_MOVE_TO_OTHER`. Los positivos propios quedan como `INFO`. |
| `REF` | Fila propia que apunta a padres (unidad, contrato…) de la otra org. |
| `ANON` | anon no lee, inserta, actualiza ni borra nada de ninguna org. |
| `EX` | C, miembro de B desactivado (`is_active=false`, el botón Activo/Inactivo de /settings), ya no ve ni escribe nada de B. |
| `VIEW` | Vistas legibles por anon/authenticated no exponen filas de otra org ni filas no publicadas. |

## Cómo evita falsos verdes

- **Clasificación conservadora.** «Denegado» solo puede ser `42501` o 0 filas. En DML, un error de integridad (clase 23) cuenta como **permitido**: RLS ya dejó pasar la fila. Cualquier otro error es `ERROR` y pone CI en rojo.
- **Control por cada INSERT negativo.** La misma sentencia corrida como postgres tiene que funcionar. Si no funciona, la fixture está rota y el caso sale `ERROR`, no `PASS`.
- **Subtransacción revertida en cada sonda.** Una escritura que se cuela no contamina las siguientes.
- **Ningún actor es platform admin.** Las policies tienen `OR platform_admins`; si un actor lo fuera, la fixture aborta.
- **Cobertura por catálogo.** Una tabla nueva con `org_id` entra sola al barrido. Si no se puede sembrar, sale `FIXTURE/SEED` en rojo hasta ajustar `rls_test.override()`.
- **Fallos esperados honestos.** `expected-failures.sql` lista los huecos documentados (`XFAIL`). Si alguno deja de fallar, sale `XPASS` y CI se pone rojo para que la lista no envejezca.
- **Mutación verificada.** Con un `allow_all` en `tasks`, RLS apagado en `units`, una policy con fuga en `reservations` y una tabla nueva sin RLS, la prueba marcó 106 casos en rojo.

## Mantenimiento

- **Tabla nueva que no se puede sembrar:** agrega el valor en `rls_test.override()` (`engine.sql`).
- **Hueco arreglado:** borra sus filas de `expected-failures.sql` y actualiza el doc.
- **Hueco nuevo aceptado:** agrégalo con su `gap_id` y documéntalo. Nunca lo agregues sin documentarlo.
