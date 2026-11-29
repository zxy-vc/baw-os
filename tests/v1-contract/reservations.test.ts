// Contrato de /api/v1/reservations (solo GET reservations:read).
// reservations usa organization_id (no org_id): el doble valida las columnas contra la
// migración 20260329010000_reservations.sql, así que un select con columnas fantasma
// (el bug histórico de org_id/guest_id/nights…) falla aquí con 500.
import { describe, it, expect, vi } from 'vitest'

vi.mock('@/lib/supabase', async () => (await import('./harness')).supabaseMock)

import * as route from '@/app/api/v1/reservations/route'
import { call, ids } from './harness'
import { useWorld, describeRead } from './contract'

const ctx = useWorld()

describe('GET /v1/reservations', () => {
  describeRead(ctx, {
    route: route.GET,
    path: '/reservations',
    scope: 'reservations:read',
    wrongScope: 'units:read',
    idsA: [ids.resA3, ids.resA2, ids.resA1],
    idsB: [ids.resB1],
    shape: ['id', 'organization_id', 'unit_id', 'guest_name', 'check_in', 'check_out', 'guests_count', 'price_per_night', 'total_price', 'status', 'payment_status', 'channel', 'external_id', 'created_at'],
    secretB: 'SECRETO-B',
    filters: [
      { name: 'status=confirmed', query: { status: 'confirmed' }, ids: [ids.resA3, ids.resA1], idsB: [ids.resB1] },
      { name: 'unit_id', query: { unit_id: ids.unitA2 }, ids: [ids.resA2, ids.resA1], idsB: [] },
      { name: 'from_date (check_in >=)', query: { from_date: '2026-07-01' }, ids: [ids.resA3, ids.resA2], idsB: [] },
    ],
  })

  it('filtra por organization_id: toda fila devuelta es de la org de la credencial', async () => {
    const key = await ctx.w.key({ scopes: ['reservations:read'] })
    const r = await call(route.GET, { path: '/reservations', key })
    expect(r.json.data.length).toBeGreaterThan(0)
    expect(new Set(r.json.data.map((x: { organization_id: string }) => x.organization_id))).toEqual(
      new Set(['00000000-0000-4000-8000-00000000000a'])
    )
  })

  it('filtrar por la unidad de la org B no devuelve nada a la org A', async () => {
    const key = await ctx.w.key({ scopes: ['reservations:read'] })
    const r = await call(route.GET, { path: '/reservations', key, query: { unit_id: ids.unitB1 } })
    expect(r.json.data).toEqual([])
  })
})
