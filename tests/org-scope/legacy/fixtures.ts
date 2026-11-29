// BAW-2 (#72) — Datos y helpers compartidos por los tests de endpoints legacy.
//
// Dos orgs (A y B) con filas en cada tabla. Todo dato de B lleva la marca
// `ZZ-B` en algún campo de texto: si aparece en una respuesta pedida para A, es
// una fuga. Hay además filas de A que apuntan a hijos de B por FK (las FKs son
// por id, no por (org_id, id)): esos hijos nunca deben viajar en la respuesta.
//
// Los vi.mock van en cada archivo de test (vitest los eleva por archivo); aquí
// solo hay datos y funciones puras.
import { expect, it } from 'vitest'
import { NextRequest } from 'next/server'
import { makeFakeSupabase, type Row } from '../../helpers/fake-supabase'

export const ORG_A = '00000000-0000-4000-8000-00000000000a'
export const ORG_B = '00000000-0000-4000-8000-00000000000b'
export const ORG_MISSING = '00000000-0000-4000-8000-0000000000ff'
export const SLUG_A = 'org-a'
export const SLUG_B = 'org-b'
export const LEGACY_KEY = 'legacy-shared-key'
/** Valor de BAWOS_API_KEY_ORG_IDS en los tests: la llave habilitada para A y B. */
export const KEY_ORGS = `${ORG_A},${ORG_B}`

/** Cualquier rastro de la org B en una respuesta. */
export const B_DATA = /ZZ-B|00000000-0000-4000-8000-00000000000b/

export type Tables = Record<string, Row[]>

export function seedTables(): Tables {
  return {
    organizations: [
      { id: ORG_A, slug: SLUG_A, name: 'Org A', created_at: '2026-01-01' },
      { id: ORG_B, slug: SLUG_B, name: 'ZZ-B Org', created_at: '2026-02-01' },
    ],
    platform_admins: [],
    org_members: [
      { user_id: 'u-owner-a', org_id: ORG_A, role: 'pm_owner', created_at: '2026-01-01', is_active: true },
      { user_id: 'u-admin-a', org_id: ORG_A, role: 'pm_admin', created_at: '2026-01-01', is_active: true },
      { user_id: 'u-operator-a', org_id: ORG_A, role: 'pm_operator', created_at: '2026-01-01', is_active: true },
      { user_id: 'u-viewer-a', org_id: ORG_A, role: 'pm_viewer', created_at: '2026-01-01', is_active: true },
      { user_id: 'u-owner-b', org_id: ORG_B, role: 'pm_owner', created_at: '2026-01-01', is_active: true },
      // Miembro de A y de B; la cookie de org activa decide.
      { user_id: 'u-multi', org_id: ORG_A, role: 'pm_admin', created_at: '2026-01-01', is_active: true },
      { user_id: 'u-multi', org_id: ORG_B, role: 'pm_admin', created_at: '2026-02-01', is_active: true },
      // Owner de A con la membresía revocada.
      { user_id: 'u-revoked-a', org_id: ORG_A, role: 'pm_owner', created_at: '2026-01-01', is_active: false },
    ],
    buildings: [
      { id: 'bld-a', org_id: ORG_A, name: 'Torre A' },
      { id: 'bld-b', org_id: ORG_B, name: 'ZZ-B Torre' },
    ],
    units: [
      { id: 'unit-a', org_id: ORG_A, number: 'A-101', floor: 1, type: 'LTR', status: 'occupied', building_id: 'bld-a' },
      { id: 'unit-a2', org_id: ORG_A, number: 'A-102', type: 'STR', status: 'available', building_id: 'bld-a' },
      { id: 'unit-b', org_id: ORG_B, number: 'ZZ-B-201', type: 'LTR', status: 'occupied', building_id: 'bld-b' },
    ],
    occupants: [
      { id: 'occ-a', org_id: ORG_A, name: 'Ana', phone: '5215550000001', email: 'ana@a.test', type: 'ltr' },
      { id: 'occ-b', org_id: ORG_B, name: 'ZZ-B Beto', phone: '5215550000002', email: 'beto@zz-b.test', type: 'ltr' },
    ],
    contracts: [
      { id: 'ct-a', org_id: ORG_A, unit_id: 'unit-a', occupant_id: 'occ-a', status: 'active', payment_day: 1, monthly_amount: 1000 },
      { id: 'ct-b', org_id: ORG_B, unit_id: 'unit-b', occupant_id: 'occ-b', status: 'active', payment_day: 1, monthly_amount: 2000, notes: 'ZZ-B contrato' },
      // Contrato de A cuyos hijos son de B.
      { id: 'ct-a-xkids', org_id: ORG_A, unit_id: 'unit-b', occupant_id: 'occ-b', status: 'active', payment_day: 1, monthly_amount: 1500 },
    ],
    payments: [
      { id: 'pay-a', org_id: ORG_A, contract_id: 'ct-a', status: 'pending', amount: 1000, due_date: '2026-11-05' },
      { id: 'pay-b', org_id: ORG_B, contract_id: 'ct-b', status: 'pending', amount: 2000, due_date: '2026-11-05', notes: 'ZZ-B pago' },
      // Pago de A colgado de un contrato de B.
      { id: 'pay-a-xct', org_id: ORG_A, contract_id: 'ct-b', status: 'pending', amount: 700, due_date: '2026-11-05' },
    ],
    // reservations usa organization_id (no org_id).
    reservations: [
      { id: 'res-a', organization_id: ORG_A, unit_id: 'unit-a', guest_name: 'Ana', guest_email: 'ana@a.test', check_in: '2026-12-01', check_out: '2026-12-05', status: 'confirmed', stripe_checkout_session_id: null },
      { id: 'res-b', organization_id: ORG_B, unit_id: 'unit-b', guest_name: 'ZZ-B huésped', guest_email: 'beto@zz-b.test', check_in: '2026-12-01', check_out: '2026-12-05', status: 'confirmed', stripe_checkout_session_id: null },
      // Reserva de A sobre una unidad de B.
      { id: 'res-a-xunit', organization_id: ORG_A, unit_id: 'unit-b', guest_name: 'Alma', guest_email: 'alma@a.test', check_in: '2026-12-10', check_out: '2026-12-12', status: 'confirmed', stripe_checkout_session_id: null },
    ],
    tasks: [
      { id: 'task-a', org_id: ORG_A, title: 'Tarea A', status: 'pending', priority: 'normal' },
      { id: 'task-b', org_id: ORG_B, title: 'ZZ-B tarea', status: 'pending', priority: 'normal' },
    ],
    incidents: [
      { id: 'inc-a', org_id: ORG_A, unit_id: 'unit-a', title: 'Fuga A', status: 'open', priority: 'high' },
      { id: 'inc-b', org_id: ORG_B, unit_id: 'unit-b', title: 'ZZ-B fuga', status: 'open', priority: 'high' },
      // Incidencia de A sobre una unidad de B.
      { id: 'inc-a-xunit', org_id: ORG_A, unit_id: 'unit-b', title: 'Ruido A', status: 'open', priority: 'low' },
    ],
    expenses: [
      { id: 'exp-a', org_id: ORG_A, category: 'limpieza', amount: 100, expense_date: '2026-11-03' },
      { id: 'exp-b', org_id: ORG_B, category: 'limpieza', amount: 200, expense_date: '2026-11-03', notes: 'ZZ-B gasto' },
    ],
    ancillary_assets: [
      { id: 'asset-a', org_id: ORG_A, building_id: 'bld-a', kind: 'storage', label: 'Bodega A' },
      { id: 'asset-b', org_id: ORG_B, building_id: 'bld-b', kind: 'storage', label: 'ZZ-B bodega' },
      // Activo de A que apunta a un edificio de B.
      { id: 'asset-a-xbld', org_id: ORG_A, building_id: 'bld-b', kind: 'billboard', label: 'Espectacular A' },
    ],
    ancillary_charges: [
      { id: 'chg-a', org_id: ORG_A, contract_id: 'ct-a', asset_id: 'asset-a', kind: 'storage', amount: 300 },
      { id: 'chg-b', org_id: ORG_B, contract_id: 'ct-b', asset_id: 'asset-b', kind: 'storage', amount: 400, notes: 'ZZ-B cargo' },
      // Cargo de A que apunta a un contrato y a un activo de B.
      { id: 'chg-a-x', org_id: ORG_A, contract_id: 'ct-b', asset_id: 'asset-b', kind: 'parking', amount: 500 },
    ],
    payment_ledger: [
      { id: 'led-a', org_id: ORG_A, contract_id: 'ct-a', unit_id: 'unit-a', amount: 1000, tenant_name: 'Ana' },
      { id: 'led-b', org_id: ORG_B, contract_id: 'ct-b', unit_id: 'unit-b', amount: 2000, tenant_name: 'ZZ-B Beto' },
    ],
    webhook_events: [
      { id: 'ev-a', org_id: ORG_A, event_type: 'payment.received', payload: {}, read: false },
      { id: 'ev-a2', org_id: ORG_A, event_type: 'incident.opened', payload: {}, read: false },
      { id: 'ev-a-read', org_id: ORG_A, event_type: 'incident.opened', payload: {}, read: true },
      { id: 'ev-b', org_id: ORG_B, event_type: 'payment.received', payload: { note: 'ZZ-B evento' }, read: false },
    ],
    tenant_applications: [
      { id: 'app-a', org_id: ORG_A, unit_id: 'unit-a', status: 'pending', token: 'tok-a', notes: null },
      { id: 'app-b', org_id: ORG_B, unit_id: 'unit-b', status: 'pending', token: 'tok-b', notes: 'ZZ-B expediente' },
      // Aplicación de A ligada a una unidad de B (lo que el POST dejaba crear).
      { id: 'app-a-xunit', org_id: ORG_A, unit_id: 'unit-b', status: 'submitted', token: 'tok-ax', notes: null },
    ],
    audit_log: [],
    whatsapp_notifications: [],
  }
}

export const snapshot = (tables: Tables): Tables => JSON.parse(JSON.stringify(tables))

export interface CallInit {
  /** Valor del header x-api-key; undefined = sin llave. */
  key?: string
  /** Headers extra (p.ej. x-baw-org-id). */
  headers?: Record<string, string>
  /** Query string extra, sin `?` (p.ej. 'org=org-a'). */
  query?: string
  body?: unknown
  /** Propiedades que se mezclan en el body JSON (p.ej. selectores de org). */
  extraBody?: Record<string, unknown>
}

/** Headers de una integración válida actuando sobre `orgId`. */
export const asOrg = (orgId: string): CallInit => ({ key: LEGACY_KEY, headers: { 'x-baw-org-id': orgId } })

let lastMethod = ''
/** Método del último request construido (un GET/HEAD no lleva body). */
export const lastRequestMethod = () => lastMethod

export function buildRequest(method: string, path: string, init: CallInit = {}): NextRequest {
  lastMethod = method
  const sep = path.includes('?') ? '&' : '?'
  const url = `http://localhost${path}${init.query ? sep + init.query : ''}`
  const headers: Record<string, string> = { ...(init.headers ?? {}) }
  if (init.key !== undefined) headers['x-api-key'] = init.key
  let body = init.body
  if (init.extraBody) {
    body = { ...(typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {}), ...init.extraBody }
  }
  const hasBody = body !== undefined && method !== 'GET' && method !== 'HEAD'
  if (hasBody) headers['content-type'] = 'application/json'
  return new NextRequest(url, {
    method,
    headers,
    ...(hasBody ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
  })
}

// ── Supabase en memoria con registro de queries ──────────────────────────────

export interface TrackedQuery {
  table: string
  op: 'select' | 'insert' | 'update' | 'delete'
  columns?: string
  eq: [string, unknown][]
  in: [string, unknown[]][]
  is: [string, unknown][]
}

export interface Tracked {
  db: unknown
  /** Cada query que se construyó, en orden. */
  queries: TrackedQuery[]
  /** Tablas cuyas LECTURAS (select) responden con error de PostgREST. */
  failSelects: Set<string>
  /** Código del error inyectado por `failSelects` (p.ej. '22P02'). */
  failCode?: string
  /**
   * Se llama justo antes de ejecutar cada query. Sirve para simular a otro
   * escritor que confirma un cambio entre la lectura y la escritura de la ruta.
   */
  beforeExecute?: (q: TrackedQuery) => void
}

/**
 * Envuelve el Supabase en memoria para (1) registrar tabla, operación, columnas
 * y filtros de cada query, (2) inyectar errores de lectura por tabla y (3)
 * respetar las proyecciones simples (`select('id, name')` devuelve solo esas
 * columnas, como PostgREST).
 */
export function trackedDb(tables: Tables): Tracked {
  const fake = makeFakeSupabase(tables)
  const queries: TrackedQuery[] = []
  const failSelects = new Set<string>()
  const tracked: Tracked = { db: null, queries, failSelects }
  const from = (table: string) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const b = fake.from(table) as any
    const q: TrackedQuery = { table, op: 'select', eq: [], in: [], is: [] }
    queries.push(q)
    let projection: string[] | null = null
    for (const op of ['insert', 'update', 'delete', 'upsert'] as const) {
      const orig = b[op]
      b[op] = (...args: unknown[]) => {
        q.op = op === 'upsert' ? 'insert' : op
        return orig(...args)
      }
    }
    const select = b.select
    b.select = (cols?: string, opts?: unknown) => {
      q.columns = cols
      if (cols && !cols.includes('*') && !cols.includes('(')) projection = cols.split(',').map((c) => c.trim())
      return select(cols, opts)
    }
    const eq = b.eq
    b.eq = (k: string, v: unknown) => {
      q.eq.push([k, v])
      return eq(k, v)
    }
    const isIn = b.in
    b.in = (k: string, vs: unknown[]) => {
      q.in.push([k, vs])
      return isIn(k, vs)
    }
    const isNull = b.is
    b.is = (k: string, v: unknown) => {
      q.is.push([k, v])
      return isNull(k, v)
    }
    const then = b.then
    b.then = (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => {
      tracked.beforeExecute?.(q)
      return then((result: { data: unknown }) => {
        if (q.op === 'select' && failSelects.has(table)) {
          return res({
            data: null,
            count: null,
            error: { message: `db down: ${table}`, ...(tracked.failCode ? { code: tracked.failCode } : {}) },
          })
        }
        if (projection && result?.data) {
          const cols = projection
          const pick = (r: Row) => Object.fromEntries(cols.map((c) => [c, r[c]]))
          return res({
            ...result,
            data: Array.isArray(result.data) ? (result.data as Row[]).map(pick) : pick(result.data as Row),
          })
        }
        return res(result)
      }, rej)
    }
    return b
  }
  tracked.db = { ...fake, from }
  return tracked
}

export interface GuardCtx {
  /** Llama al endpoint con un body/params válidos para la org A, salvo lo que diga `init`. */
  call: (init: CallInit) => Promise<Response>
  tables: () => Tables
  db: () => Tracked
  loginAs: (userId: string | null, activeOrg?: string) => void
  /** true si el endpoint también acepta sesión (entonces no se prueba «sesión → 401»). */
  acceptsSession?: boolean
  /** Status de una llamada válida. Default 200 (p.ej. 409 en un borrado deshabilitado). */
  successStatus?: number
}

/**
 * Guardas comunes de un endpoint de integración: sin llave, sin org, org
 * inválida o ambigua → rechazo, y ninguna tabla cambia.
 */
export function integrationGuards(ctx: GuardCtx) {
  const untouched = async (init: CallInit, status: number, message?: RegExp) => {
    const before = snapshot(ctx.tables())
    const res = await ctx.call(init)
    expect(res.status).toBe(status)
    const text = await res.text()
    if (message) expect(text).toMatch(message)
    expect(text).not.toMatch(B_DATA)
    expect(ctx.tables()).toEqual(before)
  }

  it('sin API key y sin sesión → 401', async () => {
    ctx.loginAs(null)
    await untouched({ headers: { 'x-baw-org-id': ORG_A } }, 401)
  })

  it('API key incorrecta → 401', async () => {
    ctx.loginAs(null)
    await untouched({ key: 'otra-llave', headers: { 'x-baw-org-id': ORG_A } }, 401)
  })

  if (!ctx.acceptsSession) {
    it('una sesión (owner de A) no abre un endpoint de integración → 401', async () => {
      ctx.loginAs('u-owner-a')
      await untouched({ headers: { 'x-baw-org-id': ORG_A } }, 401)
    })
  }

  it('API key sin org explícita → 400 (ya no cae a una org por defecto)', async () => {
    ctx.loginAs(null)
    await untouched({ key: LEGACY_KEY }, 400, /Org explícita requerida/)
  })

  it('API key + org_id mal formado → 400', async () => {
    ctx.loginAs(null)
    await untouched({ key: LEGACY_KEY, headers: { 'x-baw-org-id': 'baw' } }, 400, /UUID/)
  })

  it('API key + selectores que apuntan a orgs distintas → 400', async () => {
    ctx.loginAs(null)
    await untouched(
      { key: LEGACY_KEY, headers: { 'x-baw-org-id': ORG_A }, query: `org=${SLUG_B}` },
      400,
      /organizaciones distintas/,
    )
  })

  it('selector repetido en el query con orgs distintas → 400 (no gana el primero)', async () => {
    ctx.loginAs(null)
    await untouched({ key: LEGACY_KEY, query: `org_id=${ORG_A}&org_id=${ORG_B}` }, 400, /organizaciones distintas/)
    await untouched({ key: LEGACY_KEY, query: `org=${SLUG_A}&org=${SLUG_B}` }, 400, /organizaciones distintas/)
  })

  it('escritura: header de A + body que nombra a B → 400, aunque el handler no use body', async () => {
    ctx.loginAs(null)
    const before = snapshot(ctx.tables())
    const res = await ctx.call({ ...asOrg(ORG_A), extraBody: { org_id: ORG_B } })
    if (lastRequestMethod() === 'GET') return // un GET no lleva body
    expect(res.status).toBe(400)
    expect(await res.text()).toMatch(/organizaciones distintas/)
    expect(ctx.tables()).toEqual(before)
  })

  it('escritura: header válido + org_id null u org_slug vacío en el body → 400 (no se ignora)', async () => {
    ctx.loginAs(null)
    for (const extraBody of [{ org_id: null }, { org_slug: '' }, { org_id: 7 }]) {
      const before = snapshot(ctx.tables())
      const res = await ctx.call({ ...asOrg(ORG_A), extraBody })
      if (lastRequestMethod() === 'GET') return
      expect(res.status).toBe(400)
      expect(ctx.tables()).toEqual(before)
    }
  })

  it('escritura: la org puede venir solo en el body', async () => {
    ctx.loginAs(null)
    const res = await ctx.call({ key: LEGACY_KEY, extraBody: { org_id: ORG_A } })
    if (lastRequestMethod() === 'GET') return
    expect(res.status).toBe(ctx.successStatus ?? 200)
  })

  it('org fuera de la lista de la llave → 403, exista o no (misma respuesta, sin consultarla)', async () => {
    ctx.loginAs(null)
    process.env.BAWOS_API_KEY_ORG_IDS = ORG_A
    const texts: string[] = []
    for (const init of [
      asOrg(ORG_B), // existe, no habilitada
      asOrg(ORG_MISSING), // no existe
      { key: LEGACY_KEY, headers: { 'x-baw-org-slug': SLUG_B } }, // slug que existe, no habilitado
      { key: LEGACY_KEY, headers: { 'x-baw-org-slug': 'no-existe' } }, // slug que no existe
    ]) {
      const before = snapshot(ctx.tables())
      ctx.db().queries.length = 0
      const res = await ctx.call(init)
      expect(res.status).toBe(403)
      texts.push(await res.text())
      expect(ctx.tables()).toEqual(before)
      // Nunca se pregunta por una org que no está en la lista: los ids ni se
      // consultan y los slugs se buscan solo dentro de la lista.
      for (const q of ctx.db().queries.filter((x) => x.table === 'organizations')) {
        expect(q.eq.some(([k]) => k === 'id')).toBe(false)
        expect(q.in).toEqual([['id', [ORG_A]]])
      }
    }
    expect(new Set(texts).size).toBe(1)
    expect(texts[0]).not.toMatch(B_DATA)
  })

  it('org habilitada en la lista pero inexistente → el mismo 403', async () => {
    ctx.loginAs(null)
    process.env.BAWOS_API_KEY_ORG_IDS = `${ORG_A},${ORG_MISSING}`
    const missing = await ctx.call(asOrg(ORG_MISSING))
    process.env.BAWOS_API_KEY_ORG_IDS = ORG_A
    const notAllowed = await ctx.call(asOrg(ORG_B))
    expect(missing.status).toBe(403)
    expect(await missing.text()).toBe(await notAllowed.text())
  })

  it('sin BAWOS_API_KEY_ORG_IDS la API key no actúa sobre ninguna org → 403, sin consultar nada', async () => {
    ctx.loginAs(null)
    for (const value of [undefined, '', ' , ']) {
      if (value === undefined) delete process.env.BAWOS_API_KEY_ORG_IDS
      else process.env.BAWOS_API_KEY_ORG_IDS = value
      ctx.db().queries.length = 0
      await untouched(asOrg(ORG_A), 403, /no está habilitada/)
      expect(ctx.db().queries).toEqual([])
    }
  })
}

/**
 * Una lectura que falla ANTES de escribir responde 500 y no guarda nada; nunca
 * se presenta como «referencia no encontrada» (404). `readTables` son las tablas
 * que la ruta lee antes de escribir con el body válido de `ctx.call`.
 */
export function readFailureGuards(ctx: GuardCtx, readTables: string[], opts: { refTables?: string[] } = {}) {
  // Un id con formato inválido es un error del caller (400), no del servicio.
  if (opts.refTables?.length) {
    it.each(opts.refTables)('referencia a %s con formato inválido (22P02) → 400, nada guardado', async (table) => {
      ctx.loginAs(null)
      const before = snapshot(ctx.tables())
      ctx.db().failSelects.add(table)
      ctx.db().failCode = '22P02'
      const res = await ctx.call(asOrg(ORG_A))
      expect(res.status).toBe(400)
      expect(await res.text()).toMatch(/debe ser un UUID/)
      expect(ctx.tables()).toEqual(before)
    })
  }

  it.each(readTables)('falla la lectura de %s → 500, nada guardado (no un 404 de referencia)', async (table) => {
    ctx.loginAs(null)
    const before = snapshot(ctx.tables())
    ctx.db().failSelects.add(table)
    const res = await ctx.call(asOrg(ORG_A))
    expect(res.status).toBe(500)
    expect(await res.text()).toMatch(/no se guardó nada/)
    expect(ctx.tables()).toEqual(before)
  })
}

/**
 * #196 · Una referencia del body con un valor que no puede ser un id (cadena
 * vacía, 0, false, {}) → 400 que nombra el campo, sin llegar a escribir. Antes
 * esos valores se saltaban la validación y la base respondía 500. `null` sigue
 * siendo válido en los campos opcionales («sin referencia»).
 */
export function refFormatGuards(ctx: GuardCtx, fields: string[]) {
  it.each(fields.flatMap((f) => [[f, ''], [f, '  '], [f, 0], [f, false], [f, {}]] as [string, unknown][]))(
    '%s con valor inválido (%j) → 400 que nombra el campo, nada guardado',
    async (field, value) => {
      ctx.loginAs(null)
      const before = snapshot(ctx.tables())
      ctx.db().queries.length = 0
      const res = await ctx.call({ ...asOrg(ORG_A), extraBody: { [field]: value } })
      expect(res.status).toBe(400)
      expect(await res.text()).toContain(field)
      expect(ctx.tables()).toEqual(before)
      expect(ctx.db().queries.filter((q) => q.op !== 'select')).toEqual([])
    },
  )
}

/** JSON de una respuesta, comprobando de paso que no trae nada de la org B. */
export async function jsonWithoutB(res: Response): Promise<{ success: boolean; data: any; error?: string }> {
  const text = await res.text()
  expect(text).not.toMatch(B_DATA)
  return JSON.parse(text)
}
