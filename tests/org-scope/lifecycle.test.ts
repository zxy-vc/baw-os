// BAW-2 (#169, #177): ciclo de vida sin borrado físico y con filtro de org.
//
//  - #169: POST /api/lifecycle ya no ejecuta `delete` ni `force_delete`. Un id
//    propio responde 409 y un id ajeno 404; en ambos casos TODAS las tablas
//    quedan idénticas (ni la fila, ni sus hijos, ni los hijos de otra org).
//    El GET de preflight del borrado tampoco existe ya (contaba dependientes
//    sin filtro de org).
//  - #177: archivar / restaurar filtran por la org del caller en cada escritura:
//    en la API de la UI, en el handler directo de /v1/lifecycle, en el
//    dispatcher de aprobaciones y en el propio src/lib/lifecycle.ts.
//
// Qué es real y qué es simulado:
//  - Real: requireAdminCaller / resolveOrgId (membresía, rol, is_active y cookie
//    de org activa leídos del Supabase en memoria), las rutas, el dispatcher y
//    src/lib/lifecycle.ts.
//  - Simulado: Supabase (en memoria), auth.getUser() y cookies(). v1Write
//    devuelve su config: aquí se prueba el handler ya autorizado.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'
import { makeFakeSupabase, type Row } from '../helpers/fake-supabase'

const h = vi.hoisted(() => ({
  user: null as null | { id: string },
  cookies: {} as Record<string, string>,
  db: null as unknown,
}))

vi.mock('next/headers', () => ({
  cookies: () => ({
    get: (name: string) => (name in h.cookies ? { name, value: h.cookies[name] } : undefined),
    getAll: () => Object.entries(h.cookies).map(([name, value]) => ({ name, value })),
    set: () => {},
  }),
}))
vi.mock('@/lib/supabase-server', () => ({
  createSupabaseServer: () => ({
    auth: { getUser: async () => ({ data: { user: h.user }, error: null }) },
  }),
}))
vi.mock('@/lib/api-auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api-auth')>()),
  createServiceClient: () => h.db,
}))
vi.mock('@/lib/supabase', () => ({ createServiceClient: () => h.db }))
vi.mock('@/lib/agents/v1/handler', () => ({
  v1Read: (opts: unknown) => opts,
  v1Write: (opts: unknown) => opts,
}))

import * as lifecycleRoute from '@/app/api/lifecycle/route'
import * as v1LifecycleRoute from '@/app/api/v1/lifecycle/route'
import * as lifecycle from '@/lib/lifecycle'
import { dispatchApprovedAction } from '@/lib/agents/v1/dispatcher'

const ORG_A = '00000000-0000-0000-0000-00000000000a'
const ORG_B = '00000000-0000-0000-0000-00000000000b'
const LEGACY_KEY = 'legacy-shared-key'
const ARCHIVED_BEFORE = '2026-01-15T00:00:00.000Z'

type Entity = lifecycle.LifecycleEntity
const TABLE = lifecycle.ENTITY_TABLE

let tables: Record<string, Row[]>
/** Tablas sobre las que se INTENTÓ un update (aunque no alcanzara filas). */
let updatesAttempted: string[]
/** Si es true, todo update sobre `units` responde con error de PostgREST. */
let failUnitUpdates: boolean

function loginAs(id: string | null, activeOrg?: string) {
  h.user = id ? { id } : null
  h.cookies = activeOrg ? { baw_active_org_id: activeOrg } : {}
}

beforeEach(() => {
  vi.clearAllMocks()
  process.env.BAWOS_API_KEY = LEGACY_KEY
  loginAs('u-owner-a')
  tables = {
    platform_admins: [],
    org_members: [
      { user_id: 'u-owner-a', org_id: ORG_A, role: 'pm_owner', created_at: '2026-01-01', is_active: true },
      { user_id: 'u-admin-a', org_id: ORG_A, role: 'pm_admin', created_at: '2026-01-01', is_active: true },
      { user_id: 'u-operator-a', org_id: ORG_A, role: 'pm_operator', created_at: '2026-01-01', is_active: true },
      { user_id: 'u-viewer-a', org_id: ORG_A, role: 'pm_viewer', created_at: '2026-01-01', is_active: true },
      { user_id: 'u-owner-b', org_id: ORG_B, role: 'pm_owner', created_at: '2026-01-01', is_active: true },
      // Miembro de A y de B, con B como org activa (cookie).
      { user_id: 'u-multi', org_id: ORG_A, role: 'pm_admin', created_at: '2026-01-01', is_active: true },
      { user_id: 'u-multi', org_id: ORG_B, role: 'pm_admin', created_at: '2026-02-01', is_active: true },
      // Owner de A con la membresía revocada.
      { user_id: 'u-revoked-a', org_id: ORG_A, role: 'pm_owner', created_at: '2026-01-01', is_active: false },
    ],
    buildings: [
      { id: 'bld-a', org_id: ORG_A, name: 'Torre A', archived_at: null },
      { id: 'bld-b', org_id: ORG_B, name: 'Torre B', archived_at: null },
      { id: 'bld-a-arch', org_id: ORG_A, name: 'Torre A2', archived_at: ARCHIVED_BEFORE },
      { id: 'bld-b-arch', org_id: ORG_B, name: 'Torre B2', archived_at: ARCHIVED_BEFORE },
    ],
    units: [
      { id: 'unit-a', org_id: ORG_A, number: 'A-101', building_id: 'bld-a', archived_at: null },
      { id: 'unit-a2', org_id: ORG_A, number: 'A-102', building_id: 'bld-a', archived_at: null },
      // Unidad propia archivada ANTES que su edificio: debe conservar su fecha.
      { id: 'unit-a-prearch', org_id: ORG_A, number: 'A-103', building_id: 'bld-a', archived_at: ARCHIVED_BEFORE },
      { id: 'unit-b', org_id: ORG_B, number: 'B-201', building_id: 'bld-b', archived_at: null },
      // Unidades de B colgadas de edificios de A (FK por id, sin (org_id, id)).
      { id: 'unit-b-in-bld-a', org_id: ORG_B, number: 'B-202', building_id: 'bld-a', archived_at: null },
      { id: 'unit-a-arch', org_id: ORG_A, number: 'A-201', building_id: 'bld-a-arch', archived_at: ARCHIVED_BEFORE },
      { id: 'unit-b-arch-in-bld-a', org_id: ORG_B, number: 'B-203', building_id: 'bld-a-arch', archived_at: ARCHIVED_BEFORE },
    ],
    contracts: [
      { id: 'ct-a', org_id: ORG_A, unit_id: 'unit-a', occupant_id: 'occ-a', archived_at: null },
      { id: 'ct-b', org_id: ORG_B, unit_id: 'unit-b', occupant_id: 'occ-b', archived_at: null },
      // Contrato de B sobre la unidad y el ocupante de A: force_delete lo borraba.
      { id: 'ct-b-on-a', org_id: ORG_B, unit_id: 'unit-a', occupant_id: 'occ-a', archived_at: null },
      { id: 'ct-a-arch', org_id: ORG_A, unit_id: 'unit-a', occupant_id: 'occ-a', archived_at: ARCHIVED_BEFORE },
      { id: 'ct-b-arch', org_id: ORG_B, unit_id: 'unit-b', occupant_id: 'occ-b', archived_at: ARCHIVED_BEFORE },
    ],
    occupants: [
      { id: 'occ-a', org_id: ORG_A, name: 'Ana', archived_at: null },
      { id: 'occ-b', org_id: ORG_B, name: 'Beto', archived_at: null },
      { id: 'occ-a-arch', org_id: ORG_A, name: 'Alma', archived_at: ARCHIVED_BEFORE },
      { id: 'occ-b-arch', org_id: ORG_B, name: 'Bruno', archived_at: ARCHIVED_BEFORE },
    ],
    // Hijos que `force_delete` borraba por FK SIN filtro de org (lifecycle.ts
    // de main), y los que caían por cascada. Los de B cuelgan de padres de A.
    payments: [{ id: 'pay-b', org_id: ORG_B, contract_id: 'ct-b', ancillary_charge_id: 'chg-a' }],
    // reservations usa organization_id (no org_id).
    reservations: [
      { id: 'res-a', organization_id: ORG_A, unit_id: 'unit-a', guest_id: 'occ-a' },
      { id: 'res-b-on-a', organization_id: ORG_B, unit_id: 'unit-a', guest_id: 'occ-a' },
    ],
    incidents: [
      { id: 'inc-a', org_id: ORG_A, unit_id: 'unit-a', reported_by: 'occ-a' },
      { id: 'inc-b-on-a', org_id: ORG_B, unit_id: 'unit-a', reported_by: 'occ-a' },
    ],
    invoices: [{ id: 'inv-b-on-ct-a', org_id: ORG_B, contract_id: 'ct-a' }],
    payment_ledger: [{ id: 'led-b-on-ct-a', org_id: ORG_B, contract_id: 'ct-a' }],
    whatsapp_notifications: [{ id: 'wa-b-on-a', org_id: ORG_B, contract_id: 'ct-a', occupant_id: 'occ-a' }],
    ancillary_charges: [{ id: 'chg-a', org_id: ORG_A, contract_id: 'ct-a' }],
    ownership_stakes: [{ id: 'stake-b-on-bld-a', org_id: ORG_B, building_id: 'bld-a' }],
    agent_actions: [],
  }
  // Espía de updates: el chequeo de pertenencia de cada caller debe cortar
  // ANTES de intentar escribir; el filtro de org del lib es la segunda capa.
  // También permite inyectar un error en la escritura de unidades (cascada).
  const fake = makeFakeSupabase(tables)
  updatesAttempted = []
  failUnitUpdates = false
  const failing = () => {
    const f: Record<string, unknown> = {}
    for (const m of ['eq', 'is', 'in', 'select']) f[m] = () => f
    f.then = (res: (v: unknown) => unknown) =>
      Promise.resolve({ data: null, error: { message: 'units write failed' } }).then(res)
    return f
  }
  h.db = {
    ...fake,
    from: (table: string) => {
      const b = fake.from(table)
      const update = b.update
      b.update = (p: Row) => {
        updatesAttempted.push(table)
        if (table === 'units' && failUnitUpdates) return failing() as unknown as typeof b
        return update(p)
      }
      return b
    },
  }
})

const snapshot = () => JSON.parse(JSON.stringify(tables)) as Record<string, Row[]>
const row = (table: string, id: string) => tables[table].find((r) => r.id === id)!
const archivedAt = (table: string, id: string) => row(table, id).archived_at

const post = (body: unknown, init?: ConstructorParameters<typeof NextRequest>[1]) =>
  lifecycleRoute.POST(
    new NextRequest('http://localhost/api/lifecycle', {
      method: 'POST',
      body: typeof body === 'string' ? body : JSON.stringify(body),
      ...init,
    }),
  )
// entidad → [id propio (A), id ajeno (B), id propio archivado, id ajeno archivado]
const CASES: [Entity, string, string, string, string][] = [
  ['building', 'bld-a', 'bld-b', 'bld-a-arch', 'bld-b-arch'],
  ['unit', 'unit-a', 'unit-b', 'unit-a-arch', 'unit-b'],
  ['contract', 'ct-a', 'ct-b', 'ct-a-arch', 'ct-b-arch'],
  ['occupant', 'occ-a', 'occ-b', 'occ-a-arch', 'occ-b-arch'],
]

describe('#169 · POST /api/lifecycle sin borrado físico', () => {
  describe.each(['delete', 'force_delete'])('action: %s', (action) => {
    it.each(CASES)('%s propio → 409 y ninguna tabla cambia', async (entity, ownId) => {
      const before = snapshot()
      const res = await post({ entity, id: ownId, action })
      expect(res.status).toBe(409)
      const json = await res.json()
      expect(json.success).toBe(false)
      expect(json.error).toMatch(/deshabilitado/)
      expect(json.error).toMatch(/archive/)
      expect(tables).toEqual(before)
      expect(updatesAttempted).toEqual([])
    })

    it.each(CASES)('%s de otra org → 404 y ninguna tabla cambia', async (entity, _own, foreignId) => {
      const before = snapshot()
      const res = await post({ entity, id: foreignId, action })
      expect(res.status).toBe(404)
      expect(tables).toEqual(before)
    })

    it('id inexistente → 404 (misma respuesta que un id ajeno)', async () => {
      const foreign = await post({ entity: 'unit', id: 'unit-b', action })
      const missing = await post({ entity: 'unit', id: 'no-existe', action })
      expect(missing.status).toBe(404)
      expect(await missing.json()).toEqual(await foreign.json())
    })

    it('platform admin tampoco borra', async () => {
      tables.platform_admins.push({ user_id: 'u-owner-a' })
      const before = snapshot()
      const res = await post({ entity: 'contract', id: 'ct-a', action })
      expect(res.status).toBe(409)
      expect(tables).toEqual(before)
    })
  })

  it('el pago de B conserva su ancillary_charge_id tras intentar borrar el contrato de A', async () => {
    await post({ entity: 'contract', id: 'ct-a', action: 'force_delete' })
    await post({ entity: 'unit', id: 'unit-a', action: 'force_delete' })
    await post({ entity: 'occupant', id: 'occ-a', action: 'force_delete' })
    await post({ entity: 'building', id: 'bld-a', action: 'force_delete' })
    expect(row('payments', 'pay-b').ancillary_charge_id).toBe('chg-a')
    expect(tables.ancillary_charges.map((r) => r.id)).toEqual(['chg-a'])
    for (const [table, id] of [
      ['contracts', 'ct-b-on-a'],
      ['reservations', 'res-b-on-a'],
      ['incidents', 'inc-b-on-a'],
      ['invoices', 'inv-b-on-ct-a'],
      ['payment_ledger', 'led-b-on-ct-a'],
      ['whatsapp_notifications', 'wa-b-on-a'],
      ['ownership_stakes', 'stake-b-on-bld-a'],
      ['units', 'unit-b-in-bld-a'],
    ]) {
      expect(tables[table].map((r) => r.id)).toContain(id)
    }
  })

  it('el módulo ya no expone ninguna función de borrado físico ni su preflight', () => {
    for (const name of ['deleteClean', 'forceDelete', 'hardDelete', 'forceDeleteContract', 'checkBlockers']) {
      expect(lifecycle).not.toHaveProperty(name)
    }
  })

  it('la ruta ya no expone el GET de preflight (contaba dependientes sin filtro de org)', () => {
    expect(Object.keys(lifecycleRoute).sort()).toEqual(['POST', 'dynamic'])
  })

  it('action desconocida → 400', async () => {
    const res = await post({ entity: 'unit', id: 'unit-a', action: 'purge' })
    expect(res.status).toBe(400)
    expect((await res.json()).error).toMatch(/archive, restore/)
  })
})

describe('POST /api/lifecycle · quién puede', () => {
  it.each(['archive', 'restore', 'delete', 'force_delete'])(
    'API key global sin sesión → 401 (%s)',
    async (action) => {
      loginAs(null)
      const before = snapshot()
      const res = await post({ entity: 'unit', id: 'unit-a', action }, { headers: { 'x-api-key': LEGACY_KEY } })
      expect(res.status).toBe(401)
      expect(tables).toEqual(before)
    },
  )

  it.each(['u-operator-a', 'u-viewer-a'])('miembro sin owner/admin (%s) → 403', async (user) => {
    loginAs(user)
    const before = snapshot()
    for (const action of ['archive', 'restore', 'delete', 'force_delete']) {
      expect((await post({ entity: 'unit', id: 'unit-a', action })).status).toBe(403)
    }
    expect(tables).toEqual(before)
  })

  it('membresía revocada → 401', async () => {
    loginAs('u-revoked-a')
    const before = snapshot()
    expect((await post({ entity: 'unit', id: 'unit-a', action: 'archive' })).status).toBe(401)
    expect(tables).toEqual(before)
  })
})

describe('#177 · archivar / restaurar acotados a la org (API de la UI)', () => {
  it.each(CASES)('archive: %s propio → 200 y queda archivado', async (entity, ownId) => {
    const res = await post({ entity, id: ownId, action: 'archive' })
    expect(res.status).toBe(200)
    expect(archivedAt(TABLE[entity], ownId)).toEqual(expect.any(String))
  })

  it.each(CASES)('archive: %s de otra org → 404 y nada cambia', async (entity, _own, foreignId) => {
    const before = snapshot()
    const res = await post({ entity, id: foreignId, action: 'archive' })
    expect(res.status).toBe(404)
    expect(tables).toEqual(before)
    expect(updatesAttempted).toEqual([])
  })

  it.each(CASES)('restore: %s propio → 200 y vuelve a estar activo', async (entity, _o, _f, ownArchived) => {
    const res = await post({ entity, id: ownArchived, action: 'restore' })
    expect(res.status).toBe(200)
    expect(archivedAt(TABLE[entity], ownArchived)).toBeNull()
  })

  it.each(CASES)('restore: %s de otra org → 404 y nada cambia', async (entity, _o, _f, _a, foreignArchived) => {
    const before = snapshot()
    const res = await post({ entity, id: foreignArchived, action: 'restore' })
    expect(res.status).toBe(404)
    expect(tables).toEqual(before)
    expect(updatesAttempted).toEqual([])
  })

  it('archivar un edificio archiva sus unidades de la org, no la unidad de otra org colgada de él', async () => {
    const res = await post({ entity: 'building', id: 'bld-a', action: 'archive' })
    expect(res.status).toBe(200)
    expect(archivedAt('units', 'unit-a')).toEqual(expect.any(String))
    expect(archivedAt('units', 'unit-a2')).toEqual(expect.any(String))
    expect(archivedAt('units', 'unit-a')).not.toBe(ARCHIVED_BEFORE)
    expect(archivedAt('units', 'unit-b-in-bld-a')).toBeNull()
    expect(archivedAt('units', 'unit-b')).toBeNull()
  })

  it('archivar un edificio no pisa la fecha de una unidad que ya estaba archivada', async () => {
    const res = await post({ entity: 'building', id: 'bld-a', action: 'archive' })
    expect(res.status).toBe(200)
    expect(archivedAt('units', 'unit-a-prearch')).toBe(ARCHIVED_BEFORE)
  })

  it('todas las unidades de la fixture traen archived_at (el doble no trata columna ausente como NULL)', () => {
    for (const u of tables.units) expect(u).toHaveProperty('archived_at')
  })

  it('restaurar un edificio restaura sus unidades de la org, no la unidad archivada de otra org', async () => {
    const res = await post({ entity: 'building', id: 'bld-a-arch', action: 'restore' })
    expect(res.status).toBe(200)
    expect(archivedAt('units', 'unit-a-arch')).toBeNull()
    expect(archivedAt('units', 'unit-b-arch-in-bld-a')).toBe(ARCHIVED_BEFORE)
  })

  it('la cookie de org activa decide: sesión en B archiva lo de B y no alcanza lo de A', async () => {
    loginAs('u-multi', ORG_B)
    expect((await post({ entity: 'unit', id: 'unit-b', action: 'archive' })).status).toBe(200)
    expect((await post({ entity: 'unit', id: 'unit-a', action: 'archive' })).status).toBe(404)
    expect(archivedAt('units', 'unit-b')).toEqual(expect.any(String))
    expect(archivedAt('units', 'unit-a')).toBeNull()
  })

  it('una cookie apuntando a una org sin membresía no la selecciona', async () => {
    loginAs('u-owner-a', ORG_B)
    const before = snapshot()
    expect((await post({ entity: 'unit', id: 'unit-b', action: 'archive' })).status).toBe(404)
    expect(tables).toEqual(before)
  })
})

describe('cascada edificio → unidades: un error en las unidades no se reporta como éxito', () => {
  it.each(['archive', 'restore'] as const)('API de la UI (%s): 500 con el motivo, no 200', async (action) => {
    failUnitUpdates = true
    const id = action === 'archive' ? 'bld-a' : 'bld-a-arch'
    const res = await post({ entity: 'building', id, action })
    expect(res.status).toBe(500)
    const json = await res.json()
    expect(json.success).toBe(false)
    expect(json.error).toMatch(/unidades no.*units write failed.*Reintenta/)
  })

  it('reintentar tras el fallo completa la cascada', async () => {
    failUnitUpdates = true
    expect((await post({ entity: 'building', id: 'bld-a', action: 'archive' })).status).toBe(500)
    expect(archivedAt('units', 'unit-a')).toBeNull()
    failUnitUpdates = false
    expect((await post({ entity: 'building', id: 'bld-a', action: 'archive' })).status).toBe(200)
    expect(archivedAt('buildings', 'bld-a')).toEqual(expect.any(String))
    expect(archivedAt('units', 'unit-a')).toEqual(expect.any(String))
    expect(archivedAt('units', 'unit-a2')).toEqual(expect.any(String))
    expect(archivedAt('units', 'unit-b-in-bld-a')).toBeNull()
  })

  it('dispatcher: ok false con el motivo', async () => {
    failUnitUpdates = true
    const res = await dispatchApprovedAction({
      approvalId: 'ap-1',
      orgId: ORG_A,
      agentId: 'alicia-ops',
      actionType: 'lifecycle.archive',
      payload: { entity: 'building', id: 'bld-a' },
      resolvedBy: null,
    })
    expect(res.ok).toBe(false)
    expect(res.error).toMatch(/unidades no/)
  })

  it('handler v1: lanza (el wrapper responde 500) y no audita éxito', async () => {
    failUnitUpdates = true
    const recordAction = vi.fn(async () => {})
    const handler = (
      v1LifecycleRoute.POST as unknown as { handler: (ctx: unknown) => Promise<Response> }
    ).handler
    await expect(
      handler({
        auth: { orgId: ORG_A, agentId: 'alicia-ops' },
        body: { entity: 'building', id: 'bld-a', action: 'archive' },
        recordAction,
      }),
    ).rejects.toThrow(/unidades no/)
    expect(recordAction).not.toHaveBeenCalled()
  })
})

describe('#177 · src/lib/lifecycle.ts nunca escribe por id a secas', () => {
  const db = () => h.db as Parameters<typeof lifecycle.archiveEntity>[0]

  it.each(CASES)('archiveEntity(%s de B, org A) lanza y no toca nada', async (entity, _own, foreignId) => {
    const before = snapshot()
    await expect(lifecycle.archiveEntity(db(), entity, foreignId, ORG_A)).rejects.toBeInstanceOf(
      lifecycle.LifecycleNotFoundError,
    )
    expect(tables).toEqual(before)
  })

  it.each(CASES)('restoreEntity(%s de B, org A) lanza y no toca nada', async (entity, _o, _f, _a, foreignArchived) => {
    const before = snapshot()
    await expect(lifecycle.restoreEntity(db(), entity, foreignArchived, ORG_A)).rejects.toBeInstanceOf(
      lifecycle.LifecycleNotFoundError,
    )
    expect(tables).toEqual(before)
  })

  it('sin org (cadena vacía) no escribe', async () => {
    const before = snapshot()
    await expect(lifecycle.archiveEntity(db(), 'unit', 'unit-a', '')).rejects.toBeInstanceOf(
      lifecycle.LifecycleNotFoundError,
    )
    await expect(lifecycle.restoreEntity(db(), 'unit', 'unit-a-arch', '')).rejects.toBeInstanceOf(
      lifecycle.LifecycleNotFoundError,
    )
    expect(await lifecycle.entityBelongsToOrg(db(), 'unit', 'unit-a', '')).toBe(false)
    expect(tables).toEqual(before)
  })

  it('entityBelongsToOrg: propia true, ajena e inexistente false', async () => {
    expect(await lifecycle.entityBelongsToOrg(db(), 'contract', 'ct-a', ORG_A)).toBe(true)
    expect(await lifecycle.entityBelongsToOrg(db(), 'contract', 'ct-b', ORG_A)).toBe(false)
    expect(await lifecycle.entityBelongsToOrg(db(), 'contract', 'nope', ORG_A)).toBe(false)
  })
})

describe('#177 · POST /v1/lifecycle (archivado directo del agente)', () => {
  type Handler = (ctx: {
    auth: { orgId: string; agentId: string }
    body: { entity: Entity; id: string; action: 'archive' }
    recordAction: (a: unknown) => Promise<void>
  }) => Promise<Response>
  const handler = (v1LifecycleRoute.POST as unknown as { handler: Handler }).handler
  const recordAction = vi.fn(async () => {})
  const run = (orgId: string, entity: Entity, id: string) =>
    handler({ auth: { orgId, agentId: 'alicia-ops' }, body: { entity, id, action: 'archive' }, recordAction })

  it.each(CASES)('%s de otra org → 404, intacta y sin auditoría de éxito', async (entity, _own, foreignId) => {
    const before = snapshot()
    const res = await run(ORG_A, entity, foreignId)
    expect(res.status).toBe(404)
    expect((await res.json()).error.code).toBe('not_found')
    expect(tables).toEqual(before)
    expect(updatesAttempted).toEqual([])
    expect(recordAction).not.toHaveBeenCalled()
  })

  it.each(CASES)('%s propio → 200, archivado y auditado', async (entity, ownId) => {
    const res = await run(ORG_A, entity, ownId)
    expect(res.status).toBe(200)
    expect(archivedAt(TABLE[entity], ownId)).toEqual(expect.any(String))
    expect(recordAction).toHaveBeenCalledWith(
      expect.objectContaining({ actionType: 'lifecycle.archive', entityType: entity, entityId: ownId, status: 'ok' }),
    )
  })

  it('credencial de B no archiva lo de A, y la de A no arrastra la unidad de B del edificio', async () => {
    expect((await run(ORG_B, 'unit', 'unit-a')).status).toBe(404)
    expect(archivedAt('units', 'unit-a')).toBeNull()
    expect((await run(ORG_A, 'building', 'bld-a')).status).toBe(200)
    expect(archivedAt('units', 'unit-b-in-bld-a')).toBeNull()
  })
})

describe('#177 · dispatcher de aprobaciones (lifecycle.archive)', () => {
  const dispatch = (orgId: string, payload: Record<string, unknown>) =>
    dispatchApprovedAction({
      approvalId: 'ap-1',
      orgId,
      agentId: 'alicia-ops',
      actionType: 'lifecycle.archive',
      payload,
      resolvedBy: null,
    })

  it.each(CASES)('%s de otra org → rechazado e intacto', async (entity, _own, foreignId) => {
    const before = snapshot()
    const res = await dispatch(ORG_A, { entity, id: foreignId })
    expect(res.ok).toBe(false)
    expect(res.error).toMatch(/no encontrada en esta organización/)
    expect(tables).toEqual(before)
    expect(updatesAttempted).toEqual([])
  })

  it.each(CASES)('%s propio → archivado', async (entity, ownId) => {
    const res = await dispatch(ORG_A, { entity, id: ownId })
    expect(res).toMatchObject({ ok: true, entityType: entity, entityId: ownId })
    expect(archivedAt(TABLE[entity], ownId)).toEqual(expect.any(String))
  })

  it('edificio propio: la unidad de otra org colgada de él no se archiva', async () => {
    expect((await dispatch(ORG_A, { entity: 'building', id: 'bld-a' })).ok).toBe(true)
    expect(archivedAt('units', 'unit-a')).toEqual(expect.any(String))
    expect(archivedAt('units', 'unit-b-in-bld-a')).toBeNull()
  })
})
