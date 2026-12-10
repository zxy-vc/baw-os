// Contrato de GET /api/v1/insights/summary (insights:read): agregados por org.
import { describe, it, expect, vi } from 'vitest'

vi.mock('@/lib/supabase', async () => (await import('./harness')).supabaseMock)

import * as route from '@/app/api/v1/insights/summary/route'
import { call, newWorld, ORG_A, ORG_B } from './harness'
import { useWorld, describeAuth, knownBug } from './contract'

const ctx = useWorld()
const get = (key?: string) => call(route.GET, { path: '/insights/summary', key })

describe('GET /v1/insights/summary', () => {
  describeAuth(ctx, { route: route.GET, method: 'GET', path: '/insights/summary', scope: 'insights:read', wrongScope: 'runs:read', okStatus: [200] })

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
    expect(d.incidents).toEqual({ open_total: 2, open_by_priority: { urgent: 1, medium: 1 } })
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

  it.each(['units', 'payments', 'incidents', 'tasks'])('si falla la lectura de %s → 500 query_error (no un 200 con datos a medias)', async (table) => {
    const w = await newWorld({}, { failReads: new Set([table]) })
    const r = await get(await w.key({ scopes: ['insights:read'] }))
    expect(r.status).toBe(500)
    expect(r.json.error.code).toBe('query_error')
  })

  // BUG: el conteo de contratos activos no revisa `error` (solo los otros cuatro agregados):
  // si esa consulta falla, el resumen responde 200 con contracts.active = 0 — un dato falso
  // que un agente tomaría por real. Fuente: src/app/api/v1/insights/summary/route.ts:32 (el if
  // de errores omite activeContractsRes.error) y :80 (usa ?? 0).
  knownBug(
    'si falla la lectura de contracts, responde 200 con active=0 en vez de 500',
    async () => {
      const w = await newWorld({}, { failReads: new Set(['contracts']) })
      return get(await w.key({ scopes: ['insights:read'] }))
    },
    (r) => {
      expect(r.status).toBe(200)
      expect(r.json.data.contracts).toEqual({ active: 0 })
    },
    (r) => expect(r.status).toBe(500)
  )

  // BUG: el estado 'cancelled' (enum incident_status: open|in_progress|waiting_parts|resolved|
  // cancelled) cuenta como incidencia ABIERTA: solo se excluyen 'resolved' y 'closed', y 'closed'
  // no existe en el enum. Fuente: src/app/api/v1/insights/summary/route.ts:60.
  knownBug(
    'una incidencia cancelled cuenta como abierta en incidents.open_total',
    async () => {
      const w = ctx.w
      w.db.tables.incidents.push({
        id: '00000000-0000-4000-8000-0000000000c1', org_id: ORG_A, unit_id: null, reported_by: null, title: 'Cancelada',
        status: 'cancelled', priority: 'low', created_at: '2026-05-02T00:00:00.000Z',
      })
      return get(await w.key({ scopes: ['insights:read'] }))
    },
    (r) => expect(r.json.data.incidents).toEqual({ open_total: 3, open_by_priority: { urgent: 1, medium: 1, low: 1 } }),
    (r) => expect(r.json.data.incidents.open_total).toBe(2)
  )

  it('una excepción inesperada en la consulta cae en el wrapper: 500 internal_error', async () => {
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
