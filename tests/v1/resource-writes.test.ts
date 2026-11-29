import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { makeFakeSupabase, type Row } from '../helpers/fake-supabase'
import { hashApiKey } from '@/lib/agents/auth'
import { dispatchApprovedAction } from '@/lib/agents/v1/dispatcher'
import { POST as createReservation } from '@/app/api/v1/reservations/route'
import { PATCH as cancelReservation } from '@/app/api/v1/reservations/[id]/route'
import { PATCH as patchIncident } from '@/app/api/v1/incidents/[id]/route'
import { PATCH as patchTask } from '@/app/api/v1/tasks/[id]/route'
import { PATCH as patchUnit } from '@/app/api/v1/units/[id]/route'
import { PATCH as patchContract } from '@/app/api/v1/contracts/[id]/route'
import { POST as grantAsHuman } from '@/app/api/admin/approvals/[id]/grant/route'
import { POST as denyAsHuman } from '@/app/api/admin/approvals/[id]/deny/route'
import { POST as grantAsAgent } from '@/app/api/v1/approvals/[id]/grant/route'
import { POST as denyAsAgent } from '@/app/api/v1/approvals/[id]/deny/route'
import { POST as resolveViaDiscord } from '@/app/api/agents/discord-interactions/route'

const fixture = vi.hoisted(() => ({
  db: null as ReturnType<typeof makeFakeSupabase> | null,
  adminOrg: 'org-a',
}))
vi.mock('@/lib/supabase', () => ({ createServiceClient: () => fixture.db }))
vi.mock('@/lib/admin-auth', () => ({
  requireAdminCaller: async () => ({ ok: true, orgId: fixture.adminOrg, userId: A2 }),
}))
vi.mock('@/lib/agents/discord-verify', () => ({
  verifyDiscordRequest: async (req: Request) => ({ valid: true, rawBody: await req.text() }),
}))

const A = '10000000-0000-4000-8000-000000000001'
const B = '10000000-0000-4000-8000-000000000002'
const A2 = '10000000-0000-4000-8000-000000000003'
const TOKEN_A = 'sk_test_agent_org_a'
const TOKEN_B = 'sk_test_agent_org_b'
const AGENT = 'test-agent'
let tables: Record<string, Row[]>

beforeEach(async () => {
  fixture.adminOrg = 'org-a'
  tables = {
    units: [
      { id: A, org_id: 'org-a', archived_at: null },
      { id: B, org_id: 'org-b', archived_at: null },
    ],
    occupants: [
      { id: A, org_id: 'org-a' },
      { id: B, org_id: 'org-b' },
    ],
    agent_credentials: await Promise.all([TOKEN_A, TOKEN_B].map(async (token, index) => ({
      id: `cred-${index}`, agent_id: AGENT, org_id: index === 0 ? 'org-a' : 'org-b', status: 'active',
      api_key_prefix: token.slice(0, 12), api_key_hash: await hashApiKey(token),
      scopes: ['reservations:write', 'incidents:write', 'tasks:write', 'units:write', 'contracts:write'],
    }))),
    agent_policies: [{ org_id: 'org-a', agent_id: AGENT, autonomy_level: 2 }],
    reservations: [],
    reservation_holds: [],
    contracts: [],
    unit_blocks: [],
    idempotency_keys: [],
    agent_approvals: [],
    agent_runs: [],
    agent_actions: [],
  }
  fixture.db = makeFakeSupabase(tables)
})

function request(
  path: string,
  body: unknown,
  { token = TOKEN_A as string | null, key = 'request-1', trigger = 'auto', method = 'PATCH' } = {},
) {
  const headers = new Headers({ 'content-type': 'application/json', 'x-baw-trigger': trigger })
  if (token) headers.set('authorization', `Bearer ${token}`)
  if (key) headers.set('idempotency-key', key)
  return new NextRequest(`http://local/api/v1/${path}`, { method, headers, body: JSON.stringify(body) })
}

function pendingApproval(approval: Row) {
  // Valores por defecto del schema que el Supabase en memoria no genera.
  approval.status ??= 'pending'
  approval.expires_at ??= '2099-01-01T00:00:00.000Z'
  return approval
}

async function executeApproval(approval: Row, payload = approval.payload as Row) {
  pendingApproval(approval)
  const original = approval.payload
  approval.payload = payload
  try {
    return await dispatchApprovedAction({
      approvalId: approval.id as string,
      orgId: approval.org_id as string,
      agentId: approval.agent_id as string,
      actionType: approval.action_type as string,
      payload,
      resolvedBy: A2,
    })
  } finally {
    approval.payload = original
  }
}

const booking = {
  unit_id: A, guest_name: 'Visita de prueba', check_in: '2030-05-01', check_out: '2030-05-04',
  price_per_night: 70, total_price: 210,
}
const create = (body: unknown = booking, options?: Parameters<typeof request>[2]) =>
  createReservation(request('reservations', body, { ...options, method: 'POST' }))
const cancel = (id: string, options?: Parameters<typeof request>[2], body: unknown = {}) =>
  cancelReservation(request(`reservations/${id}`, body, options))

describe('escrituras de reservaciones v1', () => {
  it('exige credencial y scope de escritura tanto al crear como al cancelar', async () => {
    expect((await create(booking, { token: null })).status).toBe(401)
    expect((await cancel(A, { token: null })).status).toBe(401)
    tables.agent_credentials[0].scopes = ['reservations:read']
    expect((await create()).status).toBe(403)
    expect((await cancel(A)).status).toBe(403)
    expect(tables.agent_approvals).toHaveLength(0)
  })

  it('encola solo una aprobación con reintentos simultáneos aun con trigger humano y L4', async () => {
    Object.assign(tables.agent_policies[0], {
      autonomy_level: 4, per_action: { 'reservation.create': 'AUTO', 'reservation.cancel': 'LOG' },
    })
    const responses = await Promise.all([create(booking, { trigger: 'human' }), create(booking, { trigger: 'human' })])
    expect(responses.some((res) => res.status === 202)).toBe(true)
    expect(responses.every((res) => [202, 409].includes(res.status))).toBe(true)
    const repeat = await create(booking, { trigger: 'human' })
    expect(repeat.status).toBe(202)
    expect(await repeat.json()).toEqual(await responses.find((res) => res.status === 202)!.json())
    expect(tables.agent_approvals).toHaveLength(1)
    const approval = tables.agent_approvals[0]
    expect(approval).toMatchObject({ org_id: 'org-a', action_type: 'reservation.create', payload: booking })
    expect(tables.reservations).toHaveLength(0)
    expect(tables.agent_actions).toHaveLength(0)

    expect((await executeApproval(approval)).ok).toBe(true)
    expect((await executeApproval(approval)).ok).toBe(true)
    expect(tables.reservations).toHaveLength(1)
    expect(tables.reservations[0]).toMatchObject({
      organization_id: 'org-a', status: 'confirmed', payment_status: 'pending', amount_paid: 0, created_by_agent_id: AGENT,
    })

    const reservationId = '20000000-0000-4000-8000-000000000001'
    tables.reservations[0].id = reservationId
    const pending = await cancel(reservationId, { trigger: 'human', key: 'cancel' })
    expect(pending.status).toBe(202)
    expect((await cancel(reservationId, { key: 'cancel' })).status).toBe(202)
    expect(tables.agent_approvals).toHaveLength(2)
    expect(tables.reservations[0].status).toBe('confirmed')
    const cancelApproval = tables.agent_approvals[1]
    expect(cancelApproval).toMatchObject({ action_type: 'reservation.cancel', payload: { id: reservationId } })
    expect((await executeApproval(cancelApproval)).ok).toBe(true)
    expect((await executeApproval(cancelApproval)).ok).toBe(true)
    expect(tables.reservations[0]).toMatchObject({ status: 'cancelled', payment_status: 'pending', amount_paid: 0 })
  })

  it('comprueba disponibilidad con contratos al encolar y vuelve a comprobar al aprobar', async () => {
    const contract = {
      unit_id: A, org_id: 'org-a', status: 'active', start_date: '2030-04-01', end_date: '2030-05-01', archived_at: null,
    }
    tables.contracts.push(contract)
    expect((await create()).status).toBe(409)
    expect(tables.agent_approvals).toHaveLength(0)
    tables.contracts.length = 0
    expect((await create(booking, { key: 'new-attempt' })).status).toBe(202)
    tables.contracts.push(contract)
    expect((await executeApproval(tables.agent_approvals[0])).ok).toBe(false)
    expect(tables.reservations).toHaveLength(0)
  })

  it('aísla unidades, contactos, reservaciones e idempotencia entre organizaciones', async () => {
    tables.reservations.push({ id: B, unit_id: B, organization_id: 'org-b', status: 'confirmed' })
    expect((await create({ ...booking, unit_id: B }, { key: 'cross-org' })).status).toBe(404)
    expect((await create({ ...booking, occupant_id: B }, { key: 'foreign-contact' })).status).toBe(404)
    expect((await cancel(B, { key: 'cancel' })).status).toBe(404)
    expect(tables.agent_approvals).toHaveLength(0)

    expect((await create()).status).toBe(202)
    expect((await create({ ...booking, unit_id: B }, { token: TOKEN_B })).status).toBe(202)
    expect(tables.agent_approvals).toHaveLength(2)
    expect((await executeApproval(tables.agent_approvals[0], { ...booking, unit_id: B })).ok).toBe(false)
    expect((await executeApproval(tables.agent_approvals[0], { ...booking, occupant_id: B })).ok).toBe(false)
    expect((await executeApproval({ ...tables.agent_approvals[0], action_type: 'reservation.cancel' }, { id: B })).ok)
      .toBe(false)
    expect(tables.reservations).toEqual([{ id: B, unit_id: B, organization_id: 'org-b', status: 'confirmed' }])
  })

  it('rechaza campos de pago y cambios de id y detecta reuso de clave en otro recurso', async () => {
    tables.reservations.push(
      { id: A, organization_id: 'org-a', status: 'confirmed' },
      { id: A2, organization_id: 'org-a', status: 'confirmed' },
    )
    expect((await create({ ...booking, payment_status: 'paid' }, { key: 'payment-field' })).status).toBe(400)
    expect((await cancel(A, { key: 'body-id' }, { id: B })).status).toBe(400)
    expect((await cancel(A)).status).toBe(202)
    expect((await cancel(A2)).status).toBe(409)
    expect(tables.agent_approvals).toHaveLength(1)
  })
})

function expectAudit(actionType: string, id = A, entityType = actionType.split('.')[0]) {
  expect(tables.agent_actions.at(-1)).toMatchObject({
    org_id: 'org-a', agent_id: AGENT, action_type: actionType, entity_type: entityType, entity_id: id,
  })
}

describe('PATCH /v1/incidents/:id', () => {
  const status = { action: 'incident.update_status', status: 'in_progress' }
  const assignee = { action: 'incident.assign', assigned_to: 'Equipo local', assigned_phone: '+520000000000' }
  const resolve = { action: 'incident.resolve' }
  const patch = (body: unknown, id = A, options?: Parameters<typeof request>[2]) =>
    patchIncident(request(`incidents/${id}`, body, options))

  beforeEach(() => {
    tables.incidents = [{ id: A, org_id: 'org-a', status: 'open' }, { id: B, org_id: 'org-b', status: 'open' }]
  })

  it('exige credencial y scope y audita cambios AUTO y LOG con reintento idempotente', async () => {
    expect((await patch(status, A, { token: null })).status).toBe(401)
    tables.agent_credentials[0].scopes = ['incidents:read']
    expect((await patch(status)).status).toBe(403)
    tables.agent_credentials[0].scopes = ['incidents:write']

    for (const body of [status, assignee, resolve]) {
      const options = { key: body.action }
      const res = await patch(body, A, options)
      expect(res.status).toBe(200)
      expect(await (await patch(body, A, options)).json()).toEqual(await res.json())
      expectAudit(body.action)
    }

    expect(tables.agent_actions).toHaveLength(3)
    expect(tables.agent_approvals).toHaveLength(0)
    expect(tables.incidents[0]).toMatchObject({
      status: 'resolved', resolved_at: expect.any(String), assigned_to: assignee.assigned_to, assigned_phone: assignee.assigned_phone,
    })
  })

  it('revalida la org y la lista blanca por acción al encolar y ejecutar una aprobación', async () => {
    tables.agent_policies[0].autonomy_level = 1
    expect((await patch(assignee, B, { key: 'org-b' })).status).toBe(404)
    expect((await patch({ ...assignee, status: 'resolved' }, A, { key: 'mixed' })).status).toBe(400)
    expect((await patch({ ...status, status: 'resolved' }, A, { key: 'wrong-action' })).status).toBe(400)
    expect((await patch(assignee)).status).toBe(202)
    expect((await patch(assignee)).status).toBe(202)
    expect(tables.agent_actions).toHaveLength(0)
    expect(tables.agent_approvals).toHaveLength(1)

    const approval = tables.agent_approvals[0]
    expect(approval).toMatchObject({ org_id: 'org-a', action_type: assignee.action, payload: { id: A } })
    expect((await executeApproval(approval, { id: B, assigned_to: 'otro equipo' })).ok).toBe(false)
    expect((await executeApproval(approval, { id: A, assigned_to: 'otro equipo', status: 'resolved' })).ok).toBe(false)
    expect((await executeApproval(approval)).ok).toBe(true)
    expect(tables.incidents[1]).toEqual({ id: B, org_id: 'org-b', status: 'open' })
    expect(tables.incidents[0]).toMatchObject({ status: 'open', assigned_to: assignee.assigned_to })
  })

  it.each([status, assignee, resolve])('despacha $action por las mismas reglas', async (body) => {
    tables.agent_policies[0].per_action = { [body.action]: 'REQUIRE_APPROVAL' }
    expect((await patch(body)).status).toBe(202)
    const approval = tables.agent_approvals[0]
    expect((await executeApproval(approval, { ...body, id: B })).ok).toBe(false)
    expect((await executeApproval(approval)).ok).toBe(true)
  })
})

describe('PATCH /v1/tasks/:id', () => {
  const update = { action: 'task.update', title: 'Inspeccionar', due_date: '2030-05-01', status: 'in_progress' }
  const assign = { action: 'task.assign', assigned_to: 'Equipo local' }
  const complete = { action: 'task.complete' }
  const patch = (body: unknown, id = A, options?: Parameters<typeof request>[2]) =>
    patchTask(request(`tasks/${id}`, body, options))

  beforeEach(() => {
    tables.tasks = [{ id: A, org_id: 'org-a', status: 'pending' }, { id: B, org_id: 'org-b', status: 'pending' }]
  })

  it('exige credencial y scope y audita cambios AUTO y LOG con reintento idempotente', async () => {
    expect((await patch(update, A, { token: null })).status).toBe(401)
    tables.agent_credentials[0].scopes = ['tasks:read']
    expect((await patch(update)).status).toBe(403)
    tables.agent_credentials[0].scopes = ['tasks:write']

    for (const body of [update, assign, complete]) {
      const options = { key: body.action }
      const res = await patch(body, A, options)
      expect(res.status).toBe(200)
      expect(await (await patch(body, A, options)).json()).toEqual(await res.json())
      expectAudit(body.action)
    }

    expect(tables.agent_actions).toHaveLength(3)
    expect(tables.agent_approvals).toHaveLength(0)
    expect(tables.tasks[0]).toMatchObject({
      title: update.title, due_date: update.due_date, assigned_to: assign.assigned_to, status: 'done',
    })
  })

  it('bloquea cambios cruzados, relink de entidades y completar bajo otra acción', async () => {
    expect((await patch(update, B, { key: 'cross-org' })).status).toBe(404)
    expect((await patch({ ...update, entity_type: 'unit', entity_id: B }, A, { key: 'relink' })).status).toBe(400)
    expect((await patch({ ...update, status: 'done' }, A, { key: 'wrong-action' })).status).toBe(400)
    expect(tables.tasks[1]).toEqual({ id: B, org_id: 'org-b', status: 'pending' })
    expect(tables.agent_actions).toHaveLength(0)
  })

  it.each([update, assign, complete])('encola una vez y revalida $action en el dispatcher', async (body) => {
    tables.agent_policies[0].per_action = { [body.action]: 'REQUIRE_APPROVAL' }
    expect((await patch(body)).status).toBe(202)
    expect((await patch(body)).status).toBe(202)
    expect(tables.agent_approvals).toHaveLength(1)
    expect(tables.agent_actions).toHaveLength(0)
    const approval = tables.agent_approvals[0]
    expect(approval).toMatchObject({ org_id: 'org-a', action_type: body.action, payload: { id: A } })
    expect((await executeApproval(approval, { ...body, id: B })).ok).toBe(false)
    expect((await executeApproval(approval, { ...body, id: A, org_id: 'org-b' })).ok).toBe(false)
    expect((await executeApproval(approval)).ok).toBe(true)
  })
})

describe('PATCH /v1/units/:id', () => {
  const metadata = { action: 'unit.update_metadata', notes: 'Pasillo interior', amenities: ['Wifi'] }
  const status = { action: 'unit.update_status', status: 'maintenance' }
  const pricing = { action: 'unit.update_pricing', base_rate_mxn: 1400, cleaning_fee_mxn: 0 }
  const patch = (body: unknown, id = A, options?: Parameters<typeof request>[2]) =>
    patchUnit(request(`units/${id}`, body, options))

  it('exige credencial y scope y audita metadata AUTO solo una vez', async () => {
    expect((await patch(metadata, A, { token: null })).status).toBe(401)
    tables.agent_credentials[0].scopes = ['units:read']
    expect((await patch(metadata)).status).toBe(403)
    tables.agent_credentials[0].scopes = ['units:write']
    expect((await patch(metadata, B, { key: 'other-org' })).status).toBe(404)
    expect((await patch({ ...metadata, base_rate_mxn: 1400 }, A, { key: 'price-field' })).status).toBe(400)
    expect((await patch({ ...metadata, status: 'maintenance' }, A, { key: 'status-field' })).status).toBe(400)
    const ok = await patch(metadata)
    expect(ok.status).toBe(200)
    expect(await (await patch(metadata)).json()).toEqual(await ok.json())
    expectAudit(metadata.action)
    expect(tables.agent_actions).toHaveLength(1)
    expect(tables.units[0]).toMatchObject({ notes: metadata.notes, amenities: metadata.amenities })
    expect(tables.units[1]).toEqual({ id: B, org_id: 'org-b', archived_at: null })
  })

  it.each([status, pricing])('requiere aprobación de $action aun con L4 y trigger humano', async (body) => {
    Object.assign(tables.agent_policies[0], { autonomy_level: 4, per_action: { [body.action]: 'AUTO' } })
    expect((await patch(body, B, { key: 'other-org', trigger: 'human' })).status).toBe(404)
    expect((await patch(body, A, { trigger: 'human' })).status).toBe(202)
    expect((await patch(body)).status).toBe(202)
    expect(tables.agent_actions).toHaveLength(0)
    expect(tables.units[0]).not.toHaveProperty('updated_at')
    expect(tables.agent_approvals).toHaveLength(1)
    const approval = tables.agent_approvals[0]
    expect(approval).toMatchObject({ org_id: 'org-a', action_type: body.action, payload: { id: A } })
    expect((await executeApproval(approval, { ...body, id: B })).ok).toBe(false)
    expect((await executeApproval(approval, { ...body, id: A, action: metadata.action })).ok).toBe(false)
    expect((await executeApproval(approval)).ok).toBe(true)
    const { action, ...changes } = body
    expect(tables.units[0]).toMatchObject(changes)
    expect(tables.units[1]).toEqual({ id: B, org_id: 'org-b', archived_at: null })
  })

  it('respeta DISABLED y permite encolar metadata con la política de la org', async () => {
    tables.agent_policies[0].autonomy_level = 0
    expect((await patch(status)).status).toBe(403)
    expect(tables.agent_approvals).toHaveLength(0)
    tables.agent_policies[0].autonomy_level = 1
    expect((await patch(metadata, A, { key: 'metadata' })).status).toBe(202)
    const approval = tables.agent_approvals[0]
    expect((await executeApproval(approval, { id: A, status: 'occupied' })).ok).toBe(false)
    expect((await executeApproval(approval, { ...metadata, id: B })).ok).toBe(false)
    expect((await executeApproval(approval)).ok).toBe(true)
  })
})

describe('PATCH /v1/contracts/:id', () => {
  const changes = { monthly_amount: 1200, end_date: '2030-08-01', payment_day: 5 }
  const patch = (body: unknown = changes, id = A, options?: Parameters<typeof request>[2]) =>
    patchContract(request(`contracts/${id}`, body, options))

  beforeEach(() => {
    const terms = { start_date: '2030-05-01', end_date: null, status: 'active', monthly_amount: 1000 }
    tables.contracts = [{ ...terms, id: A, org_id: 'org-a' }, { ...terms, id: B, org_id: 'org-b' }]
  })

  it('exige credencial y scope de escritura', async () => {
    expect((await patch(changes, A, { token: null })).status).toBe(401)
    tables.agent_credentials[0].scopes = ['contracts:read']
    expect((await patch()).status).toBe(403)
    expect(tables.agent_approvals).toHaveLength(0)
  })

  it('encola una vez con L4, trigger humano y override AUTO y conserva el filtro de org al aprobar', async () => {
    Object.assign(tables.agent_policies[0], { autonomy_level: 4, per_action: { 'contract.update': 'AUTO' } })
    expect((await patch(changes, B, { key: 'foreign-org' })).status).toBe(404)
    expect((await patch(changes, A, { trigger: 'human' })).status).toBe(202)
    expect((await patch()).status).toBe(202)
    expect(tables.agent_approvals).toHaveLength(1)
    expect(tables.agent_actions).toHaveLength(0)
    expect(tables.contracts[0]).toMatchObject({ monthly_amount: 1000, end_date: null })

    const approval = tables.agent_approvals[0]
    expect(approval).toMatchObject({ action_type: 'contract.update', org_id: 'org-a', payload: { ...changes, id: A } })
    expect((await executeApproval(approval, { ...changes, id: B })).ok).toBe(false)
    expect((await executeApproval(approval, { id: A, signature_status: 'signed' })).ok).toBe(false)
    expect((await executeApproval(approval)).ok).toBe(true)
    expect(tables.contracts[0]).toMatchObject(changes)
    expect(tables.contracts[1]).toMatchObject({ monthly_amount: 1000, end_date: null, status: 'active' })
  })

  it('valida fechas contra el contrato actual y rechaza cambios de firma, estado o relaciones', async () => {
    expect((await patch({ end_date: '2030-04-30' })).status).toBe(400)
    for (const field of ['status', 'signature_status', 'occupant_id', 'unit_id', 'org_id']) {
      expect((await patch({ ...changes, [field]: B }, A, { key: field })).status).toBe(400)
    }
    expect(tables.agent_approvals).toHaveLength(0)
    expect((await patch({ end_date: '2030-05-01' }, A, { key: 'valid-dates' })).status).toBe(202)
    tables.contracts[0].start_date = '2030-05-02'
    expect((await executeApproval(tables.agent_approvals[0])).ok).toBe(false)
    expect(tables.contracts[0].end_date).toBeNull()
  })
})

describe('resolución de aprobaciones de los writes nuevos', () => {
  const pricing = { action: 'unit.update_pricing', base_rate_mxn: 1100 }
  let approval: Row

  beforeEach(async () => {
    expect((await patchUnit(request(`units/${A}`, pricing))).status).toBe(202)
    approval = pendingApproval(tables.agent_approvals[0])
  })

  const human = (route: typeof grantAsHuman | typeof denyAsHuman, id: string) => route(
    new NextRequest(`http://local/api/admin/approvals/${id}/${route === grantAsHuman ? 'grant' : 'deny'}`, { method: 'POST' }),
    { params: Promise.resolve({ id }) },
  )

  it('la resolución exige una sesión de la misma org incluso ante credenciales legacy y botones Discord', async () => {
    const id = '30000000-0000-4000-8000-000000000001'
    approval.id = id
    fixture.adminOrg = 'org-b'
    expect((await human(grantAsHuman, id)).status).toBe(404)
    expect((await human(denyAsHuman, id)).status).toBe(404)

    tables.agent_credentials[0].scopes = ['*']
    expect((await grantAsAgent(request(`approvals/${id}/grant`, {}, { method: 'POST' }))).status).toBe(403)
    expect((await denyAsAgent(request(`approvals/${id}/deny`, {}, { method: 'POST' }))).status).toBe(403)

    vi.stubEnv('DISCORD_PUBLIC_KEY', 'synthetic')
    try {
      for (const action of ['grant', 'deny']) {
        const res = await resolveViaDiscord(request('discord-interactions', {
          id: 'test-interaction', type: 3, data: { custom_id: `baw:approval:${action}:${id}` },
          member: { user: { id: 'discord-user' } },
        }, { method: 'POST' }))
        expect((await res.json()).data.content).toContain('Aprobación no encontrada')
      }
    } finally {
      vi.unstubAllEnvs()
    }

    expect(approval.status).toBe('pending')
    expect(tables.units[0]).not.toHaveProperty('base_rate_mxn')
  })

  it('revalida revocación, expiración, pérdida de scope y DISABLED de la solicitud pendiente', async () => {
    const id = approval.id as string
    const credential = tables.agent_credentials[0]
    credential.status = 'revoked'
    expect((await human(grantAsHuman, id)).status).toBe(403)
    credential.status = 'active'
    credential.expires_at = '2000-01-01T00:00:00Z'
    expect((await human(grantAsHuman, id)).status).toBe(403)
    credential.expires_at = null
    credential.scopes = ['units:read']
    expect((await human(grantAsHuman, id)).status).toBe(403)
    credential.scopes = ['units:write']
    tables.agent_policies[0].autonomy_level = 0
    expect((await human(grantAsHuman, id)).status).toBe(403)
    tables.agent_policies[0].autonomy_level = 2
    tables.agent_policies[0].per_action = { [pricing.action]: 'DISABLED' }
    expect((await human(grantAsHuman, id)).status).toBe(403)
    expect(approval.status).toBe('pending')
    expect(tables.units[0]).not.toHaveProperty('base_rate_mxn')
    expect(tables.agent_actions).toHaveLength(0)
  })

  it('una falla de lectura de políticas conserva la aprobación pendiente', async () => {
    const db = fixture.db!
    const from = db.from.bind(db)
    vi.spyOn(db, 'from').mockImplementation((table) => {
      const query = from(table)
      if (table === 'agent_policies') {
        query.then = (resolve, reject) =>
          Promise.resolve({ data: null, error: { message: 'unavailable' } }).then(resolve, reject)
      }
      return query
    })
    expect((await human(grantAsHuman, approval.id as string)).status).toBe(500)
    expect(approval.status).toBe('pending')
    expect(tables.units[0]).not.toHaveProperty('base_rate_mxn')
  })

  it('solo permite una transición al competir grant/deny y reintenta un grant exitoso sin otra escritura', async () => {
    const id = approval.id as string
    const [grant, deny] = await Promise.all([human(grantAsHuman, id), human(denyAsHuman, id)])
    expect([grant.status, deny.status].sort()).toEqual([200, 409])
    if (deny.status === 200) {
      expect(approval.status).toBe('denied')
      expect(tables.units[0]).not.toHaveProperty('base_rate_mxn')
      expect((await human(grantAsHuman, id)).status).toBe(409)
    } else {
      expect(approval.status).toBe('granted')
      expect(tables.units[0].base_rate_mxn).toBe(pricing.base_rate_mxn)
    }

    // Un grant que ganó queda disponible al repetir la misma resolución.
    if (approval.status === 'denied') approval.status = 'pending'
    const granted = await human(grantAsHuman, id)
    expect(granted.status).toBe(200)
    expect(await (await human(grantAsHuman, id)).json()).toEqual(await granted.json())
    expect(tables.agent_actions).toHaveLength(1)
    expect(tables.agent_actions[0]).toMatchObject({ org_id: 'org-a', action_type: pricing.action })
  })

  it('una segunda aprobación simultánea no ejecuta ni audita otra vez', async () => {
    const id = approval.id as string
    const [first, second] = await Promise.all([human(grantAsHuman, id), human(grantAsHuman, id)])
    expect([first.status, second.status]).toContain(200)
    expect([first.status, second.status].every((status) => [200, 409].includes(status))).toBe(true)
    expect((await human(grantAsHuman, id)).status).toBe(200)
    expect(approval).toMatchObject({ status: 'granted', result: { id: A } })
    expect(tables.agent_actions).toHaveLength(1)
  })
})
