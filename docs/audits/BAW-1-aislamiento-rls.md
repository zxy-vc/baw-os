# BAW-1 · Prueba V4 de aislamiento RLS con dos orgs (2026-11-29)

> Carril B-L · Entrega 1 «Lo que BaW OS dice del 809 es verdad».
> Prueba: `tests/rls/` · CI: job `db-reset` en `.github/workflows/migrations.yml` · Artefacto: `baw1-rls-aislamiento`.
> Propuesta de arreglo: [`BAW-1-20261129030000_rls_aislamiento_propuesta.sql`](BAW-1-20261129030000_rls_aislamiento_propuesta.sql). **No es migración** y no se ha aplicado en ninguna parte salvo la base efímera de CI.

## 0 · Resumen

1. **Tablas cubiertas: 51, todas las que tienen datos de tenant.** Son 48 tablas con `org_id`/`organization_id`, más `organizations` y 2 tablas por usuario. Se generan desde el catálogo, no a mano. También se cubren las 8 tablas sin tenant y las 4 vistas expuestas: **2 305 casos por corrida**.
2. **El aislamiento de lectura funciona.** Un usuario de la org A no ve ni una fila de la org B en ninguna de las 51 tablas, y viceversa, con `pm_owner` y con el rol legacy `owner`. `tasks` (incluido housekeeping) y `tenant_applications` (incluido `/apply/<token>` como anon) están aislados en todas las operaciones.
3. **Huecos reales: 7 (H1–H7). Ninguno se parchó en silencio.** Quedan como 219 fallos esperados documentados (`XFAIL`). Los más relevantes:
   - **H4:** un miembro desactivado conserva acceso en 28 tablas.
   - **H5:** una org puede escribir filas que apuntan a unidades de otra; probado: bloquea la disponibilidad pública de la unidad ajena.
   - **H1:** `organizations` queda sin RLS en cualquier base reconstruida desde el repo.
4. **La propuesta `20261129030000` cierra H1, H2, H3 y H7 sin cambiar ninguno de los 415 resultados positivos.** CI lo demuestra en cada corrida. H4, H5 y H6 no son cambios pequeños y quedan como follow-up.
5. **Qué falta para cerrar BAW-1:**
   - el OK de Fran a este PR;
   - correr el pre-flight de solo lectura de la propuesta en prod y decidir si se adopta;
   - abrir issues para H4, H5 y H6;
   - el V4 manual en prod que pide `20261001020000` (abrir `/apply/<token>` y crear tareas): esta prueba no lo sustituye.

## 1 · Método

- **Base de datos:** la misma del job `db-reset`. Postgres local de Supabase CLI 2.119.0, reconstruido con `supabase/ci/bootstrap.sql` y las 76 migraciones. Antes de la fixture tiene 0 organizaciones; `run.sh` se niega a correr si encuentra otras.
- **Fixture sintética:**
  - orgs A y B, con UUIDs `0000b1a1-…` y emails `@example.test`;
  - una fila por tabla y por org, sembrada por un generador genérico. Lee tipos, enums, CHECK con literales y FKs del catálogo, y siembra en orden topológico.
- **Actores** (todos con `SET LOCAL ROLE` + `request.jwt.claims`):
  - **A** y **B**: `pm_owner`, el rol con más permisos dentro de su org;
  - **A2** y **B2**: rol legacy `owner`, porque varias policies solo listan roles legacy;
  - **C**: ex-miembro de B, `is_active=false`;
  - **anon**.
- **Anti falso verde:**
  - control como postgres en cada INSERT negativo;
  - un error de integridad tras RLS cuenta como «permitido»;
  - una subtransacción revertida por sonda;
  - ningún actor puede ser platform admin;
  - XPASS rompe CI.
  - Prueba de mutación: con `allow_all` en `tasks`, RLS apagado en `units`, una policy con fuga en `reservations` y una tabla nueva sin RLS, la prueba marcó 106 casos en rojo. Detalle en `tests/rls/README.md`.

## 2 · Evidencia del recorrido mínimo (A → org B; B → org A es simétrico)

| actor | su org | org objetivo | tabla | operación | resultado | status |
|---|---|---|---|---|---|---|
| A | A | — | (sesión) | IMPERSONATION (`auth.uid()` = sub, sin BYPASSRLS) | allowed | PASS |
| A | A | A | tasks | INSERT_OWN (tasks/page) | allowed | PASS |
| A | A | A | tasks | INSERT_OWN (housekeeping) | allowed | PASS |
| A | A | A | tasks | SELECT_OWN (tasks/page / housekeeping) | allowed | PASS |
| A | A | A | tasks | UPDATE_OWN (moveTask) / DELETE_OWN | allowed | PASS |
| A | A | B | tasks | SELECT_OTHER (lista sin filtro / housekeeping de hoy) | denied | PASS |
| A | A | B | tasks | INSERT_OTHER (org_id ajeno / housekeeping ajeno) | denied | PASS |
| A | A | — | tasks | INSERT_NULL_ORG (bug previo a #163) | denied | PASS |
| A | A | B | tasks | UPDATE_OTHER / DELETE_OTHER / UPDATE_MOVE | denied | PASS |
| A | A | A | tenant_applications | SELECT_OWN / INSERT_OWN | denied (por diseño) | PASS |
| A | A | B | tenant_applications | SELECT (incl. por token) / INSERT / UPDATE status=approved / DELETE | denied | PASS |
| anon | — | B | tenant_applications | SELECT por token / SELECT todas / INSERT intake / UPDATE por token | denied | PASS |
| A | A | B | org_members | autoalta como pm_owner / mover su membresía / ver miembros | denied | PASS |
| A | A | — | platform_admins | INSERT_SELF / reclamar fila existente | denied | PASS |
| A | A | B | organizations | UPDATE settings / DELETE | allowed | XFAIL H1 |
| A | A | B | property_owners | UPDATE_MOVE vía user_id propio | allowed | XFAIL H7 |
| A | A | B | rpc:user_org_ids | CALL_WITH_OTHER_UID | allowed | XFAIL H6 |

**`tenant_applications` está denegado por diseño.** Tras `20261001020000` no hay policy para anon ni para authenticated. El navegador no toca la tabla: `/apply/[token]/page.tsx:30-37` e `/api/intake` usan service-role con `.eq('token')`, y `/api/applications` usa service-role con `.eq('org_id', auth.orgId)`. Por eso «A lee lo suyo» directo en la base es *denied*. Es lo correcto; el aislamiento de ese flujo vive en el código de servidor.

La salida completa (2 305 filas: actor, org, operación, resultado, detalle) está en el artefacto de CI `baw1-rls-aislamiento` (`1-cadena-actual/rls-results.csv`) y en el resumen del job.

## 3 · Huecos encontrados

Cada hueco tiene un `gap_id` en `tests/rls/expected-failures.sql`. Para reproducir:

- Hazlo sobre la base efímera con la fixture cargada (`bash tests/rls/run.sh`).
- `<A>` = `0000b1a1-0000-4000-8000-0000000000a1` (usuario A); `<C>` = `…c1`.
- `<ORG_A>` = `0000b1a1-0000-4000-8000-00000000000a`; `<ORG_B>` = `…0b`.

```sql
-- prefijo común (sustituye <USR>)
BEGIN;
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"<USR>","role":"authenticated"}', true);
-- … sentencia …
ROLLBACK;
```

### H1 · `organizations` sin RLS en la cadena de migraciones — alta en entornos nuevos

- **Qué pasa:** `supabase/ci/bootstrap.sql:18` crea la tabla sin `ENABLE ROW LEVEL SECURITY` y ninguna migración lo habilita. Las policies `organizations_select` y `organizations_update` (`20260429203827`) existen pero no aplican. Además anon y authenticated tienen ALL por los GRANT default.
- **Reproducción:**
  - como anon: `SELECT count(*) FROM organizations` → todas;
  - como `<A>`: `UPDATE organizations SET settings='{"conserje_pin":"0000"}' WHERE id='<ORG_B>'` → 1 fila;
  - `DELETE … WHERE id='<ORG_B>'` pasa RLS y borra en cascada; solo lo frena la FK `reservations_organization_id_fkey`.
- **¿Prod?** `20260429203827_rls_hotfix_s9.sql:2` afirma que prod tenía RLS habilitado. **No se consultó prod** (regla del carril). La verificación de solo lectura está en el PRE-FLIGHT de la propuesta.
  - Ojo: el kiosco conserje (`[orgSlug]/conserje/page.tsx:713-717`) resuelve la org por slug con el cliente anon. Si prod tiene RLS, ese paso ya devuelve vacío para un dispositivo sin sesión; si no lo tiene, habilitarlo lo rompería. Hay que decidirlo antes de adoptar H1.
- **Casos:** CORE ×6, CROSS ×16, ANON ×3, GLOBAL ×2, EX DELETE ×1 (28).
- **Arreglo:** propuesta §H1 (`ALTER TABLE … ENABLE ROW LEVEL SECURITY`; en prod sería no-op si ya está habilitado).

### H2 · `escalation_rules` y `unit_prices` sin RLS en la cadena — baja

- **Qué pasa:** `20261001010000` les quitó `allow_all` pero no habilita RLS (en el repo solo existen como stubs del bootstrap). authenticated conserva SELECT/INSERT/UPDATE/DELETE.
- **Reproducción:** como `<A>`: `SELECT count(*) FROM unit_prices` → filas; `INSERT INTO unit_prices DEFAULT VALUES` → 1 fila.
- **Impacto:** ninguna de las dos tiene lectores en `src/`. En prod se desconoce su estado de RLS; ver el PRE-FLIGHT.
- **Arreglo:** propuesta §H2.

### H3 · `media_assets` / `unit_spaces`: la columna `org_id` no se valida — media

- **Policies:** `media_assets_insert/update` y `unit_spaces_insert/update` (`20261001010000`). Solo exigen que la **unidad** sea de una org del usuario.
- **Reproducción:** como `<A>`:
  - `INSERT INTO media_assets (unit_id, org_id) VALUES ('<unidad de A>', '<ORG_B>')` → 1 fila;
  - `UPDATE media_assets SET org_id='<ORG_B>' WHERE id='<media de A>'` → 1 fila.
- **Impacto:** A escribe filas etiquetadas como de B. Hoy nadie lee estas tablas por `org_id` (la vista pública y la UI filtran por unidad), pero el dato miente y cualquier lector futuro por org heredaría la fuga.
- **Arreglo:** propuesta §H3. Exige `org_id IS NULL OR org_id = units.org_id`; el navegador ya escribe `org_id = unit.org_id` (`units/[id]/media/page.tsx:68-70,116-118`).

### H4 · Un miembro desactivado conserva acceso — alta

- **Causa:** muchas policies consultan `org_members` directamente, sin `is_active`. `user_org_ids()` y `user_is_org_admin()` sí lo filtran. La UI permite desactivar miembros (`settings/page.tsx:336`, botón Activo/Inactivo), pero la base no les retira el acceso.
- **Tablas afectadas (28):**
  - SELECT, INSERT, UPDATE y DELETE: `ancillary_assets`, `ancillary_charges`, `buildings`, `contracts`, `crm_contacts`, `crm_opportunities`, `engagements`, `incidents`, `occupants`, `owner_invites`, `ownership_stakes`, `payment_receipts`, `payments`, `property_owners`, `service_rates`, `stay_occupants`, `unit_blocks`, `unit_rate_overrides`, `units`, `agent_conversations`;
  - parcial: `agent_runs` (SELECT, INSERT, UPDATE), `agent_actions` (SELECT, INSERT), `organizations` (SELECT, UPDATE: ve `settings` con `conserje_pin`), `agent_approvals`, `agent_interactions`, `agent_policies`, `idempotency_keys` (SELECT).
- **Reproducción:** con `<C>`: `SELECT count(*) FROM payments WHERE org_id='<ORG_B>'` → filas; `UPDATE units SET … WHERE org_id='<ORG_B>'` → filas.
- **Arreglo (no es pequeño):** reescribir unas 60 policies para usar `user_org_ids(auth.uid())`, o un helper `user_org_ids_with_role(uid, roles[])` con `is_active`, en una migración dedicada con su propia prueba (esta suite ya la cubre: los 91 XFAIL de EX pasarían a XPASS). Una policy RESTRICTIVE genérica no sirve: rompería las ramas de propietario (`property_owners.user_id`, `owner_statements_select_owner`) y de platform admin.

### H5 · Una fila propia puede apuntar a padres de otra org — alta para disponibilidad

- **Causa:** las FKs no pasan por RLS y las policies validan solo el `org_id` de la fila, no el de su unidad, contrato, edificio, etc.
- **Tablas afectadas (20):** `agent_actions`, `agent_runs`, `ancillary_assets`, `ancillary_charges`, `contracts`, `crm_opportunities`, `engagements`, `expenses`, `incidents`, `owner_invites`, `ownership_stakes`, `payment_ledger`, `payment_receipts`, `payments`, `reservations`, `service_rates`, `stay_occupants`, `unit_blocks`, `unit_rate_overrides`, `units`.
- **Reproducción probada:**

  ```sql
  -- como <A>
  INSERT INTO reservations (organization_id, unit_id, guest_name, check_in, check_out, mode, price_per_night, total_price)
  VALUES ('<ORG_A>', '<unidad de B>', 'x', '2032-03-01', '2032-03-05', 'full', 1, 4);   -- 1 fila, status por defecto 'confirmed'
  -- como postgres:
  SELECT fn_unit_is_available('<unidad de B>', '2032-03-01', '2032-03-05');           -- antes true, después false
  ```

- **Impacto:**
  - El checkout público de B deja de vender esas noches.
  - El EXCLUDE `no_overlap_per_unit` impide a B confirmar su propia reserva en esas fechas.
  - Lo mismo con `unit_blocks` y `unit_rate_overrides`.
  - Los ids de unidad de edificios publicados son públicos (`v_public_units.id`).
  - El riel de agentes ya valida esto en código (`src/lib/agents/v1/org-refs.ts`, BAW-26); el navegador con anon key + sesión no pasa por ahí.
- **Arreglo (no es pequeño):** triggers o FKs compuestas `(unit_id, org_id) → units(id, org_id)` por tabla. Prioridad: `reservations`, `unit_blocks`, `unit_rate_overrides`, `reservation_holds` y `contracts`.

### H6 · RPC `user_org_ids(uid)` revela las orgs de otro usuario — baja

- **Qué pasa:** es `SECURITY DEFINER` y authenticated tiene EXECUTE (lo necesitan las policies).
- **Reproducción:** como `<A>`: `SELECT * FROM user_org_ids('<uid de B>')` → la org de B.
- **Impacto:** requiere conocer el UUID del otro usuario; filtra ids, no datos.
- **Arreglo:** follow-up. Ignorar el parámetro salvo que sea `auth.uid()` o el rol sea service_role, verificando que ningún caller de servidor pase otro uid.

### H7 · `property_owners`: mover un propietario a otra org — media

- **Policy:** `property_owners_update`. Tiene USING `(org_id IN pm-orgs) OR user_id = auth.uid()` y **no tiene WITH CHECK**, así que Postgres reutiliza el USING como check y la fila nueva pasa por la rama `user_id`.
- **Reproducción:** como `<A>`: `UPDATE property_owners SET user_id='<A>', org_id='<ORG_B>' WHERE id='<propietario de A>'` → 1 fila.
- **Impacto:**
  - B ve un propietario fantasma que A sigue controlando.
  - Si B lo liga a participaciones o liquidaciones, A las lee por las ramas de propietario (`ownership_stakes_select`, `owner_statements_select_owner`).
  - Un propietario con portal puede hacer lo mismo con su propia fila.
- **Arreglo:** propuesta §H7. Un trigger que, para clientes authenticated, solo permite cambiar `org_id` hacia una org donde el usuario es PM activo. No se puede expresar en una policy sin recursión.

## 4 · Propuesta 20261129030000

[`BAW-1-20261129030000_rls_aislamiento_propuesta.sql`](BAW-1-20261129030000_rls_aislamiento_propuesta.sql) cierra H1, H2, H3 y H7.

- **Evidencia:** en cada corrida de CI, el paso «cadena + propuesta» aplica el archivo en la base efímera y vuelve a correr la suite. Resultado:
  - H1, H2, H3 y H7 pasan (los XFAIL bajan de 219 a 163; los 56 casos cerrados quedan PASS);
  - los **415 resultados positivos** (lo que cada actor sí puede hacer en su org) son idénticos a los de la cadena actual;
  - no aparece ningún FAIL nuevo.
- **Para adoptarla:** sigue los pasos de su cabecera (PRE-FLIGHT de solo lectura en prod, `git mv` a `supabase/migrations/`, quitar los XFAIL H1/H2/H3/H7 y agregar el sha256 al manifiesto). Requiere el OK de Fran (CLAUDE.md §1.4).

## 5 · Observaciones que no son huecos de aislamiento

- **`agent_credentials`:** sus policies solo aceptan los roles legacy `owner`/`admin`. Un `pm_owner` no ve las credenciales de su propia org por RLS (la UI usa service-role). Es un tema funcional del issue #23. Por esto la suite incluye a A2/B2: sin ellos, el aislamiento de esa tabla quedaría probado en vacío. Con A2/B2 sí se prueba, y aísla.
- **`incidents_org_isolation` (ALL, sin roles):** se suma de forma permisiva a `incidents_insert/update/delete`, así que un `pm_viewer` puede borrar incidencias de su org. Es escalamiento dentro del mismo tenant, no entre tenants.
- **`whatsapp_notifications`, `connector_*`, `invoices`, `owner_statements`, `owner_payouts`, etc.:** solo lectura, o denegación total, para authenticated. Aíslan.
- **Storage (fuera de alcance):** `api/intake/upload/route.ts` sube documentos de aplicantes (INE) al bucket `tenant-docs` y guarda `getPublicUrl()`. Ninguna migración crea ese bucket. Si en prod es público, los documentos son accesibles por URL. Hay que verificarlo en el dashboard (solo lectura).
- **Fidelidad de CI:** el bootstrap reproduce el esquema previo al repo, no prod. Todo lo de arriba es verdad **de la cadena de migraciones**. H1 y H2 dependen de lo que prod tenga fuera del repo; los demás son definiciones de policy que el repo aplica igual en prod.
