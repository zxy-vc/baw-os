# BAW-1 · Prueba V4 de aislamiento RLS con dos orgs (2026-11-29)

> Carril B-L · Entrega 1 «Lo que BaW OS dice del 809 es verdad».
> Prueba: `tests/rls/` · CI: job `db-reset` en `.github/workflows/migrations.yml` · Artefacto: `baw1-rls-aislamiento`.
> Propuesta de arreglo: [`BAW-1-20261129030000_rls_aislamiento_propuesta.sql`](BAW-1-20261129030000_rls_aislamiento_propuesta.sql). **No es migración** y no se ha aplicado en ninguna parte salvo la base efímera de CI.

## 0 · Resumen

1. **Tablas cubiertas: 51, todas las que tienen datos de tenant.** Son 48 tablas con `org_id`/`organization_id`, más `organizations` y 2 tablas por usuario, generadas desde el catálogo.
   - El descubrimiento también incluye cualquier columna con FK a `organizations`, aunque no se llame `org_id`, y tablas cuyo alcance se hereda por FK a otra tabla tenant; hoy no hay ninguna de estas.
   - Además se cubren las 8 tablas sin tenant, las 4 vistas expuestas y las RPC `SECURITY DEFINER` ejecutables por clientes.
   - Total: **2 868 casos por corrida**.
2. **El aislamiento de lectura entre miembros activos funciona.** Un usuario de la org A no ve ni una fila de la org B en ninguna de las 50 tablas con RLS, y viceversa. La excepción es `organizations`, que no tiene RLS en la cadena (H1). Vale con `pm_owner` y con el rol legacy `owner`. `tasks` (incluido housekeeping) y `tenant_applications` (incluido `/apply/<token>` como anon) están aislados en todas las operaciones.
3. **Huecos reales: 8 (H1–H8). Ninguno se parchó en silencio.** Quedan como 511 fallos esperados documentados (`XFAIL`), cada uno fijado a un caso exacto. Los más graves:
   - **H4:** un miembro desactivado conserva acceso en 28 tablas. Un ex-admin legacy puede incluso **crear credenciales de agente** para la org que lo desactivó.
   - **H5:** una org puede escribir o re-apuntar filas hacia unidades, contratos, espacios, etc. de otra en 23 tablas. Probado: bloquea la disponibilidad pública de la unidad ajena.
   - **H1:** `organizations` queda sin RLS en cualquier base reconstruida desde el repo.
4. **La propuesta `20261129030000` cierra H1, H2, H3, H7 y H8** (68 casos), sin cambiar ninguno de los otros 428 resultados positivos o informativos. Hay **un cambio aceptado y declarado**: el kiosco conserje sin sesión, si prod hoy no tiene RLS en `organizations`. H4, H5 y H6 no son pequeños y quedan como follow-up.
5. **Qué falta para cerrar BAW-1:**
   - el OK de Fran a este PR;
   - el PRE-FLIGHT de solo lectura de la propuesta en prod, más la decisión del kiosco;
   - abrir issues para H4, H5, H6 y H9 (hallazgo de código, §3);
   - el V4 manual en prod de `20261001020000` (abrir `/apply/<token>`, crear tareas): esta prueba no lo sustituye.

## 1 · Método

- **Base de datos:** la misma del job `db-reset`. Postgres local de Supabase CLI 2.119.0, reconstruido con `supabase/ci/bootstrap.sql` y las 76 migraciones. Antes de la fixture tiene 0 organizaciones; `run.sh` aborta si encuentra otras.
- **Fixture sintética:**
  - orgs A y B, con UUIDs `0000b1a1-…` y emails `@example.test`;
  - una fila por tabla y por org, sembrada por un generador genérico que lee tipos, enums, CHECK y FKs del catálogo y siembra en orden topológico;
  - para las vistas públicas se publican el edificio y la unidad de B, con una foto pública y otra interna.
- **Actores** (todos con `SET LOCAL ROLE` + `request.jwt.claims`):

  | actor | quién es |
  |---|---|
  | **A**, **B** | `pm_owner` de su org |
  | **A2**, **B2** | rol legacy `owner`; las policies de agentes solo listan roles legacy |
  | **C**, **C2** | ex-miembros de B (`is_active=false`), con `pm_owner` y `owner` legacy |
  | **O** | propietario con portal, sin membresía |
  | **anon** | sin sesión |
  | **server** | `service_role`, **solo** en dos controles del flujo de servidor de `/apply/<token>`; nunca como actor de aislamiento |

- **Anti falso verde:**
  - Un INSERT negativo solo cuenta si su control como postgres funciona.
  - En DML, un error de integridad posterior a RLS cuenta como «permitido».
  - Un `42501` con privilegios parciales de columna cuenta como `ERROR` (no concluyente). Hay chequeos GLOBAL de grants por columna en tablas y vistas.
  - Una sonda INFO que da error también es `ERROR`.
  - Cada sonda corre en una subtransacción revertida.
  - Ningún actor puede ser platform admin.
  - Las exenciones son por caso exacto; un XPASS rompe CI.
- **Prueba de mutación** (detalle en `tests/rls/README.md`). La suite se pone roja con:
  - un `allow_all`, RLS apagado o una policy con fuga;
  - una tabla nueva sin RLS, también si solo hereda la org por `unit_id` o la referencia con otro nombre (`workspace_id`);
  - una vista *definer* con SELECT solo por columna;
  - `service_role` sin acceso a la proyección de `/apply` o sin EXECUTE en sus RPC;
  - una tabla con fuga oculta tras grants por columna;
  - una vista pública sin su filtro de visibilidad;
  - una regresión de otro actor en una tabla que ya tiene XFAIL;
  - una RPC `SECURITY DEFINER` nueva.
- **Contraprueba:** una tabla con FK compuesta `(unit_id, org_id)` correcta queda **verde y sin ERROR**; sus cruces cuentan como denegados por constraint.

## 2 · Evidencia del recorrido mínimo (A → org B; B → org A es simétrico)

| actor | su org | org objetivo | tabla | operación | resultado | status |
|---|---|---|---|---|---|---|
| A | A | — | (sesión) | IMPERSONATION (`auth.uid()` = sub, sin BYPASSRLS) | allowed | PASS |
| A | A | A | tasks | INSERT_OWN (tasks/page / housekeeping) | allowed | PASS |
| A | A | A | tasks | SELECT_OWN (tasks/page / housekeeping) | allowed | PASS |
| A | A | A | tasks | UPDATE_OWN (moveTask) / DELETE_OWN | allowed | PASS |
| A | A | B | tasks | SELECT_OTHER (lista sin filtro / housekeeping de hoy) | denied | PASS |
| A | A | B | tasks | INSERT_OTHER (org_id ajeno / housekeeping ajeno) | denied | PASS |
| A | A | — | tasks | INSERT_NULL_ORG (bug previo a #163) | denied | PASS |
| A | A | B | tasks | UPDATE_OTHER / DELETE_OTHER / UPDATE_MOVE | denied | PASS |
| A | A | A | tenant_applications | SELECT_OWN / INSERT_OWN | denied (por diseño) | PASS |
| A | A | B | tenant_applications | SELECT (incl. por token) / INSERT / UPDATE status=approved / DELETE | denied | PASS |
| anon | — | B | tenant_applications | SELECT por token / SELECT todas / INSERT intake / UPDATE por token | denied | PASS |
| server | — | B | tenant_applications | CONTROL: proyección real de la página con token válido (exactamente esa fila) / token inválido | 1 / 0 | PASS |
| server | — | B | rpc:touch_agent_credential / fn_unit_is_available | CONTROL: el servidor conserva EXECUTE (y registra last_used_at) | allowed | PASS |
| A | A | B | org_members | autoalta como pm_owner / mover su membresía / ver miembros | denied | PASS |
| A | A | — | platform_admins | INSERT_SELF / reclamar fila existente | denied | PASS |
| O | — | A | property_owners | ver / editar su propia fila (portal) | allowed | PASS |
| A | A | B | organizations | UPDATE settings / DELETE | allowed | XFAIL H1 |
| A, O | — | B | property_owners | mover un propietario a otra org | allowed | XFAIL H7 |
| A | A | B | rpc:expire_pending_approvals / purge_expired_idempotency / touch_agent_credential | efecto sobre filas de B | allowed | XFAIL H8 |
| A, anon | — | B | rpc:user_org_ids / user_is_org_admin | con el uid de B | allowed | XFAIL H6 |

**`tenant_applications` está denegado por diseño.** Tras `20261001020000` no hay policy para anon ni para authenticated. `/apply/[token]/page.tsx:30-37` e `/api/intake` usan service-role con `.eq('token')`; `/api/applications` usa service-role con `.eq('org_id', auth.orgId)`.

**Lo que esta prueba no cubre del flujo `/apply/<token>`:** el recorrido HTTP completo (Next + PostgREST + GoTrue). El job solo levanta Postgres; los controles `server` cubren la query de servidor con su proyección real.

La salida completa (actor, org, operación, resultado, detalle) está en el artefacto `baw1-rls-aislamiento` (`1-cadena-actual/rls-results.csv`) y en el resumen del job.

## 3 · Huecos encontrados

Cada hueco tiene su `gap_id` en `tests/rls/expected-failures.sql`, con una fila por caso exacto. Para reproducir:

- Hazlo sobre la base efímera con la fixture cargada (`bash tests/rls/run.sh`).
- `<A>` = `0000b1a1-0000-4000-8000-0000000000a1`; `<C2>` = `…c2`.
- `<ORG_A>` = `0000b1a1-0000-4000-8000-00000000000a`; `<ORG_B>` = `…0b`.

```sql
BEGIN;
SET LOCAL ROLE authenticated;   -- o anon
SELECT set_config('request.jwt.claims', '{"sub":"<USR>","role":"authenticated"}', true);
-- … sentencia …
ROLLBACK;
```

### H1 · `organizations` sin RLS en la cadena de migraciones — alta en entornos nuevos (30 casos)

- **Qué pasa:** `supabase/ci/bootstrap.sql:18` crea la tabla sin `ENABLE ROW LEVEL SECURITY` y ninguna migración lo habilita. Las policies `organizations_select` y `organizations_update` (`20260429203827`) existen pero no aplican. anon y authenticated tienen ALL por los GRANT default.
- **Reproducción:**
  - como anon: `SELECT count(*) FROM organizations` → todas;
  - como `<A>`: `UPDATE organizations SET settings='{"conserje_pin":"0000"}' WHERE id='<ORG_B>'` → 1 fila;
  - un DELETE pasa RLS; solo lo frena la FK de `reservations`.
- **¿Prod?** `20260429203827_rls_hotfix_s9.sql:2` dice que prod la tenía habilitada. No se consultó prod; la verificación de solo lectura está en el PRE-FLIGHT de la propuesta.
- **Tensión con el kiosco:** `[orgSlug]/conserje/page.tsx:713-717` resuelve la org por slug como anon. La sonda `KIOSK_SLUG_LOOKUP` lo documenta. Con la propuesta cambia de `allowed` a `denied`, y por eso la propuesta lo declara como cambio aceptado que requiere decisión.
- **Arreglo:** propuesta §H1.

### H2 · `escalation_rules` / `unit_prices` sin RLS en la cadena — baja (10 casos)

- **Qué pasa:** `20261001010000` les quitó `allow_all` sin habilitar RLS. authenticated lee, inserta, actualiza y borra.
- **Impacto:** no hay lectores en `src/`.
- **Arreglo:** propuesta §H2.

### H3 · `media_assets` / `unit_spaces`: la columna `org_id` no se valida — media (16 casos)

- **Policies:** `*_insert/update` de `20261001010000` solo exigen que la **unidad** sea de una org del usuario.
- **Reproducción:** como `<A>`: `UPDATE media_assets SET org_id='<ORG_B>' WHERE id='<media de A>'` → 1 fila.
- **Impacto:** hoy nadie lee estas tablas por `org_id`, pero el dato miente.
- **Arreglo:** propuesta §H3. Exige `org_id IS NULL OR org_id = units.org_id`; el navegador ya escribe así (`units/[id]/media/page.tsx:68-70,116-118`).

### H4 · Un miembro desactivado conserva acceso — alta (163 casos, 28 tablas)

- **Causa:** muchas policies consultan `org_members` sin `is_active`; `user_org_ids()` y `user_is_org_admin()` sí lo filtran. La UI desactiva miembros (`settings/page.tsx:336`), pero la base no les retira el acceso.
- **Con C (`pm_owner` desactivado):** lectura, alta, edición y borrado en `units`, `buildings`, `contracts`, `payments`, `payment_receipts`, `occupants`, `incidents`, `property_owners`, `ownership_stakes`, `owner_invites`, `crm_*`, `engagements`, `ancillary_*`, `service_rates`, `stay_occupants`, `unit_blocks`, `unit_rate_overrides` y `agent_conversations`. También lee `organizations`, incluidos sus `settings` con `conserje_pin`.
- **Con C2 (`owner` legacy desactivado), además:**
  - `agent_credentials`: SELECT, INSERT y UPDATE. Puede **dar de alta credenciales de agente para B**, con el `api_key_hash` que elija y sin pasar por `ISSUABLE_SCOPES`;
  - `agent_policies`: CRUD completo;
  - `agent_approvals`: SELECT y UPDATE.
- **Reproducción:** con `<C2>`: `INSERT INTO agent_credentials (org_id, agent_id, label, api_key_hash, api_key_prefix) VALUES ('<ORG_B>', 'baw', 'x', 'x', 'x')` → 1 fila.
- **Arreglo (no es pequeño):** reescribir unas 60 policies sobre helpers que filtren `is_active` (`user_org_ids` o un `user_org_ids_with_role(uid, roles[])`), en una migración dedicada; esta suite la valida.
  - Una policy RESTRICTIVE genérica no sirve: rompería las ramas de propietario y de platform admin.
  - Mientras tanto, mitigación operativa: borrar la membresía en vez de desactivarla.
  - Relacionado (mismo tenant, fuera de BAW-1): un `owner` legacy **activo** también puede insertar credenciales directo por PostgREST, sin `ISSUABLE_SCOPES` (#173).

### H5 · Fila propia que apunta a padres de otra org — alta para disponibilidad (272 casos, 23 tablas)

- **Causa:** las FKs no pasan por RLS y las policies validan solo el `org_id` de la fila.
- **Método:** se prueba cada columna padre por separado, para que una FK correcta no oculte otra.
- **Alta nueva (22 tablas):** `agent_actions`, `agent_runs`, `ancillary_assets`, `ancillary_charges`, `contracts`, `crm_opportunities`, `engagements`, `expenses`, `incidents`, `media_assets` (`unit_space_id`), `owner_invites`, `ownership_stakes`, `payment_ledger`, `payment_receipts`, `payments`, `reservations`, `service_rates`, `stay_occupants`, `unit_blocks`, `unit_rate_overrides`, `unit_spaces` (`cover_asset_id`) y `units`.
- **Re-apuntar una fila existente con UPDATE (21 tablas):** las mismas menos `agent_actions` y `payment_ledger`, más `agent_approvals`.
- **Detalle por columna:** en `rls_test.results` (`INSERT_OWN_SCOPE_OTHER_PARENT:<col>`, `UPDATE_REPARENT_TO_OTHER:<col>`).
- **Reproducción probada:**

  ```sql
  -- como <A>
  INSERT INTO reservations (organization_id, unit_id, guest_name, check_in, check_out, mode, price_per_night, total_price)
  VALUES ('<ORG_A>', '<unidad de B>', 'x', '2032-03-01', '2032-03-05', 'full', 1, 4);   -- 1 fila; status por defecto 'confirmed'
  -- como postgres:
  SELECT fn_unit_is_available('<unidad de B>', '2032-03-01', '2032-03-05');           -- antes true, después false
  ```

- **Impacto:**
  - El checkout público de B deja de vender esas noches, y el EXCLUDE `no_overlap_per_unit` le impide confirmar su propia reserva.
  - Lo mismo con `unit_blocks` y `unit_rate_overrides`.
  - Los ids de unidades publicadas son públicos (`v_public_units.id`).
  - El riel de agentes ya valida esto en código (`src/lib/agents/v1/org-refs.ts`); el navegador no.
- **Arreglo (no es pequeño):** FKs compuestas `(unit_id, org_id) → units(id, org_id)` o triggers. La suite ya acepta ese arreglo, verificado con una FK compuesta sintética: si una constraint rechaza la referencia cruzada (o la fila mixta de CROSS) incluso para postgres, y la forma coherente sí entra, cuenta como `denied`. Prioridad: `reservations`, `unit_blocks`, `unit_rate_overrides`, `reservation_holds` y `contracts`.

### H6 · RPC `user_org_ids(uid)` / `user_is_org_admin(uid, org)` — baja (8 casos)

- **Qué pasa:** son `SECURITY DEFINER` y las ejecutan authenticated **y anon**.
- **Reproducción:** como anon: `SELECT * FROM user_org_ids('<uid de B>')` → la org de B; `user_is_org_admin('<uid B>', '<ORG_B>')` → true.
- **Impacto:** requiere conocer el UUID del otro usuario; filtra ids y rol, no datos.
- **Arreglo:** follow-up. `REVOKE EXECUTE … FROM anon` es trivial, pero hay que confirmar que ninguna policy aplicable a anon las usa. Para authenticated: ignorar el parámetro salvo que sea `auth.uid()`.

### H7 · `property_owners`: mover un propietario a otra org — media (3 casos)

- **Policy:** `property_owners_update`. No tiene WITH CHECK y su USING incluye `OR user_id = auth.uid()`, así que Postgres reutiliza el USING como check.
- **Quién puede:**
  - un PM de A, en una sola sentencia: `SET user_id = <él>, org_id = <ORG_B>`;
  - un propietario con portal (O), con su propia fila: `SET org_id = <ORG_B>`.
- **Impacto:** B ve un propietario fantasma que otro controla. Lo que B ligue a él (participaciones, liquidaciones) se lee por las ramas de propietario.
- **Arreglo:** propuesta §H7. Un trigger que solo permite cambiar `org_id` hacia una org donde el usuario es PM activo. La edición legítima de su propia fila por el propietario (`OWNER_UPDATE_OWN_PHONE`) sigue igual: CI lo compara.

### H8 · RPC internas ejecutables por authenticated — media (9 casos)

- **Qué pasa:** `20260503133055_v1_security_hardening.sql:18-26` quiso dejar «solo service_role» a `expire_pending_approvals()`, `purge_expired_idempotency()` y `touch_agent_credential(uuid)`, pero solo revocó a anon y public. authenticated conserva EXECUTE.
- **Reproducción:** como `<A>`, con una aprobación vencida de B: `SELECT expire_pending_approvals()` → 1; la expira.
- **Impacto:** escriben sin filtro de org: expiran aprobaciones, borran llaves de idempotencia y tocan credenciales de cualquier org.
- **Arreglo:** propuesta §H8 (`REVOKE … FROM authenticated`). Único caller: `src/lib/agents/auth.ts:198,297`, con service-role.

### H9 · Hallazgo de código (no RLS, sin caso en la suite) — media

- **Qué pasa:** `POST /api/applications` (`src/app/api/applications/route.ts:39-48`) inserta con service-role el `unit_id` del body sin validar que la unidad sea de `auth.orgId`.
- **Impacto:** un miembro de A crea solicitudes ligadas a unidades de B. Es el mismo patrón que H5, pero en código de servidor.
- **Arreglo:** follow-up en código, validando como `src/lib/agents/v1/org-refs.ts`.

## 4 · Propuesta 20261129030000

[`BAW-1-20261129030000_rls_aislamiento_propuesta.sql`](BAW-1-20261129030000_rls_aislamiento_propuesta.sql) cierra H1, H2, H3, H7 y H8.

- **Evidencia:** en cada corrida de CI, el paso «cadena + propuesta» aplica el archivo en la base efímera y vuelve a correr la suite. Resultado:
  - los 68 casos de esos huecos pasan (los XFAIL bajan de 511 a 443);
  - de los 429 resultados positivos o informativos, 428 son idénticos a la cadena actual;
  - el único que cambia es el kiosco, declarado en la cabecera con su transición exacta (`rls-test-accepts-change: …|allowed->denied`). Un cambio no declarado, con otra transición, o declarado que no ocurre, pone CI en rojo;
  - no aparece ningún FAIL nuevo.
- **Alcance de la afirmación:** cubre los flujos que la suite ejecuta: positivos genéricos por tabla, `tasks`, propietario con portal y kiosco. No cubre flujos HTTP ni de servicio.
- **Para adoptarla:** sigue los pasos de su cabecera (PRE-FLIGHT de solo lectura, decisión del kiosco, `git mv` a `supabase/migrations/`, quitar los XFAIL H1/H2/H3/H7/H8 y agregar el sha256). Requiere el OK de Fran (CLAUDE.md §1.4).

## 5 · Observaciones que no son huecos de aislamiento

- **`agent_credentials`:** sus policies solo aceptan los roles legacy `owner`/`admin`, así que un `pm_owner` no ve las credenciales de su propia org por RLS. Es funcional, del issue #23. Por eso la suite incluye a A2/B2 y C2.
- **`incidents_org_isolation` (ALL):** anula las restricciones por rol de `incidents_*` dentro del mismo tenant.
- **Storage (fuera de alcance):** `api/intake/upload/route.ts` guarda `getPublicUrl()` de documentos de aplicantes (INE) en el bucket `tenant-docs`, que ninguna migración crea. Si es público, los documentos son accesibles por URL. Hay que verificarlo en el dashboard.
- **Fidelidad de CI:** el bootstrap reproduce el esquema previo al repo, no prod. H1 y H2 dependen del estado de prod fuera del repo; los demás huecos son definiciones de policy o de grants que el repo aplica igual en prod.
