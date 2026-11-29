// Contrato de /api/v1/contracts (GET contracts:read · POST contracts:write → contract.create).
// Es el REGISTRO del contrato en la DB; la firma (contract.sign) no está expuesta en v1.
import { describe, it, expect, vi } from 'vitest'

vi.mock('@/lib/supabase', async () => (await import('./harness')).supabaseMock)

import * as route from '@/app/api/v1/contracts/route'
import { call, ids, ORG_A } from './harness'
import { useWorld, describeRead, describeWrite, describeForeignRefs } from './contract'

const ctx = useWorld()
const MISSING = '99999999-9999-4999-8999-999999999999'
const valid = () => ({
  unit_id: ids.unitA2, occupant_id: ids.occA2,
  start_date: '2026-09-01', end_date: '2027-08-31', monthly_amount: 8500,
})

describe('GET /v1/contracts', () => {
  describeRead(ctx, {
    route: route.GET,
    path: '/contracts',
    scope: 'contracts:read',
    wrongScope: 'contracts:write',
    idsA: [ids.contractA3, ids.contractA2, ids.contractA1],
    idsB: [ids.contractB1],
    shape: ['id', 'org_id', 'unit_id', 'occupant_id', 'start_date', 'end_date', 'monthly_amount', 'deposit_amount', 'deposit_paid', 'payment_day', 'status', 'drive_folder_url', 'created_at', 'updated_at'],
    secretB: '77777',
    filters: [
      { name: 'status=active', query: { status: 'active' }, ids: [ids.contractA3, ids.contractA1], idsB: [ids.contractB1] },
      { name: 'unit_id', query: { unit_id: ids.unitA2 }, ids: [ids.contractA2], idsB: [] },
      { name: 'occupant_id', query: { occupant_id: ids.occA3 }, ids: [ids.contractA3], idsB: [] },
    ],
  })

  it('filtrar por la unidad o el inquilino de la org B no devuelve nada a la org A', async () => {
    const key = await ctx.w.key({ scopes: ['contracts:read'] })
    for (const query of [{ unit_id: ids.unitB1 }, { occupant_id: ids.occB1 }] as Record<string, string>[]) {
      const r = await call(route.GET, { path: '/contracts', key, query })
      expect(r.json.data).toEqual([])
    }
  })
})

describe('POST /v1/contracts', () => {
  const autoPolicy = { autonomy_level: 2, per_action: { 'contract.create': 'AUTO' } }
  describeWrite(ctx, {
    route: route.POST,
    path: '/contracts',
    scope: 'contracts:write',
    wrongScope: 'contracts:read',
    actionType: 'contract.create',
    endpoint: '/v1/contracts',
    entityTable: 'contracts',
    entityType: 'contract',
    body: valid,
    altBody: () => ({ ...valid(), unit_id: ids.unitA3, occupant_id: ids.occA3, monthly_amount: 9100 }),
    bodyB: () => ({ ...valid(), unit_id: ids.unitB1, occupant_id: ids.occB1 }),
    altBodyB: () => ({ ...valid(), unit_id: ids.unitB2, occupant_id: ids.occB1, monthly_amount: 1 }),
    invalidBodies: [
      { name: 'sin unit_id', body: { ...valid(), unit_id: undefined } },
      { name: 'sin occupant_id', body: { ...valid(), occupant_id: undefined } },
      { name: 'sin start_date', body: { ...valid(), start_date: undefined } },
      { name: 'sin end_date', body: { ...valid(), end_date: '' } },
      { name: 'monthly_amount = 0', body: { ...valid(), monthly_amount: 0 } },
      { name: 'monthly_amount negativo', body: { ...valid(), monthly_amount: -1 } },
      { name: 'monthly_amount como string', body: { ...valid(), monthly_amount: '8500' } },
    ],
    defaultAtL2: 'REQUIRE_APPROVAL',
    autoPolicy,
    checkCreated: (row, body) => {
      expect(row).toMatchObject({
        unit_id: body.unit_id, occupant_id: body.occupant_id, start_date: '2026-09-01',
        end_date: '2027-08-31', monthly_amount: 8500, payment_day: 5, status: 'active', deposit_amount: null,
      })
    },
  })

  describeForeignRefs(ctx, {
    route: route.POST,
    path: '/contracts',
    scope: 'contracts:write',
    actionType: 'contract.create',
    entityTable: 'contracts',
    autoPolicy,
    cases: [
      {
        name: 'unit_id de otra org',
        foreign: () => ({ ...valid(), unit_id: ids.unitB1 }),
        missing: () => ({ ...valid(), unit_id: MISSING }),
        foreignId: ids.unitB1,
        missingId: MISSING,
      },
      {
        name: 'occupant_id de otra org',
        foreign: () => ({ ...valid(), occupant_id: ids.occB1 }),
        missing: () => ({ ...valid(), occupant_id: MISSING }),
        foreignId: ids.occB1,
        missingId: MISSING,
      },
    ],
  })

  it('un contrato nunca se firma ni termina por este endpoint: status del body no dispara contract.sign', async () => {
    const w = ctx.w
    const key = await w.key({ scopes: ['contracts:write'] })
    w.policy(ORG_A, 'alicia-ops', autoPolicy)
    const r = await call(route.POST, { method: 'POST', path: '/contracts', key, body: { ...valid(), status: 'signed' } })
    expect(r.status).toBe(200)
    // la acción auditada es contract.create, nunca contract.sign
    expect(w.db.rows('agent_actions').map((a) => a.action_type)).toEqual(['contract.create'])
  })
})
