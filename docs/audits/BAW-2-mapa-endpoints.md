# BAW-2 · Mapa de endpoints legacy (issue #72)

**Fecha:** 2026-11-29 · **Base:** `origin/main` en `dbdd2d4` · **PR:** «BAW-2: endpoints legacy resuelven la org por request (#72)»

**Estado:** los 9 grupos están migrados en este PR y el cache global se eliminó. No queda ningún uso de `getOrgId()`, `getOrgIdAsync()` ni `setActiveOrgId()` en `src/` (lo comprueba `tests/org-scope/legacy/integration-auth.test.ts`).

Este mapa responde una pregunta por endpoint: **quién lo llama de verdad**. De eso sale qué resolver de org le toca. La cifra del issue (26 endpoints con `validateApiKey()` + `getOrgId()`) es una lista de inspección, no 26 vulnerabilidades demostradas.

## 1. Qué estaba mal

`getOrgId()` (`src/lib/api-auth.ts`) devolvía la última org cacheada en memoria del proceso (TTL 60 s) o `BAW_FALLBACK_ORG_ID`. El cache lo calentaban `getOrgIdAsync()` (la org más antigua) y `setActiveOrgId()` (el onboarding). La llave `BAWOS_API_KEY` es global: no identifica tenant.

Consecuencia: la org de un request dependía de qué había pasado antes en ese proceso, no de quién llamaba. Con un solo tenant el riesgo era bajo. Con dos o más, un request podía leer o escribir en la org de otro.

## 2. Cómo se buscó quién llama a cada endpoint

1. `fetch(` a cada ruta en `src/` (UI y componentes), incluidas plantillas (`` `/api/x/${id}` ``).
2. Referencias en `docs/`, `scripts/`, `tests/`, `.github/` y `vercel.json` (crons).
3. Las rutas que usan agentes: `/api/v1/*` y `/api/mcp` (credenciales `sk_live_…` por agente y org; no usan estos endpoints).

Resultado:

- **La UI casi no usa estos endpoints.** Lee y escribe con el cliente de Supabase del navegador (RLS). De los métodos que este PR migra, la UI con sesión solo llama a 5 (`unread-count`, los `DELETE` de `gastos` y `ancillary-charges`, `whatsapp/notify` y el sondeo a `whatsapp/send`), más `onboarding`, que ya era de sesión.
- **Otros métodos de estas mismas rutas ya eran de sesión** antes de este PR y la UI sí los usa: los `DELETE` de `incidents` y `ancillary-assets` (#166) y `applications` (ver «Ya migrados» en la sección 4).
- **Ningún cron los llama.** Los 4 crons de `vercel.json` son `/api/cron/*` con `CRON_SECRET`.
- **El resto es integración pura**: la «Tier 2 Agent Interface» documentada en `/api-docs`, con `x-api-key`. En el repo no hay ningún caller. Si existe alguno, vive fuera (scripts o agentes antiguos). Los agentes actuales (Alicia, Hugo, Grok Bot) usan `/api/v1` y `/api/mcp`.

## 3. Los dos resolvers

| Quién llama | Resolver | Dónde |
|---|---|---|
| UI con sesión | La org activa del usuario según su membresía **activa**: `resolveOrgId()`, o `requireMemberCaller()` / `requireAdminCaller()` cuando además importa el rol. | `src/lib/org-context.ts`, `src/lib/admin-auth.ts` |
| Integración sin sesión | `x-api-key` válida **y** org explícita en el request, validada contra `organizations` y contra la lista de orgs habilitadas para la llave (`BAWOS_API_KEY_ORG_IDS`). Si falta → 400. Si no está habilitada → 403. | `requireIntegrationCaller()` en `src/lib/integration-auth.ts` |
| Ambos | Llave válida → camino de integración; sin llave → sesión. | `requireSessionOrIntegrationCaller()`, `resolveOrgForRead()` |

Selectores de org para integración. Todos los que vengan deben apuntar a la misma org; uno inválido nunca se ignora en silencio:

- header `x-baw-org-id` (UUID) o `x-baw-org-slug`
- query `?org_id=` (UUID) o `?org=` (slug)
- body `org_id` (UUID) u `org_slug`

Los endpoints de **solo integración no aceptan sesión**. La UI no los llama, y abrirlos a cualquier miembro habría sido autorización nueva sobre un cliente service-role, sin las reglas por rol que hoy aplica RLS.

## 4. Mapa

Leyenda de «Resolver»: **INT** = solo integración (llave + org explícita). **SES** = solo sesión. **AMBOS** = llave + org explícita, o sesión.

### Grupo 1 · Inventario

| Endpoint | Quién lo llama | Resolver | Notas |
|---|---|---|---|
| `GET /api/health` | Integración (`/api-docs`). Sin caller en el repo. | INT | Devuelve la org resuelta y sus conteos. |
| `GET /api/units` | Integración. La UI lee `units` por Supabase. | INT | |
| `POST /api/units` | Integración. | INT | Lista blanca. `building_id` debe ser de la org. |
| `GET /api/units/[id]` | Integración. | INT | Id de otra org → 404. |
| `PATCH /api/units/[id]` | Integración. | INT | Lista blanca (antes `update(body)`). |

### Grupo 2 · Contratos y contactos

| Endpoint | Quién lo llama | Resolver | Notas |
|---|---|---|---|
| `GET /api/contracts` | Integración. | INT | Unidad y ocupante leídos dentro de la org (sin embed). |
| `POST /api/contracts` | Integración. | INT | Lista blanca. `unit_id`, `occupant_id` y `payer_occupant_id` deben ser de la org. |
| `GET /api/contracts/overdue` | Integración. | INT | |
| `GET /api/contacts` | Integración. | INT | El conteo de reservas filtra `reservations.organization_id`. |
| `POST /api/contacts` | Integración. | INT | Ya usaba campos explícitos. |
| `PATCH /api/contacts` | Integración. | INT | Lista blanca (antes `update({ ...updates })`). |

`DELETE /api/contracts` y `DELETE /api/contacts` ya estaban en sesión owner/admin desde #166; no cambian.

### Grupo 3 · Pagos y bitácora

| Endpoint | Quién lo llama | Resolver | Notas |
|---|---|---|---|
| `GET /api/payments` | Integración. | INT | Contrato, unidad y ocupante leídos dentro de la org. |
| `POST /api/payments` | Integración. | INT | `contract_id` debe ser de la org (antes insertaba un pago propio colgado de un contrato ajeno). |
| `PATCH /api/payments/[id]` | Integración. | INT | Ya tenía lista blanca. Id de otra org → 404. |
| `GET /api/ledger` | Integración. | INT | |

`POST /api/ledger` ya estaba en sesión con `finance.record_receipt` desde #166; no cambia.

### Grupo 4 · Reservas

| Endpoint | Quién lo llama | Resolver | Notas |
|---|---|---|---|
| `GET /api/reservations` | Integración. La UI usa Supabase. | INT | Columna de org: `organization_id` (ver sección 5). |
| `POST /api/reservations` | Integración. | INT | `unit_id` debe ser de la org. |
| `PATCH /api/reservations` | Integración. | INT | Lista blanca (antes `update({ ...updates })`). La unidad efectiva (la del body o la que ya tenía la reserva) debe ser de la org; si la reserva apunta a una unidad ajena responde 409 hasta que se corrija `unit_id`. En una reserva confirmada por Stripe no se pueden cambiar `payment_status` ni `amount_paid` (409, #195). |
| `PATCH /api/reservations/[id]` | Integración. | INT | Igual. |

### Grupo 5 · Operación (tareas e incidencias)

| Endpoint | Quién lo llama | Resolver | Notas |
|---|---|---|---|
| `GET /api/tasks` | Integración. | INT | |
| `POST /api/tasks` | Integración. | INT | `entity_type` / `entity_id` validados con `checkTaskEntity` (el mismo de `/api/v1`). |
| `PATCH /api/tasks/[id]` | Integración. | INT | Ya tenía lista blanca. Id de otra org → 404. |
| `GET /api/incidents` | Integración. | INT | La unidad se lee dentro de la org. |
| `POST /api/incidents` | Integración. | INT | Lista blanca. `unit_id` y `reported_by` deben ser de la org. |

`DELETE /api/incidents` ya estaba en sesión owner/admin desde #166; no cambia.

### Grupo 6 · Gastos y accesorios

| Endpoint | Quién lo llama | Resolver | Notas |
|---|---|---|---|
| `GET /api/gastos` | Integración. | INT | |
| `POST /api/gastos` | Integración. | INT | Lista blanca. `unit_id` debe ser de la org. |
| `DELETE /api/gastos` | **UI** (`src/app/gastos/page.tsx:248`) e integración. | AMBOS | Antes, con llave, usaba `getOrgIdAsync()` (la org más antigua). |
| `GET /api/ancillary-assets` | Integración. | INT | El edificio se lee dentro de la org. |
| `POST /api/ancillary-assets` | Integración. | INT | Lista blanca. `building_id` debe ser de la org. |
| `GET /api/ancillary-charges` | Integración. | INT | Contrato y activo leídos dentro de la org. |
| `POST /api/ancillary-charges` | Integración. | INT | Lista blanca. `contract_id`, `asset_id`, `building_id` y `unit_id` deben ser de la org. |
| `DELETE /api/ancillary-charges` | Integración. La UI ya no lo llama: la página termina el cargo (status `ended`). | AMBOS | **Ya no borra** (#193): id propio → 409 con la alternativa (Terminado o Inactivo), id ajeno → 404. Mismo criterio que #166 y #185. |
| `PATCH /api/ancillary-charges?id=` | **UI** (`src/lib/ancillary-charges-client.ts`, botón «Terminar») e integración. | AMBOS | Nuevo en #193: **solo da de baja** (`status` a `ended` o `inactive`); no reactiva. Miembro activo de la org activa, o llave + org explícita. La transición se condiciona al estado leído (409 si otro escritor lo cambió en medio). Sustituye a la escritura directa con el cliente de Supabase, cuya política RLS no exige membresía activa. |

`DELETE /api/ancillary-assets` ya estaba en sesión owner/admin desde #166; no cambia.

### Grupo 7 · Notificaciones y eventos

| Endpoint | Quién lo llama | Resolver | Notas |
|---|---|---|---|
| `GET /api/notifications/unread-count` | **UI**: `AppShell` y `Sidebar`, cada 30 s, vía `src/lib/unread-count.ts`. | AMBOS | Antes la UI recibía 401 siempre (no manda llave). El badge además leía `count` en la raíz de la respuesta en vez de `data.count`; corregido en #192. |
| `GET /api/notifications` | Integración. La bandeja de la UI lee `webhook_events` por Supabase (`src/app/notifications/page.tsx`). | INT | |
| `PATCH /api/notifications/[id]/read` | Integración. | INT | Id de otra org → 404. |
| `POST /api/notifications/mark-all-read` | Integración. | INT | |
| `logEvent()` (`src/lib/webhooks.ts`) | Lo llaman las rutas de arriba. | — | `orgId` pasa a ser obligatorio; ya no cae a `getOrgId()`. |

### Grupo 8 · WhatsApp y auditoría

| Endpoint | Quién lo llama | Resolver | Notas |
|---|---|---|---|
| `POST /api/whatsapp/notify` | **UI** (`src/app/whatsapp/page.tsx:102`) e integración. | AMBOS | La org solo se usa para el `audit_log`. Antes bastaba cualquier sesión, aun sin membresía; ahora exige membresía activa. |
| `POST /api/whatsapp/send` | **UI** (sondeo `HEAD` en `src/app/whatsapp/page.tsx:60`) e integración. | AMBOS (sesión owner/admin) | La org solo se usa para el `audit_log`. |
| `POST /api/notifications/whatsapp` | Integración. | INT | El ocupante ya se buscaba dentro de la org. |
| `POST /api/audit/log` | Integración. | INT | |

### Ya migrados antes de este PR (no se tocan)

Rutas de la lista del issue #72 que ya resolvían la org por sesión cuando empezó este PR.

| Endpoint | Quién lo llama | Resolver | Notas |
|---|---|---|---|
| `GET/POST /api/applications` | **UI** (`src/app/applications/page.tsx:55,84`). | SES (`requireMemberCaller`, desde `e0d1d7b`) | Resuelto en #194: el POST valida `unit_id` contra la org y las lecturas traen la unidad con su propio filtro de org (sin embed). |
| `GET/PATCH /api/applications/[id]` | **UI** (`src/app/applications/[id]/page.tsx:48,71,95`). | SES | Igual (#194). |
| `DELETE /api/contracts`, `/api/contacts`, `/api/incidents`, `/api/ancillary-assets` | **UI** (`maintenance/page.tsx:108`, `ancillary-assets/page.tsx:167`). | SES owner/admin (#166) | |
| `POST /api/ledger` | — | SES con `finance.record_receipt` (#166) | |

### Grupo 9 · Onboarding y retiro del cache global

| Punto | Quién lo llama | Resolver | Notas |
|---|---|---|---|
| `POST /api/onboarding` | **UI** (`WizardFirstRun.tsx:333`, `onboarding/bulk/page.tsx:141`). | SES (ya lo era) | Se quita `setActiveOrgId()`: ya no hay cache que calentar. |
| `getOrgId()`, `getOrgIdAsync()`, `setActiveOrgId()`, cache y `BAW_FALLBACK_ORG_ID` | — | — | Eliminados de `src/lib/api-auth.ts`. La variable `BAW_FALLBACK_ORG_ID` ya no se lee: se puede borrar del entorno. |

`src/components/WorkspaceSwitcher.tsx` aparece en el `grep` de `setActiveOrgId(`, pero es otra función: la del hook `useActiveContext` del navegador. No se toca.

## 5. `reservations.organization_id` vs `org_id`

Verificado en las migraciones: la columna real es **`organization_id`**.

- `supabase/migrations/20260329010000_reservations.sql:6` la crea como `organization_id uuid REFERENCES organizations(id)`.
- Ninguna migración agrega `org_id` a `reservations`.
- Las políticas RLS vigentes (`20261001010000_rls_close_open_policies.sql:114-127`) filtran por `organization_id`.

Las rutas de reservas y el conteo de `GET /api/contacts` ya usaban `organization_id`; se conserva.

## 6. Qué cambia para quien integra con la API key

1. **Org explícita obligatoria.** Sin `x-baw-org-id` (o equivalente) la respuesta es 400. Antes el request caía en la org cacheada.
   La org además debe estar en `BAWOS_API_KEY_ORG_IDS`; si la variable no está definida, la respuesta es 403.
2. **Campos fuera de la lista blanca → 400** que nombra el campo, en los POST de `units`, `contracts`, `incidents`, `gastos`, `ancillary-assets` y `ancillary-charges`, y en los PATCH de `units/[id]`, `contacts` y `reservations`. Las listas están en `src/lib/legacy-fields.ts`. Quedan fuera:
   - `id`, `org_id` / `organization_id`, timestamps y `archived_at`;
   - atribución de agente, estado de firma, `stripe_*`, `guest_token`, `hold_*`;
   - de la ficha pública de la unidad: bandera de publicación, tarifas, textos e imagen. **Sí se aceptan `type`, `amenities` y `building_id`**, que son inventario y que la ficha pública también muestra;
   - cuatro vínculos que estas rutas no validan: `provider_id` en gastos e incidencias, `occupant_id` en el PATCH de reservas y `engagement_id` en contratos. Si una integración los necesita, hay que agregarlos con su validación de org.
3. **Referencias de otra org → 404.** Un `unit_id`, `occupant_id`, `contract_id`, `building_id` o `asset_id` que no sea de la org se rechaza antes de escribir.
4. **Hijos de otra org → `null`.** Donde antes venía un embed (`unit`, `occupant`, `contract`, `building`, `asset`), si el hijo no es de la org llega `null`.
5. **Id inexistente o de otra org → 404** en los PATCH y en los DELETE de `gastos` y `ancillary-charges`. Antes era 500 en los PATCH, y un «deleted» falso en esos DELETE.
6. **Lecturas antes de escribir.** Cada POST y PATCH valida y lee todo lo que necesita antes de escribir. Si una de esas lecturas previas falla, responde 500 y no guarda nada; si una referencia del body tiene formato inválido (no es un UUID, cadena vacía, `0`, `false`, un objeto), responde 400 que nombra el campo. `null` y el campo ausente siguen significando «sin referencia». Una excepción: `POST /api/applications` (ruta de sesión, no legacy) sigue tratando `unit_id: ''` como «sin unidad», porque así lo manda su formulario; `0`, `false` y demás valores que no son un id sí responden 400. Después de una escritura confirmada no queda ninguna lectura que pueda devolver 500.
   **Esto no hace idempotentes los POST.** Si lo que falla es la escritura misma, o se pierde su respuesta, el resultado es desconocido: hay que conciliar antes de repetir (por ejemplo, buscar el pago por su referencia). Eso ya era así en `main`.
7. **Ediciones concurrentes → 409.** El PATCH de reservas y el de pagos solo escriben si la fila sigue apuntando a la unidad o al contrato que se leyó y validó. Si otro escritor lo cambió en medio, no se guarda nada.

## 7. Lo que este mapa NO cubre

- **La llave global sigue siendo una credencial de plataforma**, no una por tenant. Este PR le quita la ambigüedad (la org ya no depende del estado del proceso) y la ata a una lista: `BAWOS_API_KEY_ORG_IDS`. Está cerrada por defecto: sin esa variable, los endpoints de este mapa responden 403 a la llave. Dos límites: con varias orgs en la lista, quien tenga la llave elige cualquiera de ellas en cada request; y `/api/mora` no consulta la lista (siguiente punto). El paso final del plan de BAW-2 sigue siendo retirar la llave y dejar solo `/api/v1`.
- **`/api/mora`** tiene su propio camino legacy (`validateLegacyApiKey` + `?org_id=` obligatorio, `src/app/api/mora/route.ts:22-41`). No usa el cache global y no está en este PR. Con la misma llave lee la mora de la org que se le indique, sin pasar por `BAWOS_API_KEY_ORG_IDS`.
- **Datos de pago de una reserva confirmada por Stripe**: resuelto en #195 para las reservas con la columna `stripe_checkout_session_id` poblada. `PATCH /api/reservations` responde 409 si intenta cambiar `payment_status` o `amount_paid`. La captura manual sigue en las reservas sin checkout. No cubre: `total_price` ni `price_per_night`; las ediciones que la UI hace por el cliente de Supabase; ni las reservas anteriores a la migración `20261014010000` que solo llevan la sesión de Stripe en `notes`.
- **`applications`**: resuelto en #194; ver «Ya migrados» en la sección 4.
- **Escrituras directas por el cliente de Supabase.** Varias páginas editan con el cliente del navegador, bajo las políticas RLS de cada tabla. La de `ancillary_charges` aísla por org pero no exige membresía activa y permite también DELETE. #193 cierra la ruta HTTP de borrado y pasa «Terminar» al servidor; la edición del resto de los campos del cargo sigue por el cliente de Supabase. Endurecer esas políticas es una migración.
- **Sin transacciones.** Las comprobaciones previas y la escritura no son atómicas. El update condicionado cubre que la reserva o el pago cambien de unidad o de contrato en medio; no cubre que una unidad cambie de org entre la validación y la escritura (estas rutas no permiten cambiar `org_id`). Una garantía completa necesita una RPC transaccional o FKs compuestas `(org_id, id)`, igual que #169.
- **Borrado físico de `ancillary_charges`**: resuelto en #193. `DELETE /api/ancillary-charges` ya no borra (`payments.ancillary_charge_id` lo referencia con `ON DELETE SET NULL`). El borrado físico de verdad sigue necesitando la solución de fondo de #169 (migración).
- **`/api-docs`** describe campos que no existen en el esquema (`base_rent`, `rent`, `deposit`, `concept`, `vendor`). Este PR solo corrige la sección de autenticación.
