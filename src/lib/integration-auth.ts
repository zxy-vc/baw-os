// BaW OS — Org por request para los endpoints legacy (BAW-2, issue #72)
//
// Antes: `validateApiKey()` + `getOrgId()`. La llave es global (no identifica
// tenant) y `getOrgId()` devolvía la última org cacheada en memoria del proceso,
// así que con 2+ tenants el request de una org podía leer o escribir en otra.
//
// Ahora cada request resuelve su org por uno de dos caminos, nunca por estado
// global:
//
//  - Integración (sin sesión): `x-api-key` válida + org EXPLÍCITA en el request,
//    validada contra `organizations`. Si falta, es ambigua o no existe → 400.
//    Selectores aceptados (todos los presentes deben apuntar a la misma org):
//      header `x-baw-org-id` (UUID) · header `x-baw-org-slug`
//      query  `?org_id=` (UUID)     · query  `?org=` (slug)
//      body   `org_id` (UUID)       · body   `org_slug`
//  - Sesión (UI): la org activa del usuario según su membresía ACTIVA
//    (`resolveOrgId()` / `requireMemberCaller()` / `requireAdminCaller()`).
//
// Qué camino acepta cada endpoint lo decide quién lo llama de verdad; el mapa
// está en docs/audits/BAW-2-mapa-endpoints.md.
//
// La llave global es una credencial de PLATAFORMA: no identifica tenant. Para
// que nombrar una org no le dé alcance sobre todas, está atada a una lista:
// `BAWOS_API_KEY_ORG_IDS` (UUIDs separados por coma). CERRADO POR DEFECTO: si la
// variable no está definida, la llave no puede actuar sobre ninguna org (403).
// En `main` la llave nunca pudo elegir org (salía del cache); así este cambio
// no amplía lo que alcanza una llave filtrada.

import { NextRequest, NextResponse } from 'next/server'
import { apiError, createServiceClient, unauthorized, validateApiKey } from '@/lib/api-auth'
import { requireAdminCaller, requireMemberCaller } from '@/lib/admin-auth'
import { OrgContextError, resolveOrgId } from '@/lib/org-context'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export const ORG_ID_HEADER = 'x-baw-org-id'
export const ORG_SLUG_HEADER = 'x-baw-org-slug'

const MISSING_ORG_MESSAGE =
  `Org explícita requerida: manda el header ${ORG_ID_HEADER} (UUID) o ${ORG_SLUG_HEADER} (slug)`

export type JsonObject = Record<string, unknown>

export type ExplicitOrg =
  | { ok: true; orgId: string }
  | { ok: false; status: number; message: string }

export const API_KEY_ORGS_ENV = 'BAWOS_API_KEY_ORG_IDS'

/** Orgs sobre las que puede actuar la llave global. Vacío = ninguna. */
function allowedOrgIdsForApiKey(): Set<string> {
  return new Set(
    (process.env[API_KEY_ORGS_ENV] || '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter((s) => UUID_RE.test(s)),
  )
}

/**
 * Resuelve la org EXPLÍCITA de un request de integración. Estricto a propósito
 * (a diferencia de `resolveOrgIdForWebhook`, que prueba fuentes en orden y cae a
 * la siguiente): todo selector presente debe ser válido y todos deben coincidir.
 * Un selector inválido nunca se ignora en silencio. Además la org resuelta debe
 * estar en la lista de orgs habilitadas para la llave (cerrado por defecto).
 */
export async function resolveExplicitOrgId(
  request: NextRequest,
  body?: JsonObject | null,
): Promise<ExplicitOrg> {
  const bad = (message: string, status = 400): ExplicitOrg => ({ ok: false, status, message })
  const params = request.nextUrl.searchParams

  const ids: unknown[] = [request.headers.get(ORG_ID_HEADER), params.get('org_id')]
  const slugs: unknown[] = [request.headers.get(ORG_SLUG_HEADER), params.get('org')]
  if (body && Object.prototype.hasOwnProperty.call(body, 'org_id')) ids.push(body.org_id)
  if (body && Object.prototype.hasOwnProperty.call(body, 'org_slug')) slugs.push(body.org_slug)

  const givenIds = ids.filter((v) => v !== null && v !== undefined)
  const givenSlugs = slugs.filter((v) => v !== null && v !== undefined)
  if (givenIds.length === 0 && givenSlugs.length === 0) return bad(MISSING_ORG_MESSAGE)

  for (const id of givenIds) {
    if (typeof id !== 'string' || !UUID_RE.test(id)) return bad('org_id inválido: debe ser un UUID')
  }
  for (const slug of givenSlugs) {
    if (typeof slug !== 'string' || !slug.trim()) return bad('org_slug inválido')
  }

  const service = createServiceClient()
  const resolved = new Set<string>()
  for (const id of Array.from(new Set((givenIds as string[]).map((s) => s.toLowerCase())))) {
    const { data, error } = await service.from('organizations').select('id').eq('id', id).maybeSingle()
    if (error) return bad('No se pudo validar la organización', 500)
    if (!data?.id) return bad('Organización no encontrada')
    resolved.add(String(data.id).toLowerCase())
  }
  for (const slug of Array.from(new Set(givenSlugs as string[]))) {
    const { data, error } = await service.from('organizations').select('id').eq('slug', slug).maybeSingle()
    if (error) return bad('No se pudo validar la organización', 500)
    if (!data?.id) return bad('Organización no encontrada')
    resolved.add(String(data.id).toLowerCase())
  }
  if (resolved.size !== 1) return bad('Los selectores de org del request apuntan a organizaciones distintas')

  const orgId = Array.from(resolved)[0]
  if (!allowedOrgIdsForApiKey().has(orgId)) {
    return bad(`La API key no está habilitada para esta organización (${API_KEY_ORGS_ENV})`, 403)
  }

  return { ok: true, orgId }
}

export type IntegrationCaller = { ok: true; via: 'integration'; orgId: string; body: JsonObject }
export type SessionCaller = {
  ok: true
  via: 'session'
  orgId: string
  userId: string
  role: string | null
  isPlatformAdmin: boolean
  body: JsonObject
}
export type CallerError = { ok: false; response: NextResponse }

interface CallerOptions {
  /** Lee el body como objeto JSON (400 si no lo es). Sin esto `body` es `{}`. */
  withBody?: boolean
}

type BodyResult = { ok: true; body: JsonObject } | CallerError

async function readJsonObject(request: NextRequest): Promise<BodyResult> {
  let parsed: unknown
  try {
    parsed = await request.json()
  } catch {
    return { ok: false, response: apiError('Body must be valid JSON', 400) }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ok: false, response: apiError('Body must be a JSON object', 400) }
  }
  return { ok: true, body: parsed as JsonObject }
}

/** El body sin los selectores de org: nunca llegan a un insert/update. */
function withoutOrgSelectors(body: JsonObject): JsonObject {
  const rest = { ...body }
  delete rest.org_id
  delete rest.org_slug
  return rest
}

async function integrationCaller(
  request: NextRequest,
  opts: CallerOptions,
): Promise<IntegrationCaller | CallerError> {
  let body: JsonObject = {}
  if (opts.withBody) {
    const read = await readJsonObject(request)
    if (!read.ok) return read
    body = read.body
  }
  const org = await resolveExplicitOrgId(request, body)
  if (!org.ok) return { ok: false, response: apiError(org.message, org.status) }
  return { ok: true, via: 'integration', orgId: org.orgId, body: withoutOrgSelectors(body) }
}

/**
 * Endpoint de integración: exige la API key Y una org explícita validada.
 * Una sesión de usuario NO lo abre (la UI no llama estos endpoints).
 */
export async function requireIntegrationCaller(
  request: NextRequest,
  opts: CallerOptions = {},
): Promise<IntegrationCaller | CallerError> {
  if (!validateApiKey(request)) return { ok: false, response: unauthorized() }
  return integrationCaller(request, opts)
}

/**
 * Endpoint que llaman la UI (sesión) y las integraciones (API key). Con una API
 * key válida aplica el camino de integración (org explícita obligatoria); sin
 * ella, la sesión: miembro activo de la org, o owner/admin si `session: 'admin'`.
 * En el camino de sesión los selectores de org del request se ignoran: la org
 * sale de la membresía.
 */
export async function requireSessionOrIntegrationCaller(
  request: NextRequest,
  opts: CallerOptions & { session?: 'member' | 'admin' } = {},
): Promise<IntegrationCaller | SessionCaller | CallerError> {
  if (validateApiKey(request)) return integrationCaller(request, opts)

  const auth = opts.session === 'admin' ? await requireAdminCaller() : await requireMemberCaller()
  if (!auth.ok) return { ok: false, response: apiError(auth.message, auth.status) }

  let body: JsonObject = {}
  if (opts.withBody) {
    const read = await readJsonObject(request)
    if (!read.ok) return read
    body = withoutOrgSelectors(read.body)
  }
  return {
    ok: true,
    via: 'session',
    orgId: auth.orgId,
    userId: auth.userId,
    role: auth.role,
    isPlatformAdmin: auth.isPlatformAdmin,
    body,
  }
}

/**
 * Lecturas ligeras que la UI sondea (p.ej. el contador de notificaciones):
 * API key + org explícita, o la org activa de la sesión vía `resolveOrgId()`
 * (membresía activa + cookie de org activa).
 */
export async function resolveOrgForRead(
  request: NextRequest,
): Promise<{ ok: true; orgId: string } | CallerError> {
  if (validateApiKey(request)) {
    const org = await resolveExplicitOrgId(request)
    if (!org.ok) return { ok: false, response: apiError(org.message, org.status) }
    return org
  }
  try {
    return { ok: true, orgId: await resolveOrgId() }
  } catch (e) {
    if (e instanceof OrgContextError) return { ok: false, response: unauthorized(e.message) }
    throw e
  }
}

// ── Lista blanca de campos ───────────────────────────────────────────────────

export type Picked = { ok: true; values: JsonObject } | CallerError

/**
 * Solo deja pasar los campos de `allowed`. Un campo fuera de la lista NO se
 * descarta en silencio: responde 400 nombrándolo, para que quien integra sepa
 * que no se guardó. Sustituye a `insert({ ...body, org_id })`, con el que el
 * caller podía fijar id, timestamps, archived_at o cualquier columna.
 */
export function pickAllowedFields(body: JsonObject, allowed: readonly string[]): Picked {
  const rejected = Object.keys(body).filter((k) => !allowed.includes(k))
  if (rejected.length > 0) {
    return { ok: false, response: apiError(`Campos no permitidos: ${rejected.sort().join(', ')}`, 400) }
  }
  const values: JsonObject = {}
  for (const k of allowed) {
    if (Object.prototype.hasOwnProperty.call(body, k) && body[k] !== undefined) values[k] = body[k]
  }
  return { ok: true, values }
}
