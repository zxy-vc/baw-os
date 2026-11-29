// BAW-2 (#72) · Grupo 5: operación — GET/POST /api/tasks, PATCH /api/tasks/[id]
// y GET/POST /api/incidents. Solo integración: API key + org explícita. Org A no
// lee ni escribe lo de org B.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  ORG_A,
  ORG_B,
  LEGACY_KEY,
  KEY_ORGS,
  seedTables,
  buildRequest,
  asOrg,
  snapshot,
  integrationGuards,
  readFailureGuards,
  refFormatGuards,
  jsonWithoutB,
  type CallInit,
  trackedDb,
  type Tables,
  type Tracked,
} from './fixtures'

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

import * as tasksRoute from '@/app/api/tasks/route'
import * as taskRoute from '@/app/api/tasks/[id]/route'
import * as incidentsRoute from '@/app/api/incidents/route'

let tables: Tables
let tracked: Tracked

function loginAs(id: string | null, activeOrg?: string) {
  h.user = id ? { id } : null
  h.cookies = activeOrg ? { baw_active_org_id: activeOrg } : {}
}

beforeEach(() => {
  vi.clearAllMocks()
  process.env.BAWOS_API_KEY = LEGACY_KEY
  process.env.BAWOS_API_KEY_ORG_IDS = KEY_ORGS
  loginAs(null)
  tables = seedTables()
  tracked = trackedDb(tables)
  h.db = tracked.db
})

const guardCtx = (call: (init: CallInit) => Promise<Response>) => ({ call, tables: () => tables, db: () => tracked, loginAs })
const byId = (table: string, id: string) => tables[table].find((r) => r.id === id)!
const ids = (rows: { id: string }[]) => rows.map((r) => r.id).sort()

describe('GET /api/tasks', () => {
  const call = (init: CallInit) => tasksRoute.GET(buildRequest('GET', '/api/tasks', init))
  integrationGuards(guardCtx(call))

  it('org A solo ve sus tareas; org B las suyas', async () => {
    expect(ids((await jsonWithoutB(await call(asOrg(ORG_A)))).data)).toEqual(['task-a'])
    expect(ids((await (await call(asOrg(ORG_B))).json()).data)).toEqual(['task-b'])
  })
})

describe('POST /api/tasks', () => {
  const valid = { title: 'Revisar', entity_type: 'unit', entity_id: 'unit-a' }
  const call = (init: CallInit) => tasksRoute.POST(buildRequest('POST', '/api/tasks', { body: valid, ...init }))
  integrationGuards(guardCtx(call))
  readFailureGuards(guardCtx(call), ['units'], { refTables: ['units'] })
  refFormatGuards(guardCtx(call), ['entity_id'])

  it('entity_id null o ausente sigue siendo válido: tarea sin entidad', async () => {
    for (const body of [{ title: 'x' }, { title: 'x', entity_id: null }, { title: 'x', entity_type: 'unit', entity_id: null }]) {
      expect((await call({ ...asOrg(ORG_A), body })).status).toBe(200)
      expect(tables.tasks.at(-1)).toMatchObject({ org_id: ORG_A, entity_id: null })
    }
  })

  it('crea la tarea en la org pedida', async () => {
    const res = await call(asOrg(ORG_A))
    expect(res.status).toBe(200)
    expect(tables.tasks.at(-1)).toMatchObject({ id: 'new-tasks', org_id: ORG_A, title: 'Revisar', entity_id: 'unit-a' })
  })

  it.each([
    ['unit', 'unit-b'],
    ['contract', 'ct-b'],
    ['occupant', 'occ-b'],
    ['incident', 'inc-b'],
    ['payment', 'pay-b'],
  ])('entidad de otra org (%s) → 404 y no se crea', async (entity_type, entity_id) => {
    const before = snapshot(tables)
    const res = await call({ ...asOrg(ORG_A), body: { title: 'x', entity_type, entity_id } })
    expect(res.status).toBe(404)
    await jsonWithoutB(res)
    expect(tables).toEqual(before)
  })

  it('entity_type que no se puede verificar + entity_id → 400 y no se crea', async () => {
    const before = snapshot(tables)
    const res = await call({ ...asOrg(ORG_A), body: { title: 'x', entity_type: 'reservation', entity_id: 'res-b' } })
    expect(res.status).toBe(400)
    expect(tables).toEqual(before)
  })

  it('campos extra del body no llegan a la fila (id, org, created_by_agent_id)', async () => {
    await call({ ...asOrg(ORG_A), body: { title: 'x', id: 'task-b', organization_id: ORG_B, created_by_agent_id: 'alicia-ops' } })
    const created = tables.tasks.at(-1)!
    expect(created).toMatchObject({ id: 'new-tasks', org_id: ORG_A })
    expect(created).not.toHaveProperty('created_by_agent_id')
    expect(byId('tasks', 'task-b').title).toBe('ZZ-B tarea')
  })

  it('header de A + body.org_id de B → 400 y no se crea', async () => {
    const before = snapshot(tables)
    const res = await call({ key: LEGACY_KEY, headers: { 'x-baw-org-id': ORG_A }, body: { title: 'x', org_id: ORG_B } })
    expect(res.status).toBe(400)
    expect(tables).toEqual(before)
  })
})

describe('PATCH /api/tasks/[id]', () => {
  const callId = (id: string, body: unknown = { status: 'done' }) => (init: CallInit) =>
    taskRoute.PATCH(buildRequest('PATCH', `/api/tasks/${id}`, { body, ...init }), { params: { id } })
  integrationGuards(guardCtx(callId('task-a')))

  it('tarea propia → se actualiza', async () => {
    expect((await callId('task-a')(asOrg(ORG_A))).status).toBe(200)
    expect(byId('tasks', 'task-a').status).toBe('done')
  })

  it('tarea de otra org → 404 e intacta', async () => {
    const before = snapshot(tables)
    const res = await callId('task-b')(asOrg(ORG_A))
    expect(res.status).toBe(404)
    await jsonWithoutB(res)
    expect(tables).toEqual(before)
  })

  it('org_id / entity_id del body no se aplican', async () => {
    await callId('task-a', { status: 'done', organization_id: ORG_B, entity_id: 'unit-b', id: 'task-x' })(asOrg(ORG_A))
    const t = byId('tasks', 'task-a')
    expect(t).toMatchObject({ org_id: ORG_A, status: 'done' })
    expect(t).not.toHaveProperty('entity_id')
  })
})

describe('GET /api/incidents', () => {
  const call = (init: CallInit) => incidentsRoute.GET(buildRequest('GET', '/api/incidents', init))
  integrationGuards(guardCtx(call))

  it('org A solo ve sus incidencias, con número y tipo de su unidad', async () => {
    const json = await jsonWithoutB(await call(asOrg(ORG_A)))
    expect(ids(json.data)).toEqual(['inc-a', 'inc-a-xunit'])
    expect(json.data.find((i: { id: string }) => i.id === 'inc-a').unit).toEqual({ number: 'A-101', type: 'LTR' })
  })

  it('la lectura de la unidad siempre pide su id (sin él no se podría emparejar) y filtra por org', async () => {
    tracked.queries.length = 0
    await call(asOrg(ORG_A))
    const unitsQuery = tracked.queries.find((q) => q.table === 'units')!
    expect(unitsQuery.columns!.split(',').map((c) => c.trim())).toEqual(['id', 'number', 'type'])
    expect(unitsQuery.eq).toContainEqual(['org_id', ORG_A])
  })

  it('incidencia propia sobre una unidad de otra org: la unidad llega en null', async () => {
    const json = await jsonWithoutB(await call(asOrg(ORG_A)))
    expect(json.data.find((i: { id: string }) => i.id === 'inc-a-xunit').unit).toBeNull()
  })

  it('org B ve lo suyo', async () => {
    expect(ids((await (await call(asOrg(ORG_B))).json()).data)).toEqual(['inc-b'])
  })
})

describe('POST /api/incidents', () => {
  const valid = { title: 'Gotera', priority: 'high', unit_id: 'unit-a', reported_by: 'occ-a' }
  const call = (init: CallInit) =>
    incidentsRoute.POST(buildRequest('POST', '/api/incidents', { body: valid, ...init }))
  integrationGuards(guardCtx(call))
  readFailureGuards(guardCtx(call), ['units', 'occupants'], { refTables: ['units', 'occupants'] })
  refFormatGuards(guardCtx(call), ['unit_id', 'reported_by'])

  it('acepta TODOS los campos de la lista blanca', async () => {
    const all = {
      unit_id: 'unit-a', reported_by: 'occ-a', title: 'T', description: 'd', status: 'open', priority: 'low',
      assigned_to: 'Luis', assigned_phone: '1', estimated_cost: 10, actual_cost: 12, resolved_at: '2026-11-20', notes: 'n',
    }
    const res = await call({ ...asOrg(ORG_A), body: all })
    expect(res.status).toBe(200)
    expect(tables.incidents.at(-1)).toEqual({ id: 'new-incidents', ...all, org_id: ORG_A })
  })

  it('crea la incidencia en la org pedida y el evento en ESA org', async () => {
    const res = await call(asOrg(ORG_A))
    expect(res.status).toBe(200)
    expect(tables.incidents.at(-1)).toEqual({ id: 'new-incidents', ...valid, org_id: ORG_A })
    expect(tables.webhook_events.at(-1)).toMatchObject({ org_id: ORG_A, event_type: 'incident.opened' })
    expect(tables.webhook_events.filter((e) => e.org_id === ORG_B)).toHaveLength(1)
  })

  it.each([
    ['unit_id', 'unit-b'],
    ['reported_by', 'occ-b'],
  ])('%s de otra org → 404, sin incidencia ni evento', async (field, foreignId) => {
    const before = snapshot(tables)
    const res = await call({ ...asOrg(ORG_A), body: { ...valid, [field]: foreignId } })
    expect(res.status).toBe(404)
    expect((await res.json()).error).toContain(field)
    expect(tables).toEqual(before)
  })

  it.each([
    ['id', 'inc-b'],
    ['created_by_agent_id', 'alicia-ops'],
    ['provider_id', 'x'],
    ['created_at', '2020-01-01'],
    ['organization_id', ORG_B],
  ])('campo fuera de la lista blanca (%s) → 400 y no se inserta', async (field, value) => {
    const before = snapshot(tables)
    const res = await call({ ...asOrg(ORG_A), body: { ...valid, [field]: value } })
    expect(res.status).toBe(400)
    expect((await res.json()).error).toContain(field)
    expect(tables).toEqual(before)
  })
})

describe('DELETE /api/incidents sigue en sesión owner/admin (#166)', () => {
  it('la API key con org explícita no lo abre', async () => {
    const before = snapshot(tables)
    const res = await incidentsRoute.DELETE(buildRequest('DELETE', '/api/incidents?id=inc-a', asOrg(ORG_A)))
    expect(res.status).toBe(401)
    expect(tables).toEqual(before)
  })
})
