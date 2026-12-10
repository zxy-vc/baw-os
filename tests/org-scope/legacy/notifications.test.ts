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
import {
  unreadCountFromResponse,
  fetchUnreadCount,
  startUnreadPolling,
  ACTIVE_ORG_CHANGED_EVENT,
  ACTIVE_ORG_STORAGE_KEY,
} from '@/lib/unread-count'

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

  it.each([
    ['components/AppShell.tsx', 'setUnread'],
    ['components/Sidebar.tsx', 'setUnreadCount'],
  ])('%s sondea con startUnreadPolling y entrega el conteo tal cual a su estado', (file, setter) => {
    const src = readFileSync(path.join(SRC, file), 'utf8')
    expect(src).toContain(`useEffect(() => startUnreadPolling(${setter}), [])`)
    expect(src).not.toMatch(/data\?\.count/)
    expect(src).not.toMatch(/fetch\('\/api\/notifications\/unread-count'\)/)
  })
})

describe('#192 · sondeo del badge: el conteo es de la org activa', () => {
  // Un `window` mínimo: registra listeners y permite disparar eventos.
  const makeTarget = () => {
    const listeners = new Map<string, Set<(e: Event) => void>>()
    return {
      addEventListener: (type: string, fn: (e: Event) => void) => {
        if (!listeners.has(type)) listeners.set(type, new Set())
        listeners.get(type)!.add(fn)
      },
      removeEventListener: (type: string, fn: (e: Event) => void) => listeners.get(type)?.delete(fn),
      emit: (type: string, event: Partial<StorageEvent> = {}) => {
        for (const fn of Array.from(listeners.get(type) ?? [])) fn(event as Event)
      },
      count: () => Array.from(listeners.values()).reduce((n, set) => n + set.size, 0),
    }
  }
  // Promesas que el test resuelve a mano, para controlar el orden de llegada.
  const deferred = () => {
    let resolve!: (v: number | null) => void
    const promise = new Promise<number | null>((r) => (resolve = r))
    return { promise, resolve }
  }
  const flush = () => new Promise((r) => setImmediate(r))

  it('los nombres del evento y de la llave coinciden con los de useActiveContext', () => {
    const src = readFileSync(path.resolve(__dirname, '../../../src/lib/useActiveContext.ts'), 'utf8')
    expect(src).toContain(`const EVT_ORG_CHANGED = '${ACTIVE_ORG_CHANGED_EVENT}'`)
    expect(src).toContain(`const STORAGE_KEY_ORG = '${ACTIVE_ORG_STORAGE_KEY}'`)
  })

  it('pide al arrancar y luego cada intervalo', async () => {
    vi.useFakeTimers()
    try {
      const counts: number[] = []
      let n = 0
      const stop = startUnreadPolling((c) => counts.push(c), { fetchCount: async () => ++n, intervalMs: 1000, target: null })
      await vi.advanceTimersByTimeAsync(0)
      expect(counts).toEqual([1])
      await vi.advanceTimersByTimeAsync(2000)
      expect(counts).toEqual([1, 2, 3])
      stop()
      await vi.advanceTimersByTimeAsync(5000)
      expect(counts).toEqual([1, 2, 3])
    } finally {
      vi.useRealTimers()
    }
  })

  it('al cambiar de compañía el badge vuelve a 0 de inmediato y luego muestra el de la nueva', async () => {
    const target = makeTarget()
    const counts: number[] = []
    const answers = [5, 1]
    const stop = startUnreadPolling((c) => counts.push(c), { fetchCount: async () => answers.shift()!, target, intervalMs: 60_000 })
    await flush()
    expect(counts).toEqual([5]) // compañía A
    target.emit(ACTIVE_ORG_CHANGED_EVENT)
    expect(counts).toEqual([5, 0]) // ya no se ve el 5 de A
    await flush()
    expect(counts).toEqual([5, 0, 1]) // compañía B
    stop()
  })

  it('dos respuestas fuera de orden: la de la compañía anterior llega tarde y se descarta', async () => {
    const target = makeTarget()
    const counts: number[] = []
    const a = deferred()
    const b = deferred()
    const pending = [a, b]
    const stop = startUnreadPolling((c) => counts.push(c), {
      fetchCount: () => pending.shift()!.promise,
      target,
      intervalMs: 60_000,
    })
    target.emit(ACTIVE_ORG_CHANGED_EVENT) // cambia a B con la petición de A aún en vuelo
    b.resolve(1)
    await flush()
    a.resolve(5) // la de A llega después
    await flush()
    expect(counts).toEqual([0, 1])
    expect(counts.at(-1)).toBe(1)
    stop()
  })

  it('la respuesta de la compañía anterior llega ANTES que la de la nueva: tampoco se muestra', async () => {
    const target = makeTarget()
    const counts: number[] = []
    const a = deferred()
    const b = deferred()
    const pending = [a, b]
    const stop = startUnreadPolling((c) => counts.push(c), {
      fetchCount: () => pending.shift()!.promise,
      target,
      intervalMs: 60_000,
    })
    target.emit(ACTIVE_ORG_CHANGED_EVENT) // cambia a B con la petición de A en vuelo
    a.resolve(5) // llega primero la de A: no debe verse ni un instante
    await flush()
    expect(counts).toEqual([0])
    b.resolve(1)
    await flush()
    expect(counts).toEqual([0, 1])
    stop()
  })

  it('dos lecturas de la MISMA compañía que se cruzan: gana la que se pidió después, no la que llega después', async () => {
    const counts: number[] = []
    const first = deferred()
    const second = deferred()
    const pending = [first, second]
    vi.useFakeTimers()
    try {
      const stop = startUnreadPolling((c) => counts.push(c), {
        fetchCount: () => pending.shift()!.promise,
        target: null,
        intervalMs: 1000,
      })
      await vi.advanceTimersByTimeAsync(1000) // segunda lectura con la primera aún en vuelo
      second.resolve(2)
      await vi.advanceTimersByTimeAsync(0)
      first.resolve(5) // la más vieja llega al final
      await vi.advanceTimersByTimeAsync(0)
      expect(counts).toEqual([2])
      stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('cambio de compañía justo antes del tick: dos lecturas de la nueva compañía cruzadas no dejan el conteo viejo', async () => {
    const target = makeTarget()
    const counts: number[] = []
    const a = deferred()
    const b1 = deferred()
    const b2 = deferred()
    const pending = [a, b1, b2]
    vi.useFakeTimers()
    try {
      const stop = startUnreadPolling((c) => counts.push(c), {
        fetchCount: () => pending.shift()!.promise,
        target,
        intervalMs: 1000,
      })
      await vi.advanceTimersByTimeAsync(999)
      target.emit(ACTIVE_ORG_CHANGED_EVENT) // lectura inmediata de B (b1)…
      await vi.advanceTimersByTimeAsync(1) // …y 1 ms después el tick pide otra (b2)
      b2.resolve(2)
      await vi.advanceTimersByTimeAsync(0)
      b1.resolve(5)
      a.resolve(9)
      await vi.advanceTimersByTimeAsync(0)
      expect(counts).toEqual([0, 2])
      stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('tras cambiar de compañía, un 401/500 (null) o un error de red dejan el badge en 0, no en el valor anterior', async () => {
    const target = makeTarget()
    const counts: number[] = []
    const answers: (() => Promise<number | null>)[] = [
      async () => 5,
      async () => null,
      async () => {
        throw new Error('offline')
      },
    ]
    const stop = startUnreadPolling((c) => counts.push(c), { fetchCount: () => answers.shift()!(), target, intervalMs: 60_000 })
    await flush()
    target.emit(ACTIVE_ORG_CHANGED_EVENT)
    await flush()
    target.emit(ACTIVE_ORG_CHANGED_EVENT)
    await flush()
    expect(counts).toEqual([5, 0, 0])
    stop()
  })

  it('cambio de compañía en OTRA pestaña (evento storage de la llave de org) también reinicia; otras llaves no', async () => {
    const target = makeTarget()
    const counts: number[] = []
    let n = 10
    const stop = startUnreadPolling((c) => counts.push(c), { fetchCount: async () => n++, target, intervalMs: 60_000 })
    await flush()
    target.emit('storage', { key: 'baw:active_building_id' })
    await flush()
    expect(counts).toEqual([10])
    target.emit('storage', { key: ACTIVE_ORG_STORAGE_KEY })
    await flush()
    expect(counts).toEqual([10, 0, 11])
    stop()
  })

  it('al detener: quita sus listeners y una respuesta en vuelo ya no se entrega', async () => {
    const target = makeTarget()
    const counts: number[] = []
    const late = deferred()
    const stop = startUnreadPolling((c) => counts.push(c), { fetchCount: () => late.promise, target, intervalMs: 60_000 })
    expect(target.count()).toBe(2)
    stop()
    expect(target.count()).toBe(0)
    late.resolve(9)
    await flush()
    target.emit(ACTIVE_ORG_CHANGED_EVENT)
    expect(counts).toEqual([])
  })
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
