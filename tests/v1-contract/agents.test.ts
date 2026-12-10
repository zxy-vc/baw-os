// Contrato de GET /api/v1/agents (agents:read): catálogo + policy efectiva por org.
import { describe, it, expect, vi } from 'vitest'

vi.mock('@/lib/supabase', async () => (await import('./harness')).supabaseMock)

import * as route from '@/app/api/v1/agents/route'
import { call, ORG_A, ORG_B, AGENT, OTHER_AGENT } from './harness'
import { useWorld, describeAuth } from './contract'

const ctx = useWorld()
const get = (key?: string) => call(route.GET, { path: '/agents', key })
const byId = (rows: { id: string }[], id: string) => rows.find((r) => r.id === id) as Record<string, unknown>

describe('GET /v1/agents', () => {
  describeAuth(ctx, { route: route.GET, method: 'GET', path: '/agents', scope: 'agents:read', wrongScope: 'agents:run' })

  it('200: catálogo ordenado por id, con la forma documentada y sin paginación real', async () => {
    const key = await ctx.w.key({ scopes: ['agents:read'] })
    const r = await get(key)
    expect(r.status).toBe(200)
    expect(r.json.data.map((a: { id: string }) => a.id)).toEqual(['alicia-ops', 'cobranza', 'hugo-cos'])
    expect(r.json.pagination).toEqual({ next_cursor: null, limit: 3 })
    for (const a of r.json.data) {
      expect(Object.keys(a).sort()).toEqual(
        ['active', 'autonomy_level', 'capability_level', 'description', 'display_name', 'domain', 'family', 'feedback_level', 'full_name', 'id', 'is_shared_zxy', 'rate_caps', 'status'].sort()
      )
    }
  })

  it('sin policy el agente se ve en L1 activo (default conservador)', async () => {
    const key = await ctx.w.key({ scopes: ['agents:read'] })
    const r = await get(key)
    expect(byId(r.json.data, AGENT)).toMatchObject({ autonomy_level: 1, active: true, rate_caps: null })
  })

  it('la policy es la de la org del caller: A ve su L3, B ve su L4 y su política inactiva', async () => {
    const w = ctx.w
    w.policy(ORG_A, AGENT, { autonomy_level: 3, per_action: { 'unit.create': 'AUTO' } })
    w.policy(ORG_B, AGENT, { autonomy_level: 4, active: false })
    w.policy(ORG_B, OTHER_AGENT, { autonomy_level: 2 })
    const a = await get(await w.key({ scopes: ['agents:read'] }))
    const b = await get(await w.key({ org: ORG_B, scopes: ['agents:read'] }))
    expect(byId(a.json.data, AGENT)).toMatchObject({ autonomy_level: 3, active: true })
    expect(byId(a.json.data, OTHER_AGENT)).toMatchObject({ autonomy_level: 1 }) // la policy de B no se cuela
    expect(byId(b.json.data, AGENT)).toMatchObject({ autonomy_level: 4, active: false })
    expect(byId(b.json.data, OTHER_AGENT)).toMatchObject({ autonomy_level: 2 })
  })

  it('no expone per_action (qué acciones tiene en AUTO la org) ni ids de credenciales', async () => {
    const w = ctx.w
    w.policy(ORG_A, AGENT, { autonomy_level: 3, per_action: { 'unit.create': 'AUTO' } })
    const r = await get(await w.key({ scopes: ['agents:read'] }))
    const text = JSON.stringify(r.json)
    expect(text).not.toContain('per_action')
    expect(text).not.toContain('unit.create')
    expect(text).not.toContain('api_key')
  })

  it('leer no escribe nada', async () => {
    await get(await ctx.w.key({ scopes: ['agents:read'] }))
    expect(ctx.w.db.writesTo()).toEqual([])
  })
})
