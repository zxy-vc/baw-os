// Contrato de /api/v1/interactions: GET (interactions:read, long-poll del conector) y
// PATCH /:id (interactions:write, cierra la interacción). Es telemetría del pipeline
// Discord/chat: NO pasa por clasificador ni aprobaciones (no hay 202 ni agent_runs).
import { describe, it, expect, vi } from 'vitest'

vi.mock('@/lib/supabase', async () => (await import('./harness')).supabaseMock)

import * as listRoute from '@/app/api/v1/interactions/route'
import * as itemRoute from '@/app/api/v1/interactions/[id]/route'
import { call, ids, ORG_A, ORG_B, AGENT, OTHER_AGENT } from './harness'
import { useWorld, describeRead, describeAuth, knownBug } from './contract'

const ctx = useWorld()
const HUGO_INT = '00000000-0000-4000-8000-000000000401'
const DONE_INT = '00000000-0000-4000-8000-000000000402'
const NOORG_INT = '00000000-0000-4000-8000-000000000403'
const MISSING_INT = '99999999-9999-4999-8999-999999999999'

describe('GET /v1/interactions', () => {
  describeRead(ctx, {
    route: listRoute.GET,
    path: '/interactions',
    scope: 'interactions:read',
    wrongScope: 'interactions:write',
    idsA: [ids.intA1, ids.intA2, ids.intA3], // FIFO: más viejo primero
    idsB: [ids.intB1],
    shape: ['id', 'agent_id', 'org_id', 'channel', 'channel_id', 'interaction_type', 'interaction_id', 'discord_guild_id', 'discord_user_id', 'payload', 'status', 'error', 'created_at', 'completed_at'],
    secretB: 'SECRETO-B',
    filters: [
      { name: 'status=processing', query: { status: 'processing' }, ids: [ids.intA2], idsB: [] },
      { name: 'status=deferred', query: { status: 'deferred' }, ids: [ids.intA1, ids.intA3], idsB: [ids.intB1] },
      { name: 'status CSV (deferred,processing)', query: { status: 'deferred,processing' }, ids: [ids.intA1, ids.intA2, ids.intA3], idsB: [ids.intB1] },
    ],
  })

  it('por defecto solo devuelve deferred/processing (no cerradas)', async () => {
    const w = ctx.w
    w.db.tables.agent_interactions.push({ id: DONE_INT, agent_id: AGENT, org_id: ORG_A, status: 'completed', created_at: '2026-05-01T00:30:00.000Z' })
    const r = await call(listRoute.GET, { path: '/interactions', key: await w.key({ scopes: ['interactions:read'] }) })
    expect(r.json.data.map((x: { id: string }) => x.id)).not.toContain(DONE_INT)
    const closed = await call(listRoute.GET, { path: '/interactions', key: await w.key({ scopes: ['interactions:read'] }), query: { status: 'completed' } })
    expect(closed.json.data.map((x: { id: string }) => x.id)).toEqual([DONE_INT])
  })

  it('status inválido → 400 invalid_status', async () => {
    const key = await ctx.w.key({ scopes: ['interactions:read'] })
    const r = await call(listRoute.GET, { path: '/interactions', key, query: { status: 'x,y' } })
    expect(r.status).toBe(400)
    expect(r.json.error.code).toBe('invalid_status')
  })

  it('cada agente ve solo sus interacciones, aun dentro de la misma org', async () => {
    const w = ctx.w
    w.db.tables.agent_interactions.push({ id: HUGO_INT, agent_id: OTHER_AGENT, org_id: ORG_A, status: 'deferred', payload: { text: 'de Hugo' }, created_at: '2026-05-01T00:30:00.000Z' })
    const alicia = await call(listRoute.GET, { path: '/interactions', key: await w.key({ scopes: ['interactions:read'] }) })
    const hugo = await call(listRoute.GET, { path: '/interactions', key: await w.key({ agent: OTHER_AGENT, scopes: ['interactions:read'] }) })
    expect(alicia.json.data.map((x: { id: string }) => x.id)).not.toContain(HUGO_INT)
    expect(hugo.json.data.map((x: { id: string }) => x.id)).toEqual([HUGO_INT])
  })

  it('mismo agent_id con credencial en otra org NO ve las interacciones de A, ni las que no tienen org', async () => {
    const w = ctx.w
    w.db.tables.agent_interactions.push({ id: NOORG_INT, agent_id: AGENT, org_id: null, status: 'deferred', created_at: '2026-05-01T00:30:00.000Z' })
    const r = await call(listRoute.GET, { path: '/interactions', key: await w.key({ org: ORG_B, scopes: ['interactions:read'] }) })
    expect(r.json.data.map((x: { id: string }) => x.id)).toEqual([ids.intB1])
  })
})

describe('PATCH /v1/interactions/:id', () => {
  const patch = (key: string | undefined, id: string, body?: unknown, extra: Record<string, unknown> = {}) =>
    call(itemRoute.PATCH, { method: 'PATCH', path: `/interactions/${id}`, key, body, ...extra })
  const row = (id: string) => ctx.w.db.rows('agent_interactions', { id })[0]

  describeAuth(ctx, {
    route: itemRoute.PATCH, method: 'PATCH', path: `/interactions/${ids.intA1}`, scope: 'interactions:write',
    wrongScope: 'interactions:read', body: { status: 'completed' },
  })

  it('completed → 200, guarda la respuesta y completed_at, sin tocar auditoría de acciones', async () => {
    const w = ctx.w
    const key = await w.key({ scopes: ['interactions:write'] })
    const r = await patch(key, ids.intA1, { status: 'completed', response: { text: 'listo' } })
    expect(r.status).toBe(200)
    expect(r.json.data).toMatchObject({ id: ids.intA1, agent_id: AGENT, status: 'completed' })
    expect(r.json.data.completed_at).toBeTruthy()
    expect(row(ids.intA1)).toMatchObject({ status: 'completed', response: { text: 'listo' }, error: null })
    // telemetría: no hay run, acción ni aprobación
    expect(w.db.writesTo().map((x) => x.table)).toEqual(['agent_interactions'])
  })

  it('failed → guarda el error (o "unknown error" si no viene)', async () => {
    const key = await ctx.w.key({ scopes: ['interactions:write'] })
    await patch(key, ids.intA1, { status: 'failed', error: 'timeout' })
    await patch(key, ids.intA2, { status: 'failed' })
    expect(row(ids.intA1)).toMatchObject({ status: 'failed', error: 'timeout' })
    expect(row(ids.intA2)).toMatchObject({ status: 'failed', error: 'unknown error' })
  })

  it('status distinto de completed/failed → 400 y no cambia nada', async () => {
    const w = ctx.w
    const key = await w.key({ scopes: ['interactions:write'] })
    for (const status of ['deferred', 'processing', 'received', 'hecho', undefined]) {
      const r = await patch(key, ids.intA1, { status })
      expect(r.status, String(status)).toBe(400)
      expect(r.json.error.code).toBe('invalid_status')
    }
    expect(w.db.writesTo()).toEqual([])
  })

  it('JSON inválido → 400 invalid_json', async () => {
    const key = await ctx.w.key({ scopes: ['interactions:write'] })
    const r = await patch(key, ids.intA1, undefined, { rawBody: '{' })
    expect(r.status).toBe(400)
    expect(r.json.error.code).toBe('invalid_json')
  })

  // BUG: un body JSON `null` pasa `req.json()` y `body.status` lanza TypeError (la ruta no
  // valida que el body sea un objeto): 500 sin código en vez de 400.
  // Fuente: src/app/api/v1/interactions/[id]/route.ts:30-35.
  knownBug(
    'PATCH con body JSON null lanza TypeError (la ruta no valida que sea objeto)',
    async () => {
      const w = ctx.w
      const key = await w.key({ scopes: ['interactions:write'] })
      const r = await patch(key, ids.intA1, undefined, { rawBody: 'null' }).catch(() => ({ status: 0 })) // 0 = la ruta lanzó
      return { status: r.status, interaction: w.db.rows('agent_interactions', { id: ids.intA1 })[0].status }
    },
    (x) => expect(x).toEqual({ status: 0, interaction: 'deferred' }),
    (x) => expect(x).toEqual({ status: 400, interaction: 'deferred' })
  )

  it('una interacción de OTRA org → 404 y NO se modifica', async () => {
    const w = ctx.w
    const key = await w.key({ scopes: ['interactions:write'] })
    const before = JSON.stringify(row(ids.intB1))
    const r = await patch(key, ids.intB1, { status: 'completed', response: { x: 1 } })
    expect(r.status).toBe(404)
    expect(r.json.error.code).toBe('not_found')
    expect(JSON.stringify(row(ids.intB1))).toBe(before)
    expect(w.db.writesTo()).toEqual([])
  })

  it('el mismo agent_id con credencial de la org B tampoco puede cerrar la de A', async () => {
    const key = await ctx.w.key({ org: ORG_B, scopes: ['interactions:write'] })
    const r = await patch(key, ids.intA1, { status: 'completed' })
    expect(r.status).toBe(404)
    expect(row(ids.intA1).status).toBe('deferred')
  })

  it('la interacción de otro agente de la misma org → 404', async () => {
    const w = ctx.w
    w.db.tables.agent_interactions.push({ id: HUGO_INT, agent_id: OTHER_AGENT, org_id: ORG_A, status: 'deferred', created_at: '2026-05-01T00:30:00.000Z' })
    const r = await patch(await w.key({ scopes: ['interactions:write'] }), HUGO_INT, { status: 'completed' })
    expect(r.status).toBe(404)
    expect(row(HUGO_INT).status).toBe('deferred')
  })

  it('no reabre ni sobrescribe una ya cerrada: el segundo PATCH → 404 y conserva la primera respuesta', async () => {
    const key = await ctx.w.key({ scopes: ['interactions:write'] })
    expect((await patch(key, ids.intA1, { status: 'completed', response: { n: 1 } })).status).toBe(200)
    const again = await patch(key, ids.intA1, { status: 'failed', error: 'tarde' })
    expect(again.status).toBe(404)
    expect(row(ids.intA1)).toMatchObject({ status: 'completed', response: { n: 1 }, error: null })
  })

  it('id inexistente (uuid válido) → 404', async () => {
    const key = await ctx.w.key({ scopes: ['interactions:write'] })
    const r = await patch(key, MISSING_INT, { status: 'completed' })
    expect(r.status).toBe(404)
    expect(r.json.error.code).toBe('not_found')
  })

  // BUG: id malformado → 22P02 de Postgres (PK uuid) → 500 query_error en vez de 404/400.
  // Fuente: src/app/api/v1/interactions/[id]/route.ts:38-48.
  knownBug(
    'PATCH con un id que no es uuid responde 500 query_error',
    async () => patch(await ctx.w.key({ scopes: ['interactions:write'] }), 'no-es-uuid', { status: 'completed' }),
    (r) => {
      expect(r.status).toBe(500)
      expect(r.json.error.code).toBe('query_error')
    },
    (r) => expect([400, 404]).toContain(r.status)
  )
})
