// BAW-2 (#72) · Grupo 8: WhatsApp y auditoría — /api/whatsapp/send,
// /api/whatsapp/notify (UI con sesión + integración), /api/notifications/whatsapp
// y /api/audit/log (solo integración). La org del `audit_log` sale del caller.
//
// `fetch` está simulado: ningún mensaje sale a Meta ni a un webhook real.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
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

import * as sendRoute from '@/app/api/whatsapp/send/route'
import * as notifyRoute from '@/app/api/whatsapp/notify/route'
import * as waNotificationsRoute from '@/app/api/notifications/whatsapp/route'
import * as auditRoute from '@/app/api/audit/log/route'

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

const fetchMock = vi.fn()

beforeEach(() => {
  process.env.WHATSAPP_ACCESS_TOKEN = 'test-token'
  process.env.WHATSAPP_PHONE_NUMBER_ID = '123'
  delete process.env.WHATSAPP_WEBHOOK_URL
  fetchMock.mockReset()
  // Una Response nueva por llamada (su body solo se puede leer una vez).
  fetchMock.mockImplementation(async () => new Response(JSON.stringify({ messages: [{ id: 'wamid.1' }] }), { status: 200 }))
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
  delete process.env.WHATSAPP_ACCESS_TOKEN
  delete process.env.WHATSAPP_PHONE_NUMBER_ID
  delete process.env.WHATSAPP_WEBHOOK_URL
})

const guardCtx = (call: (init: CallInit) => Promise<Response>, acceptsSession = false) => ({
  call,
  tables: () => tables,
  db: () => tracked,
  loginAs,
  acceptsSession,
})

describe.each([
  [
    'POST /api/whatsapp/send',
    (init: CallInit) =>
      sendRoute.POST(buildRequest('POST', '/api/whatsapp/send', { body: { to: '5215550000001', message: 'hola' }, ...init })),
    'whatsapp.message.sent',
    'u-admin-a',
  ],
  [
    'POST /api/whatsapp/notify',
    (init: CallInit) =>
      notifyRoute.POST(
        buildRequest('POST', '/api/whatsapp/notify', {
          body: { type: 'checkin', tenantPhone: '5215550000001', tenantName: 'Ana', unit: 'A-101' },
          ...init,
        }),
      ),
    'whatsapp.notification.sent',
    'u-operator-a',
  ],
] as const)('%s (UI con sesión + integración)', (_name, call, action, sessionUser) => {
  integrationGuards(guardCtx(call, true))

  it('ningún rechazo de las guardas llega a enviar', async () => {
    loginAs(null)
    await call({ headers: { 'x-baw-org-id': ORG_A } })
    await call({ key: LEGACY_KEY })
    await call({ key: LEGACY_KEY, headers: { 'x-baw-org-id': ORG_A }, query: 'org=org-b' })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(tables.audit_log).toHaveLength(0)
  })

  it('sesión: envía y audita en la org activa del usuario', async () => {
    loginAs(sessionUser)
    const res = await call({})
    expect(res.status).toBe(200)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(tables.audit_log).toHaveLength(1)
    expect(tables.audit_log[0]).toMatchObject({ org_id: ORG_A, action })
  })

  it('usuario de dos orgs con B activa: el audit cae en B, no en A', async () => {
    loginAs('u-multi', ORG_B)
    expect((await call({})).status).toBe(200)
    expect(tables.audit_log.map((r) => r.org_id)).toEqual([ORG_B])
  })

  it('sesión de A mandando selectores de org de B: el audit sigue en A', async () => {
    loginAs('u-owner-a')
    await call({ headers: { 'x-baw-org-id': ORG_B }, query: `org_id=${ORG_B}` })
    expect(tables.audit_log.map((r) => r.org_id)).toEqual([ORG_A])
  })

  it('membresía revocada → 401, sin envío ni audit', async () => {
    loginAs('u-revoked-a')
    expect((await call({})).status).toBe(401)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(tables.audit_log).toHaveLength(0)
  })

  it('API key + org explícita: el audit cae en ESA org', async () => {
    expect((await call(asOrg(ORG_B))).status).toBe(200)
    expect((await call(asOrg(ORG_A))).status).toBe(200)
    expect(tables.audit_log.map((r) => r.org_id)).toEqual([ORG_B, ORG_A])
  })

  it('API key válida + sesión, sin org explícita → 400, sin envío', async () => {
    loginAs('u-owner-a')
    expect((await call({ key: LEGACY_KEY })).status).toBe(400)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('POST /api/whatsapp/send · sigue exigiendo owner/admin con sesión', () => {
  const call = (init: CallInit) =>
    sendRoute.POST(buildRequest('POST', '/api/whatsapp/send', { body: { to: '5215550000001', message: 'hola' }, ...init }))

  it.each(['u-operator-a', 'u-viewer-a'])('%s → 403, sin envío', async (user) => {
    loginAs(user)
    expect((await call({})).status).toBe(403)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(tables.audit_log).toHaveLength(0)
  })
})

describe('POST /api/whatsapp/notify · una sesión sin membresía activa ya no autoriza', () => {
  it('usuario autenticado sin org → 401, sin envío', async () => {
    loginAs('u-sin-org')
    const res = await notifyRoute.POST(
      buildRequest('POST', '/api/whatsapp/notify', {
        body: { type: 'checkin', tenantPhone: '5215550000001', tenantName: 'Ana', unit: 'A-101' },
      }),
    )
    expect(res.status).toBe(401)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('POST /api/notifications/whatsapp', () => {
  const valid = { occupant_id: 'occ-a', message_type: 'mora' }
  const call = (init: CallInit) =>
    waNotificationsRoute.POST(buildRequest('POST', '/api/notifications/whatsapp', { body: valid, ...init }))
  integrationGuards(guardCtx(call))
  readFailureGuards(guardCtx(call), ['occupants'])

  it('#196 · occupant_id mal formado (22P02) → 400 que nombra el campo; no registra ni envía', async () => {
    process.env.WHATSAPP_WEBHOOK_URL = 'https://webhook.test/wa'
    const before = snapshot(tables)
    tracked.failSelects.add('occupants')
    tracked.failCode = '22P02'
    const res = await call({ ...asOrg(ORG_A), body: { ...valid, occupant_id: 'no-es-uuid' } })
    expect(res.status).toBe(400)
    expect((await res.json()).error).toMatch(/occupant_id inválido/)
    expect(tables).toEqual(before)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it.each([[['occ-a']], [{ id: 'occ-a' }], [7], [true]])(
    '#196 · occupant_id que no es texto (%j) → 400 sin consultar, registrar ni enviar',
    async (occupant_id) => {
      process.env.WHATSAPP_WEBHOOK_URL = 'https://webhook.test/wa'
      const before = snapshot(tables)
      tracked.queries.length = 0
      const res = await call({ ...asOrg(ORG_A), body: { ...valid, occupant_id } })
      expect(res.status).toBe(400)
      expect((await res.json()).error).toMatch(/occupant_id inválido/)
      expect(tables).toEqual(before)
      expect(tracked.queries.filter((q) => q.table !== 'organizations')).toEqual([])
      expect(fetchMock).not.toHaveBeenCalled()
    },
  )

  it('ocupante propio: registra el mensaje en la org pedida', async () => {
    const res = await call(asOrg(ORG_A))
    expect(res.status).toBe(200)
    await jsonWithoutB(res)
    expect(tables.whatsapp_notifications).toHaveLength(1)
    expect(tables.whatsapp_notifications[0]).toMatchObject({ org_id: ORG_A, occupant_id: 'occ-a', status: 'pending' })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('ocupante de otra org → 404: no se registra ni se envía nada a su teléfono', async () => {
    process.env.WHATSAPP_WEBHOOK_URL = 'https://webhook.test/wa'
    const before = snapshot(tables)
    const res = await call({ ...asOrg(ORG_A), body: { ...valid, occupant_id: 'occ-b' } })
    expect(res.status).toBe(404)
    await jsonWithoutB(res)
    expect(tables).toEqual(before)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('con webhook configurado: envía al teléfono del ocupante propio y actualiza el registro', async () => {
    process.env.WHATSAPP_WEBHOOK_URL = 'https://webhook.test/wa'
    const res = await call(asOrg(ORG_A))
    expect(res.status).toBe(200)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(JSON.parse(fetchMock.mock.calls[0][1].body as string).phone).toBe('5215550000001')
    expect(tables.whatsapp_notifications[0]).toMatchObject({ org_id: ORG_A, status: 'sent' })
    // El update del estado va por id Y por org (defensa en profundidad).
    const update = tracked.queries.find((q) => q.table === 'whatsapp_notifications' && q.op === 'update')!
    expect(update.eq).toContainEqual(['id', 'new-whatsapp_notifications'])
    expect(update.eq).toContainEqual(['org_id', ORG_A])
  })
})

describe('POST /api/audit/log', () => {
  const valid = { actor_type: 'agent', actor_id: 'bot', action: 'x.done', entity_type: 'unit', entity_id: 'unit-a' }
  const call = (init: CallInit) => auditRoute.POST(buildRequest('POST', '/api/audit/log', { body: valid, ...init }))
  integrationGuards(guardCtx(call))

  it('la entrada se escribe en la org pedida', async () => {
    expect((await call(asOrg(ORG_A))).status).toBe(200)
    expect((await call(asOrg(ORG_B))).status).toBe(200)
    expect(tables.audit_log.map((r) => r.org_id)).toEqual([ORG_A, ORG_B])
  })

  it('organization_id / id del body no llegan a la fila', async () => {
    await call({ ...asOrg(ORG_A), body: { ...valid, organization_id: ORG_B, id: 'x', created_at: '2020-01-01' } })
    const row = tables.audit_log[0]
    expect(row).toMatchObject({ id: 'new-audit_log', org_id: ORG_A })
    expect(row).not.toHaveProperty('organization_id')
    expect(row).not.toHaveProperty('created_at')
  })

  it('header de A + body.org_id de B → 400 y no se escribe', async () => {
    const res = await call({ key: LEGACY_KEY, headers: { 'x-baw-org-id': ORG_A }, body: { ...valid, org_id: ORG_B } })
    expect(res.status).toBe(400)
    expect(tables.audit_log).toHaveLength(0)
  })
})
