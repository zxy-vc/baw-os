// Contrato de GET /api/v1/insights/summary (insights:read): agregados por org.
import { describe, it, expect, vi } from 'vitest'

vi.mock('@/lib/supabase', async () => (await import('./harness')).supabaseMock)

import * as route from '@/app/api/v1/insights/summary/route'
import { call, ORG_A, ORG_B } from './harness'
import { useWorld, describeAuth } from './contract'

const ctx = useWorld()
const get = (key?: string) => call(route.GET, { path: '/insights/summary', key })

describe('GET /v1/insights/summary', () => {
  describeAuth(ctx, { route: route.GET, method: 'GET', path: '/insights/summary', scope: 'insights:read', wrongScope: 'runs:read' })

  it('agrega SOLO la org A: unidades, contratos activos, pagos, incidencias abiertas y tareas', async () => {
    const key = await ctx.w.key({ scopes: ['insights:read'] })
    const r = await get(key)
    expect(r.status).toBe(200)
    expect(r.json.success).toBe(true)
    const d = r.json.data
    expect(d.org_id).toBe(ORG_A)
    expect(Number.isNaN(Date.parse(d.generated_at))).toBe(false)
    expect(d.units).toEqual({ total: 3, by_status: { occupied: 1, available: 2 } })
    expect(d.contracts).toEqual({ active: 2 })
    expect(d.payments.by_status).toEqual({
      paid: { count: 1, total: 9000 },
      pending: { count: 1, total: 9000 },
      overdue: { count: 1, total: 12000 },
    })
    // resolved/closed no cuentan como abiertas
    expect(d.incidents).toEqual({ open_total: 2, open_by_priority: { urgent: 1, normal: 1 } })
    expect(d.tasks.by_status).toEqual({ pending: 2, done: 1 })
  })

  it('la org B obtiene sus propias cifras y ninguna de A', async () => {
    const key = await ctx.w.key({ org: ORG_B, scopes: ['insights:read'] })
    const r = await get(key)
    const d = r.json.data
    expect(d.org_id).toBe(ORG_B)
    expect(d.units.total).toBe(2)
    expect(d.contracts.active).toBe(1)
    expect(d.payments.by_status).toEqual({ paid: { count: 1, total: 77777 } })
    expect(d.incidents.open_total).toBe(1)
    expect(d.tasks.by_status).toEqual({ pending: 1 })
  })

  it('A no ve los importes de B', async () => {
    const r = await get(await ctx.w.key({ scopes: ['insights:read'] }))
    expect(JSON.stringify(r.json)).not.toContain('77777')
  })

  it('una org vacía devuelve ceros, no error', async () => {
    const ORG_C = '00000000-0000-4000-8000-00000000000c'
    const r = await get(await ctx.w.key({ org: ORG_C, scopes: ['insights:read'] }))
    expect(r.status).toBe(200)
    expect(r.json.data).toMatchObject({
      units: { total: 0, by_status: {} }, contracts: { active: 0 }, payments: { by_status: {} },
      incidents: { open_total: 0, open_by_priority: {} }, tasks: { by_status: {} },
    })
  })

  it('un error de consulta devuelve 500 query_error (no un 200 con datos a medias)', async () => {
    const w = ctx.w
    const key = await w.key({ scopes: ['insights:read'] })
    const orig = w.db.from
    w.db.from = (t: string) => {
      if (t === 'payments') throw new Error('boom')
      return orig(t)
    }
    const r = await get(key)
    expect(r.status).toBe(500)
    expect(r.json.error.code).toBe('internal_error')
  })

  it('leer no escribe nada', async () => {
    await get(await ctx.w.key({ scopes: ['insights:read'] }))
    expect(ctx.w.db.writesTo()).toEqual([])
  })
})
