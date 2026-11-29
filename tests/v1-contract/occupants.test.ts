// Contrato de /api/v1/occupants (GET occupants:read · POST occupants:write → occupant.create).
import { describe, it, expect, vi } from 'vitest'

vi.mock('@/lib/supabase', async () => (await import('./harness')).supabaseMock)

import * as route from '@/app/api/v1/occupants/route'
import { call, ids, ORG_A } from './harness'
import { useWorld, describeRead, describeWrite } from './contract'

const ctx = useWorld()

describe('GET /v1/occupants', () => {
  describeRead(ctx, {
    route: route.GET,
    path: '/occupants',
    scope: 'occupants:read',
    wrongScope: 'occupants:write',
    idsA: [ids.occA3, ids.occA2, ids.occA1],
    idsB: [ids.occB1],
    shape: ['id', 'org_id', 'name', 'phone', 'email', 'type', 'notes', 'rfc', 'requiere_factura', 'created_at'],
    secretB: 'SECRETO-B',
    filters: [{ name: 'type=str', query: { type: 'str' }, ids: [ids.occA2], idsB: [] }],
  })

  it('el RFC de un inquilino de la org B no se filtra a la org A', async () => {
    const key = await ctx.w.key({ scopes: ['occupants:read'] })
    const r = await call(route.GET, { path: '/occupants', key })
    expect(JSON.stringify(r.json)).not.toContain('XAXX010101000')
  })
})

describe('POST /v1/occupants', () => {
  describeWrite(ctx, {
    route: route.POST,
    path: '/occupants',
    scope: 'occupants:write',
    wrongScope: 'occupants:read',
    actionType: 'occupant.create',
    endpoint: '/v1/occupants',
    entityTable: 'occupants',
    entityType: 'occupant',
    body: () => ({ name: 'Dora Pérez', phone: '5554', email: 'dora@a.test', type: 'ltr', rfc: 'PEPD800101AAA', requiere_factura: true }),
    altBody: () => ({ name: 'Efraín Gómez' }),
    invalidBodies: [
      { name: 'sin name', body: {} },
      { name: 'name en blanco', body: { name: '  ' } },
      { name: 'body que no es objeto', body: null },
    ],
    defaultAtL2: 'REQUIRE_APPROVAL',
    autoPolicy: { autonomy_level: 2, per_action: { 'occupant.create': 'AUTO' } },
    checkCreated: (row, body) => {
      expect(row).toMatchObject({ name: body.name, phone: '5554', type: 'ltr', rfc: 'PEPD800101AAA', requiere_factura: true })
    },
  })

  it('type inválido se normaliza a "both" y requiere_factura default es false', async () => {
    const w = ctx.w
    const key = await w.key({ scopes: ['occupants:write'] })
    w.policy(ORG_A, 'alicia-ops', { autonomy_level: 2, per_action: { 'occupant.create': 'AUTO' } })
    const r = await call(route.POST, { method: 'POST', path: '/occupants', key, body: { name: 'Fer', type: 'otro' } })
    expect(r.status).toBe(200)
    expect(w.db.rows('occupants', { id: r.json.data.id })[0]).toMatchObject({ type: 'both', requiere_factura: false })
  })
})
