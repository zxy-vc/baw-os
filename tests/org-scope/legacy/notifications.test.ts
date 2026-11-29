// BAW-2 (#72) · Grupo 7: notificaciones y eventos — /api/notifications,
// /api/notifications/[id]/read, /api/notifications/mark-all-read (solo
// integración), /api/notifications/unread-count (UI con sesión + integración)
// y logEvent. Org A no lee ni escribe lo de org B.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'
import { readFileSync } from 'node:fs'
import path from 'node:path'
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

import * as listRoute from '@/app/api/notifications/route'
import * as readRoute from '@/app/api/notifications/[id]/read/route'
import * as markAllRoute from '@/app/api/notifications/mark-all-read/route'
import * as unreadRoute from '@/app/api/notifications/unread-count/route'
import { logEvent } from '@/lib/webhooks'
import { unreadCountFromResponse, fetchUnreadCount } from '@/lib/unread-count'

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

const guardCtx = (call: (init: CallInit) => Promise<Response>, acceptsSession = false) => ({
  call,
  tables: () => tables,
  db: () => tracked,
  loginAs,
  acceptsSession,
})
const event = (id: string) => tables.webhook_events.find((e) => e.id === id)!

describe('GET /api/notifications/unread-count (UI con sesión + integración)', () => {
  const call = (init: CallInit) => unreadRoute.GET(buildRequest('GET', '/api/notifications/unread-count', init))
  integrationGuards(guardCtx(call, true))

  it('sesión sin API key (así llama la UI): cuenta los no leídos de SU org', async () => {
    loginAs('u-viewer-a')
    const res = await call({})
    expect(res.status).toBe(200)
    expect((await jsonWithoutB(res)).data).toEqual({ count: 2 })
  })

  it('la cuenta de A no cambia cuando B acumula eventos', async () => {
    for (let i = 0; i < 5; i++) {
      tables.webhook_events.push({ id: `ev-b-${i}`, org_id: ORG_B, event_type: 'x', payload: {}, read: false })
    }
    loginAs('u-owner-a')
    expect((await (await call({})).json()).data.count).toBe(2)
    loginAs('u-owner-b')
    expect((await (await call({})).json()).data.count).toBe(6)
  })

  it('usuario de dos orgs: la cookie de org activa decide cuál se cuenta', async () => {
    loginAs('u-multi', ORG_B)
    expect((await (await call({})).json()).data.count).toBe(1)
    loginAs('u-multi', ORG_A)
    expect((await (await call({})).json()).data.count).toBe(2)
  })

  it('sesión de A mandando selectores de org de B: se ignoran', async () => {
    loginAs('u-owner-a')
    const res = await call({ headers: { 'x-baw-org-id': ORG_B }, query: `org_id=${ORG_B}` })
    expect((await res.json()).data.count).toBe(2)
  })

  it('cookie hacia una org sin membresía: cuenta la suya', async () => {
    loginAs('u-owner-a', ORG_B)
    expect((await (await call({})).json()).data.count).toBe(2)
  })

  it('membresía revocada → 401', async () => {
    loginAs('u-revoked-a')
    expect((await call({})).status).toBe(401)
  })

  it('API key + org explícita: cuenta la de esa org', async () => {
    expect((await (await call(asOrg(ORG_A))).json()).data.count).toBe(2)
    expect((await (await call(asOrg(ORG_B))).json()).data.count).toBe(1)
  })

  it('API key válida + sesión de A, sin org explícita → 400', async () => {
    loginAs('u-owner-a')
    expect((await call({ key: LEGACY_KEY })).status).toBe(400)
  })
})

describe('#192 · el badge lee el conteo que la ruta de verdad responde', () => {
  const call = (init: CallInit) => unreadRoute.GET(buildRequest('GET', '/api/notifications/unread-count', init))
  const SRC = path.resolve(__dirname, '../../../src')

  it('contrato de punta a punta: lo que responde la ruta es lo que el badge muestra', async () => {
    loginAs('u-viewer-a')
    const json = await (await call({})).json()
    // La forma real de la respuesta: el conteo va dentro de `data`, no en la raíz.
    expect(json).toEqual({ success: true, data: { count: 2 } })
    expect(json).not.toHaveProperty('count')
    expect(unreadCountFromResponse(json)).toBe(2)
  })

  it('el conteo del badge es el de la org activa: A y B no se mezclan', async () => {
    loginAs('u-owner-a')
    expect(unreadCountFromResponse(await (await call({})).json())).toBe(2)
    loginAs('u-owner-b')
    expect(unreadCountFromResponse(await (await call({})).json())).toBe(1)
    loginAs('u-multi', ORG_B)
    expect(unreadCountFromResponse(await (await call({})).json())).toBe(1)
  })

  it('sin no leídos → 0', async () => {
    for (const e of tables.webhook_events) e.read = true
    loginAs('u-owner-a')
    expect(unreadCountFromResponse(await (await call({})).json())).toBe(0)
  })

  it.each([
    ['la forma vieja que leía la UI ({ count } en la raíz)', { count: 5 }],
    ['respuesta de error', { success: false, data: null, error: 'Unauthorized' }],
    ['success false con data', { success: false, data: { count: 5 } }],
    ['count no numérico', { success: true, data: { count: '5' } }],
    ['count negativo', { success: true, data: { count: -1 } }],
    ['count decimal', { success: true, data: { count: 1.5 } }],
    ['count NaN', { success: true, data: { count: NaN } }],
    ['data null', { success: true, data: null }],
    ['null', null],
    ['texto', 'hola'],
  ])('respuesta que no es un conteo válido (%s) → 0', (_name, json) => {
    expect(unreadCountFromResponse(json)).toBe(0)
  })

  it('fetchUnreadCount: pide la ruta del contador y devuelve el conteo; null si no responde OK', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ success: true, data: { count: 7 } }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    try {
      expect(await fetchUnreadCount()).toBe(7)
      expect(fetchMock).toHaveBeenCalledWith('/api/notifications/unread-count')
      fetchMock.mockImplementation(async () => new Response('{"success":false}', { status: 401 }))
      expect(await fetchUnreadCount()).toBeNull()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it.each(['components/AppShell.tsx', 'components/Sidebar.tsx'])(
    '%s usa el lector compartido y ya no lee `count` de la raíz',
    (file) => {
      const src = readFileSync(path.join(SRC, file), 'utf8')
      expect(src).toMatch(/fetchUnreadCount\(\)/)
      expect(src).not.toMatch(/data\?\.count/)
      expect(src).not.toMatch(/fetch\('\/api\/notifications\/unread-count'\)/)
    },
  )
})

describe('GET /api/notifications', () => {
  const call = (init: CallInit) => listRoute.GET(buildRequest('GET', '/api/notifications', init))
  integrationGuards(guardCtx(call))

  it('org A solo ve sus eventos y su total', async () => {
    const json = await jsonWithoutB(await call(asOrg(ORG_A)))
    expect(json.data.events.map((e: { id: string }) => e.id).sort()).toEqual(['ev-a', 'ev-a-read', 'ev-a2'])
    expect(json.data.total).toBe(3)
  })

  it('org B ve lo suyo', async () => {
    const b = await (await call(asOrg(ORG_B))).json()
    expect(b.data.events.map((e: { id: string }) => e.id)).toEqual(['ev-b'])
    expect(b.data.total).toBe(1)
  })
})

describe('PATCH /api/notifications/[id]/read', () => {
  const callId = (id: string) => (init: CallInit) =>
    readRoute.PATCH(buildRequest('PATCH', `/api/notifications/${id}/read`, init), { params: { id } })
  integrationGuards(guardCtx(callId('ev-a')))

  it('evento propio → leído', async () => {
    expect((await callId('ev-a')(asOrg(ORG_A))).status).toBe(200)
    expect(event('ev-a').read).toBe(true)
  })

  it('evento de otra org → 404 e intacto', async () => {
    const before = snapshot(tables)
    const res = await callId('ev-b')(asOrg(ORG_A))
    expect(res.status).toBe(404)
    await jsonWithoutB(res)
    expect(tables).toEqual(before)
  })
})

describe('POST /api/notifications/mark-all-read', () => {
  const call = (init: CallInit) => markAllRoute.POST(buildRequest('POST', '/api/notifications/mark-all-read', init))
  integrationGuards(guardCtx(call))

  it('si el body no se puede leer → 400 y ningún evento cambia (no se trata como body vacío)', async () => {
    const before = snapshot(tables)
    const broken = new ReadableStream({
      start(controller) {
        controller.error(new Error('stream roto'))
      },
    })
    const request = new NextRequest('http://localhost/api/notifications/mark-all-read', {
      method: 'POST',
      headers: { 'x-api-key': LEGACY_KEY, 'x-baw-org-id': ORG_A },
      body: broken,
      duplex: 'half',
    } as ConstructorParameters<typeof NextRequest>[1])
    const res = await markAllRoute.POST(request)
    expect(res.status).toBe(400)
    expect(tables).toEqual(before)
  })

  it('marca los de la org pedida y deja intactos los de la otra', async () => {
    expect((await call(asOrg(ORG_A))).status).toBe(200)
    expect(tables.webhook_events.filter((e) => e.org_id === ORG_A).every((e) => e.read === true)).toBe(true)
    expect(event('ev-b').read).toBe(false)
  })
})

describe('logEvent', () => {
  it('escribe en la org que se le pasa', async () => {
    await logEvent('x.test', { a: 1 }, 'api', ORG_B)
    expect(tables.webhook_events.at(-1)).toMatchObject({ org_id: ORG_B, event_type: 'x.test', source: 'api', read: false })
  })

  it('sin org no escribe nada (ya no cae a una org por defecto)', async () => {
    const before = snapshot(tables)
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    await logEvent('x.test', { a: 1 }, 'api', '')
    await logEvent('x.test', { a: 1 }, 'api', undefined as unknown as string)
    expect(tables).toEqual(before)
    expect(spy).toHaveBeenCalledTimes(2)
    spy.mockRestore()
  })
})
