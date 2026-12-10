import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { makeFakeSupabase, type Row } from '../helpers/fake-supabase'
import { hashApiKey } from '@/lib/agents/auth'
import { resourceAuditId } from '@/lib/agents/v1/resource-audit'
import { PATCH as patchIncident } from '@/app/api/v1/incidents/[id]/route'
import { PATCH as patchTask } from '@/app/api/v1/tasks/[id]/route'
import { POST as createTask } from '@/app/api/v1/tasks/route'
import { PATCH as patchUnit } from '@/app/api/v1/units/[id]/route'
import { PATCH as patchContract } from '@/app/api/v1/contracts/[id]/route'
import { POST as grantAsHuman } from '@/app/api/admin/approvals/[id]/grant/route'
import { POST as denyAsHuman } from '@/app/api/admin/approvals/[id]/deny/route'
import { POST as grantAsAgent } from '@/app/api/v1/approvals/[id]/grant/route'
import { POST as denyAsAgent } from '@/app/api/v1/approvals/[id]/deny/route'
import { GET as readAsAgent } from '@/app/api/v1/approvals/[id]/route'
import { GET as listAsAgent } from '@/app/api/v1/approvals/route'
import { POST as resolveViaDiscord } from '@/app/api/agents/discord-interactions/route'

const fixture = vi.hoisted(() => ({
  db: null as ReturnType<typeof makeFakeSupabase> | null,
  adminOrg: 'org-a',
  adminRole: 'pm_owner',
}))
vi.mock('@/lib/supabase', () => ({ createServiceClient: () => fixture.db }))
vi.mock('@/lib/admin-auth', () => ({
  ORG_ADMIN_ROLES: ['pm_owner', 'pm_admin', 'owner', 'admin'],
  requireAdminCaller: async () => ({ ok: true, orgId: fixture.adminOrg, role: fixture.adminRole, userId: A2 }),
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
const DISCORD_USER = '111111111111111111'
let tables: Record<string, Row[]>

afterEach(() => vi.unstubAllEnvs())

beforeEach(async () => {
  fixture.adminOrg = 'org-a'
  fixture.adminRole = 'pm_owner'
  tables = {
    units: [
      { id: A, org_id: 'org-a', archived_at: null },
      { id: B, org_id: 'org-b', archived_at: null },
    ],
    agent_credentials: await Promise.all([TOKEN_A, TOKEN_B].map(async (token, index) => ({
      id: `cred-${index}`, agent_id: AGENT, org_id: index === 0 ? 'org-a' : 'org-b', status: 'active',
      api_key_prefix: token.slice(0, 12), api_key_hash: await hashApiKey(token),
      scopes: ['incidents:write', 'tasks:write', 'units:write', 'contracts:write'],
    }))),
    agent_policies: ['org-a', 'org-b'].map((org_id) => ({ org_id, agent_id: AGENT, autonomy_level: 2 })),
    contracts: [],
    discord_approvers: [{ org_id: 'org-a', discord_user_id: DISCORD_USER }],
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
  { token = TOKEN_A as string | null, key = 'request-1', trigger = 'auto', interactionId = '', method = 'PATCH' } = {},
) {
  const headers = new Headers({ 'content-type': 'application/json', 'x-baw-trigger': trigger })
  if (token) headers.set('authorization', `Bearer ${token}`)
  if (interactionId) headers.set('x-baw-interaction-id', interactionId)
  if (key) headers.set('idempotency-key', key)
  return new NextRequest(`http://local/api/v1/${path}`, { method, headers, body: JSON.stringify(body) })
}

const approvalRows = () => tables.agent_approvals

function archiveDuringEnqueue(resource: Row) {
  const date = '2026-01-01T00:00:00.000Z'
  const db = fixture.db!
  const from = db.from.bind(db)
  vi.spyOn(db, 'from').mockImplementation((table) => {
    const query = from(table)
    if (table === 'agent_approvals') {
      const insert = query.insert
      query.insert = (body) => {
        resource.archived_at = date
        return insert(body)
      }
    }
    return query
  })
}

function grantAndArchiveDuringEnqueue(resource: Row) {
  const db = fixture.db!
  const from = db.from.bind(db)
  let claimed!: () => void
  const claimReady = new Promise<void>((resolve) => { claimed = resolve })
  let grant: Promise<Response> | undefined
  vi.spyOn(db, 'from').mockImplementation((table) => {
    const query = from(table)
    if (table !== 'agent_approvals') return query
    const insert = query.insert
    query.insert = (body) => {
      const execute = query.then.bind(query)
      query.then = (resolve, reject) => execute(async (result) => {
        const inserted = structuredClone(result)
        grant = human(grantAsHuman, String(body.id))
        await claimReady
        return resolve(inserted)
      }, reject)
      return insert(body)
    }
    const update = query.update
    query.update = (body) => {
      if ((body.result as Row | null)?.execution === 'in_progress') {
        const execute = query.then.bind(query)
        query.then = (resolve, reject) => execute((result) => {
          resource.archived_at = '2026-01-01T00:00:00.000Z'
          claimed()
          return resolve(result)
        }, reject)
      }
      return update(body)
    }
    return query
  })
  return () => grant
}

function failNextUnitUpdate(code: string) {
  const db = fixture.db!
  const from = db.from.bind(db)
  let updates = 0
  vi.spyOn(db, 'from').mockImplementation((table) => {
    const query = from(table)
    if (table === 'units') {
      const update = query.update
      query.update = (body) => {
        if (++updates === 1) {
          query.then = (resolve, reject) =>
            Promise.resolve({ data: null, error: { code, message: 'Error de prueba' } }).then(resolve, reject)
        }
        return update(body)
      }
    }
    return query
  })
  return () => updates
}

const human = (route: typeof grantAsHuman | typeof denyAsHuman, id: string, note?: string) => route(
  new NextRequest(`http://local/api/admin/approvals/${id}/${route === grantAsHuman ? 'grant' : 'deny'}`, {
    method: 'POST', body: JSON.stringify({ resolution_note: note }),
  }),
  { params: Promise.resolve({ id }) },
)

async function executeApproval(approval: Row, payload?: Row) {
  const original = approval.payload
  if (payload) approval.payload = { action: approval.action_type, ...payload }
  try {
    return await human(grantAsHuman, approval.id as string)
  } finally {
    approval.payload = original
  }
}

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
    expect(approvalRows()).toHaveLength(0)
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
    expect(approvalRows()).toHaveLength(1)

    const approval = approvalRows()[0]
    expect(approval).toMatchObject({
      org_id: 'org-a', action_type: assignee.action, payload: { id: A },
    })
    expect((await executeApproval(approval, { id: B, assigned_to: 'otro equipo' })).ok).toBe(false)
    expect((await executeApproval(approval, { id: A, assigned_to: 'otro equipo', status: 'resolved' })).ok).toBe(false)
    expect((await executeApproval(approval)).ok).toBe(true)
    expect(tables.incidents[1]).toEqual({ id: B, org_id: 'org-b', status: 'open' })
    expect(tables.incidents[0]).toMatchObject({ status: 'open', assigned_to: assignee.assigned_to })
  })

  it('requiere scope explícito y protege reintentos simultáneos por recurso y org', async () => {
    tables.agent_credentials[0].scopes = ['*']
    expect((await patch(status)).status).toBe(403)
    tables.agent_credentials[0].scopes = ['incidents:write', 'approvals:resolve']
    expect((await patch(status)).status).toBe(403)
    tables.agent_credentials[0].scopes = ['incidents:write']

    const results = await Promise.all([patch(status), patch(status)])
    expect(results.some((result) => result.status === 200)).toBe(true)
    expect(results.every((result) => [200, 409].includes(result.status))).toBe(true)
    expect(tables.agent_actions).toHaveLength(1)
    expect((await patch(status, B)).status).toBe(409)
    expect((await patch(status, B, { token: TOKEN_B })).status).toBe(200)
    expect(tables.agent_actions.map((action) => action.org_id)).toEqual(['org-a', 'org-b'])
  })

  it.each([status, assignee, resolve])('despacha $action por las mismas reglas', async (body) => {
    tables.agent_policies[0].per_action = { [body.action]: 'REQUIRE_APPROVAL' }
    expect((await patch(body)).status).toBe(202)
    const approval = approvalRows()[0]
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
    expect(approvalRows()).toHaveLength(0)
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

  it('aísla las claves de los PATCH de las del POST existente', async () => {
    const created = { title: 'Crear tarea de prueba' }
    const post = (key: string) => createTask(request('tasks', created, { key, method: 'POST' }))
    expect((await patch(update)).status).toBe(200)
    expect((await post('v1-resource:request-1')).status).toBe(409)
    expect((await post('request-1')).status).toBe(200)
    expect((await patch(update)).status).toBe(200)
    expect(tables.tasks).toHaveLength(3)
    expect(tables.agent_actions.map((action) => action.action_type)).toEqual(['task.update', 'task.create'])
  })

  it.each([update, assign, complete])('encola una vez y revalida $action en el dispatcher', async (body) => {
    tables.agent_policies[0].per_action = { [body.action]: 'REQUIRE_APPROVAL' }
    expect((await patch(body)).status).toBe(202)
    expect((await patch(body)).status).toBe(202)
    expect(approvalRows()).toHaveLength(1)
    expect(tables.agent_actions).toHaveLength(0)
    const approval = approvalRows()[0]
    expect(approval).toMatchObject({
      org_id: 'org-a', action_type: body.action, payload: { id: A },
    })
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

  it.each([status, pricing])('encola $action con la política por defecto', async (body) => {
    expect((await patch(body, B, { key: 'other-org' })).status).toBe(404)
    expect((await patch(body)).status).toBe(202)
    expect((await patch(body)).status).toBe(202)
    expect(tables.agent_actions).toHaveLength(0)
    expect(tables.units[0]).not.toHaveProperty('updated_at')
    expect(approvalRows()).toHaveLength(1)
    const approval = approvalRows()[0]
    expect(approval).toMatchObject({
      org_id: 'org-a', action_type: body.action, payload: { id: A },
    })
    expect((await executeApproval(approval, { ...body, id: A, action: metadata.action })).ok).toBe(false)
    expect((await executeApproval(approval, { ...body, id: B })).status).toBe(404)
    expect((await patch(body, A, { key: 'valid-approval' })).status).toBe(202)
    expect((await executeApproval(approvalRows()[1])).ok).toBe(true)
    const { action, ...changes } = body
    expect(tables.units[0]).toMatchObject(changes)
    expect(tables.units[1]).toEqual({ id: B, org_id: 'org-b', archived_at: null })
  })

  it('rechaza una unidad archivada tanto en AUTO como al resolver una orden ya encolada', async () => {
    const queued = await patch(status)
    expect(queued.status).toBe(202)
    tables.units[0].archived_at = '2026-01-01T00:00:00Z'
    expect((await patch(metadata, A, { key: 'archived-auto' })).status).toBe(404)
    expect((await patch(status, A, { key: 'archived-pending' })).status).toBe(404)
    expect((await executeApproval(approvalRows()[0])).status).toBe(404)
    expect(tables.units[0]).not.toHaveProperty('status')
    expect(tables.agent_actions).toHaveLength(0)
  })

  it('cancela la orden si la unidad se archiva antes de confirmar el encolado', async () => {
    archiveDuringEnqueue(tables.units[0])
    expect((await patch(status)).status).toBe(404)
    expect((await patch(status)).status).toBe(404)
    expect(approvalRows()).toMatchObject([{ status: 'canceled', resolved_at: expect.any(String) }])
  })

  it('mantiene cancelada la orden de unidad si otro resolutor ya la reclamó', async () => {
    const grant = grantAndArchiveDuringEnqueue(tables.units[0])
    expect((await patch(status)).status).toBe(404)
    expect((await grant())?.status).toBe(404)
    expect(approvalRows()).toMatchObject([{ status: 'canceled' }])
    expect(tables.units[0]).not.toHaveProperty('status')
  })

  it('respeta DISABLED y permite encolar metadata con la política de la org', async () => {
    tables.agent_policies[0].autonomy_level = 0
    expect((await patch(status)).status).toBe(403)
    expect(approvalRows()).toHaveLength(0)
    tables.agent_policies[0].autonomy_level = 1
    expect((await patch(metadata, A, { key: 'metadata' })).status).toBe(202)
    const approval = approvalRows()[0]
    expect((await executeApproval(approval, { id: A, status: 'occupied' })).ok).toBe(false)
    expect((await executeApproval(approval, { ...metadata, id: B })).status).toBe(404)
    expect((await patch(metadata, A, { key: 'valid-approval' })).status).toBe(202)
    expect((await executeApproval(approvalRows()[1])).ok).toBe(true)
  })
})

describe('PATCH /v1/contracts/:id', () => {
  const changes = { monthly_amount: 1200, deposit_amount: 300, notes: 'Revisión acordada' }
  const patch = (body: unknown = changes, id = A, options?: Parameters<typeof request>[2]) =>
    patchContract(request(`contracts/${id}`, body, options))

  beforeEach(() => {
    const terms = { archived_at: null, start_date: '2030-05-01', end_date: null, status: 'active', monthly_amount: 1000 }
    tables.contracts = [{ ...terms, id: A, org_id: 'org-a' }, { ...terms, id: B, org_id: 'org-b' }]
  })

  it('exige credencial y scope de escritura', async () => {
    expect((await patch(changes, A, { token: null })).status).toBe(401)
    tables.agent_credentials[0].scopes = ['contracts:read']
    expect((await patch()).status).toBe(403)
    expect(approvalRows()).toHaveLength(0)
  })

  it('encola una vez con la política por defecto y conserva el filtro de org al aprobar', async () => {
    expect((await patch(changes, B, { key: 'foreign-org' })).status).toBe(404)
    expect((await patch()).status).toBe(202)
    expect((await patch()).status).toBe(202)
    expect(approvalRows()).toHaveLength(1)
    expect(tables.agent_actions).toHaveLength(0)
    expect(tables.contracts[0]).toMatchObject({ monthly_amount: 1000, end_date: null })

    const approval = approvalRows()[0]
    expect(approval).toMatchObject({
      org_id: 'org-a', action_type: 'contract.update', payload: { id: A },
    })
    expect((await executeApproval(approval, { id: A, signature_status: 'signed' })).ok).toBe(false)
    expect((await executeApproval(approval, { ...changes, id: B })).status).toBe(404)
    expect((await patch(changes, A, { key: 'valid-approval' })).status).toBe(202)
    expect((await executeApproval(approvalRows()[1])).ok).toBe(true)
    expect(tables.contracts[0]).toMatchObject(changes)
    expect(tables.contracts[1]).toMatchObject({ monthly_amount: 1000, end_date: null, status: 'active' })
  })

  it('respeta el origen humano y el override AUTO canónicos', async () => {
    const interactionId = '10000000-0000-4000-8000-000000000004'
    tables.org_members = [{ user_id: A2, org_id: 'org-a', role: 'pm_owner', is_active: true }]
    tables.agent_interactions = [{
      id: interactionId, agent_id: AGENT, org_id: 'org-a', channel: 'app',
      interaction_type: 'chat_message', status: 'deferred', created_at: new Date().toISOString(),
      created_by_user_id: A2,
    }]
    expect((await patch(changes, A, { trigger: 'human', interactionId })).status).toBe(200)
    tables.agent_policies[0].per_action = { 'contract.update': 'AUTO' }
    expect((await patch({ notes: 'Otro cambio' }, A, { key: 'override' })).status).toBe(200)
    expect(tables.agent_actions).toHaveLength(2)
    expect(approvalRows()).toHaveLength(0)
  })

  it('rechaza un contrato archivado y una aprobación previa al archivo', async () => {
    expect((await patch()).status).toBe(202)
    tables.contracts[0].archived_at = '2026-01-01T00:00:00Z'
    expect((await patch(changes, A, { key: 'archived' })).status).toBe(404)
    expect((await executeApproval(approvalRows()[0])).status).toBe(404)
    expect(tables.contracts[0].monthly_amount).toBe(1000)
  })

  it('cancela la orden si el contrato se archiva antes de confirmar el encolado', async () => {
    archiveDuringEnqueue(tables.contracts[0])
    expect((await patch()).status).toBe(404)
    expect(approvalRows()).toMatchObject([{ status: 'canceled', resolved_at: expect.any(String) }])
  })

  it('mantiene cancelada la orden de contrato si otro resolutor ya la reclamó', async () => {
    const grant = grantAndArchiveDuringEnqueue(tables.contracts[0])
    expect((await patch()).status).toBe(404)
    expect((await grant())?.status).toBe(404)
    expect(approvalRows()).toMatchObject([{ status: 'canceled' }])
    expect(tables.contracts[0].monthly_amount).toBe(1000)
  })

  it('rechaza fechas, unidad, firma, estado y relaciones por HTTP y al ejecutar', async () => {
    const invalid = {
      start_date: '2030-04-30', end_date: null, billing_start_date: '2030-05-01', payment_day: 31,
      status: 'terminated', signature_status: 'signed', occupant_id: B, unit_id: B, org_id: 'org-b',
    }
    for (const [field, value] of Object.entries(invalid)) {
      expect((await patch({ ...changes, [field]: value }, A, { key: field })).status).toBe(400)
    }
    expect(approvalRows()).toHaveLength(0)
    expect((await patch()).status).toBe(202)
    for (const [field, value] of Object.entries(invalid)) {
      expect((await executeApproval(approvalRows()[0], { id: A, ...changes, [field]: value })).ok).toBe(false)
    }
    expect(tables.contracts[0]).toMatchObject({ monthly_amount: 1000, start_date: '2030-05-01', end_date: null })
  })

  it.each([1e-7, 0.001, 1.001, 0])('rechaza la renta %s antes de solicitar aprobación', async (monthly_amount) => {
    expect((await patch({ monthly_amount })).status).toBe(400)
    expect(approvalRows()).toHaveLength(0)
  })
})

it.each([
  { table: 'units', patch: patchUnit, payload: { action: 'unit.update_status', status: 'maintenance' } },
  { table: 'contracts', patch: patchContract, payload: { monthly_amount: 1200 } },
])('cancela la aprobación de $table si el recurso se archiva antes de preparar el grant', async ({ table, patch, payload }) => {
  const resource = { id: A, org_id: 'org-a', archived_at: null as string | null }
  tables[table] = [resource]
  const queued = await patch(request(`${table}/${A}`, payload))
  expect(queued.status).toBe(202)
  const id = (await queued.json()).data.approval_id
  expect(approvalRows()).toMatchObject([{ id, status: 'pending', resolved_at: null }])

  const db = fixture.db!
  const from = db.from.bind(db)
  const spy = vi.spyOn(db, 'from').mockImplementation((name) => {
    if (name === 'agent_policies') resource.archived_at = '2026-01-01T00:00:00.000Z'
    return from(name)
  })
  const grant = await human(grantAsHuman, id)
  spy.mockRestore()

  expect(grant.status).toBe(404)
  expect(approvalRows()).toMatchObject([{ id, status: 'canceled', resolved_at: expect.any(String) }])
  resource.archived_at = null
  expect((await human(grantAsHuman, id)).status).toBe(409)
})

describe('resolución de aprobaciones de los PATCH', () => {
  const pricing = { action: 'unit.update_pricing', base_rate_mxn: 1100 }
  let approval: Row
  let id: string

  beforeEach(async () => {
    const req = request(`units/${A}`, pricing)
    req.headers.set('x-baw-reason', 'Revisión de tarifa')
    const res = await patchUnit(req)
    expect(res.status).toBe(202)
    id = (await res.json()).data.approval_id
    approval = approvalRows()[0]
  })

  it('conserva la orden canónica, el motivo y la atribución al denegar', async () => {
    expect(approval).toMatchObject({
      id, org_id: 'org-a', credential_id: 'cred-0', action_type: pricing.action,
      payload: { ...pricing, id: A }, reason: 'Revisión de tarifa', status: 'pending',
      resolved_by: null, resolved_at: null,
    })
    expect(tables.idempotency_keys[0].response_body).toMatchObject({ data: { approval_id: id } })
    expect(JSON.stringify(tables.idempotency_keys)).not.toContain('base_rate_mxn')
    expect((await human(denyAsHuman, id, 'Tarifa actual confirmada')).status).toBe(200)
    expect(approval).toMatchObject({
      status: 'denied', resolved_by: A2, resolved_at: expect.any(String),
      resolution_note: 'Tarifa actual confirmada',
    })
    tables.idempotency_keys.length = 0
    tables.agent_credentials[0].scopes = ['approvals:read']
    const response = await readAsAgent(new NextRequest(`http://local/api/v1/approvals/${id}`, {
      headers: { authorization: `Bearer ${TOKEN_A}` },
    }))
    expect((await response.json()).data).toMatchObject({ id, status: 'denied', resolved_by: A2 })
  })

  it('mantiene una expiración durable al intentar denegar una orden vencida', async () => {
    approval.expires_at = '2026-01-01T00:00:00.000Z'
    expect((await human(denyAsHuman, id)).status).toBe(410)
    expect((await human(grantAsHuman, id)).status).toBe(410)
    expect(approval).toMatchObject({ status: 'expired', resolved_at: expect.any(String) })
    expect(tables.units[0]).not.toHaveProperty('base_rate_mxn')
  })

  it('aplica el filtro de org a la lectura y a la resolución', async () => {
    fixture.adminOrg = 'org-b'
    expect((await human(grantAsHuman, id)).status).toBe(404)
    expect((await human(denyAsHuman, id)).status).toBe(404)
    tables.agent_credentials[1].scopes = ['approvals:read']
    for (const [resolver, action] of [[grantAsAgent, 'grant'], [denyAsAgent, 'deny']] as const) {
      expect((await resolver(request(`approvals/${id}/${action}`, {}, { token: TOKEN_B, method: 'POST' }))).status).toBe(403)
    }
    const other = await listAsAgent(new NextRequest('http://local/api/v1/approvals', {
      headers: { authorization: `Bearer ${TOKEN_B}` },
    }))
    expect((await other.json()).data).toEqual([])
    expect(approval.status).toBe('pending')
  })

  it('recupera el mismo 202 de la cola si se pierde la persistencia en caché', async () => {
    const db = fixture.db!
    const from = db.from.bind(db)
    let lost = false
    vi.spyOn(db, 'from').mockImplementation((table) => {
      const query = from(table)
      if (table === 'idempotency_keys') {
        const update = query.update
        query.update = (body) => {
          if (body.response_status === 202 && !lost) {
            lost = true
            query.then = (resolve, reject) =>
              Promise.resolve({ data: null, error: { code: 'cache_unavailable' } }).then(resolve, reject)
          }
          return update(body)
        }
      }
      return query
    })
    const submit = () => patchUnit(request(`units/${A}`, pricing, { key: 'cache-failure' }))
    const first = await submit()
    expect(first.status).toBe(202)
    tables.agent_policies[0].autonomy_level = 0
    const retry = await submit()
    expect(retry.status).toBe(202)
    const original = await first.json()
    expect(await retry.json()).toEqual(original)
    tables.agent_policies[0].autonomy_level = 2
    expect(await (await submit()).json()).toEqual(original)
    expect(tables.agent_approvals).toHaveLength(2)
    expect(tables.idempotency_keys[1]).toMatchObject({ response_status: 202 })
    expect(tables.idempotency_keys[1].expires_at).not.toBe('infinity')
  })

  it('termina un encolado interrumpido con la misma PK aunque la política haya cambiado', async () => {
    const db = fixture.db!
    const from = db.from.bind(db)
    let approvalId: unknown
    const spy = vi.spyOn(db, 'from').mockImplementation((table) => {
      const query = from(table)
      if (table === 'agent_approvals') {
        query.insert = (body) => {
          approvalId = body.id
          throw new Error('Interrupción antes del INSERT')
        }
      }
      return query
    })
    const submit = () => patchUnit(request(`units/${A}`, pricing, { key: 'interruption' }))
    expect((await submit()).status).toBe(503)
    expect(approvalRows()).toHaveLength(1)
    spy.mockRestore()
    tables.agent_policies[0].autonomy_level = 4
    const retries = await Promise.all([submit(), submit()])
    for (const retry of retries) {
      expect(retry.status).toBe(202)
      expect((await retry.json()).data.approval_id).toBe(approvalId)
    }
    expect(approvalRows()).toHaveLength(2)
    expect(tables.units[0]).not.toHaveProperty('base_rate_mxn')
  })

  it('revalida la credencial, el scope y DISABLED antes de ejecutar un grant', async () => {
    const credential = tables.agent_credentials[0]
    credential.status = 'revoked'
    expect((await human(grantAsHuman, id)).status).toBe(403)
    credential.status = 'active'
    credential.scopes = ['units:read']
    expect((await human(grantAsHuman, id)).status).toBe(403)
    credential.scopes = ['units:write']
    tables.agent_policies[0].autonomy_level = 0
    expect((await human(grantAsHuman, id)).status).toBe(403)
    expect(approval.status).toBe('pending')
    expect(tables.agent_actions).toHaveLength(0)
  })

  async function clickDiscord(decision: 'grant' | 'deny', org = 'org-a', agent = AGENT, legacy = false) {
    vi.stubEnv('DISCORD_PUBLIC_KEY', 'synthetic')
    vi.stubEnv('DISCORD_DEFAULT_ORG_ID', org)
    const res = await resolveViaDiscord(request('discord-interactions', {
      id: 'test-interaction', type: 3,
      data: { custom_id: legacy ? `baw:approval:${decision}:${id}` : `baw:${agent}:approval:${decision}:${id}` },
      guild_id: 'test-guild', member: { user: { id: DISCORD_USER } },
    }, { method: 'POST' }))
    return await res.json()
  }

  it('ejecuta el botón Discord una sola vez y guarda el resolutor', async () => {
    expect(await clickDiscord('grant', 'org-b')).toMatchObject({ type: 4 })
    expect(await clickDiscord('grant', 'org-a', 'otro-agente')).toMatchObject({ type: 4 })
    expect(await clickDiscord('grant')).toMatchObject({ type: 7 })
    expect(await clickDiscord('grant')).toMatchObject({ type: 7 })
    expect(approval).toMatchObject({
      status: 'granted', resolved_by_discord_user: DISCORD_USER, resolved_at: expect.any(String), result: { id: A },
    })
    expect(tables.units[0].base_rate_mxn).toBe(pricing.base_rate_mxn)
    expect(tables.agent_actions).toHaveLength(1)
  })

  it('deniega desde Discord sin ejecutar el cambio', async () => {
    expect(await clickDiscord('deny')).toMatchObject({ type: 7 })
    expect(approval).toMatchObject({
      status: 'denied', resolved_by_discord_user: DISCORD_USER, resolved_at: expect.any(String),
    })
    expect(tables.units[0]).not.toHaveProperty('base_rate_mxn')
    expect(tables.agent_actions).toHaveLength(0)
  })

  it('vincula el botón legacy al agente por defecto', async () => {
    expect(await clickDiscord('grant', 'org-a', AGENT, true)).toMatchObject({ type: 4 })
    expect(await clickDiscord('deny', 'org-a', AGENT, true)).toMatchObject({ type: 4 })
    expect(approval.status).toBe('pending')
    tables.agent_credentials[0].agent_id = 'alicia-ops'
    tables.agent_policies[0].agent_id = 'alicia-ops'
    const submit = await patchUnit(request(`units/${A}`, pricing, { key: 'alicia' }))
    expect(submit.status).toBe(202)
    id = (await submit.json()).data.approval_id
    expect(await clickDiscord('grant', 'org-a', 'alicia-ops', true)).toMatchObject({ type: 7 })
    expect(tables.agent_actions).toHaveLength(1)
  })

  it('reclama sin incluir el payload en un filtro y rechaza una propuesta alterada', async () => {
    const db = fixture.db!
    const from = db.from.bind(db)
    vi.spyOn(db, 'from').mockImplementation((table) => {
      const query = from(table)
      if (table === 'agent_approvals') {
        const eq = query.eq
        query.eq = (column, value) => {
          expect(column).not.toBe('payload')
          return eq(column, value)
        }
        const update = query.update
        query.update = (body) => {
          if ((body.result as Row | null)?.execution === 'in_progress') {
            approval.payload = { ...pricing, id: A, base_rate_mxn: 9999 }
          }
          return update(body)
        }
      }
      return query
    })
    expect((await human(grantAsHuman, id)).status).toBe(409)
    expect(approval.status).toBe('pending')
    expect(tables.units[0]).not.toHaveProperty('base_rate_mxn')
    expect(tables.agent_actions).toHaveLength(0)
  })

  it('solo un grant concurrente ejecuta y audita el cambio', async () => {
    const [first, second] = await Promise.all([human(grantAsHuman, id), human(grantAsHuman, id)])
    expect([first.status, second.status].sort()).toEqual([200, 409])
    expect(tables.agent_actions).toHaveLength(1)
    expect(approval).toMatchObject({ status: 'granted', resolved_by: A2 })
  })

  it('regresa a pendiente cuando la base confirma el rollback del grant', async () => {
    const updates = failNextUnitUpdate('40001')
    expect((await human(grantAsHuman, id)).status).toBe(500)
    expect(approval.status).toBe('pending')
    expect((await human(grantAsHuman, id)).status).toBe(200)
    expect(updates()).toBe(2)
    expect(tables.agent_actions).toHaveLength(1)
  })
})
describe('recuperación de un PATCH directo', () => {
  const metadata = { action: 'unit.update_metadata', notes: 'Texto confidencial de prueba' }
  const submit = () => patchUnit(request(`units/${A}`, metadata))

  it.each([true, false])('recupera una reserva sin acuse, incluso si también falla su lectura (%s)', async (canRead) => {
    const db = fixture.db!
    const from = db.from.bind(db)
    let lost = false
    const spy = vi.spyOn(db, 'from').mockImplementation((table) => {
      const query = from(table)
      if (table === 'idempotency_keys' && !lost) {
        const upsert = query.upsert
        query.upsert = (body, options) => {
          const commit = query.then.bind(query)
          query.then = (resolve, reject) => commit(() => {
            lost = true
            return resolve({ data: null, error: { message: 'Acuse perdido' } })
          }, reject)
          return upsert(body, options)
        }
      } else if (table === 'idempotency_keys' && !canRead) {
        query.then = (resolve, reject) =>
          Promise.resolve({ data: null, error: { message: 'Lectura caída' } }).then(resolve, reject)
      }
      return query
    })
    expect((await submit()).status).toBe(canRead ? 200 : 503)
    spy.mockRestore()
    if (!canRead) {
      expect((await submit()).status).toBe(409)
      expect(tables.units[0]).not.toHaveProperty('notes')
      vi.useFakeTimers({ toFake: ['Date'] })
      try {
        vi.setSystemTime(Date.now() + 61_000)
        expect((await submit()).status).toBe(200)
      } finally {
        vi.useRealTimers()
      }
    }
    expect((await submit()).status).toBe(200)
    expect(tables.agent_actions).toHaveLength(1)
  })

  it.each(['40001', '40P01', ''])('solo vuelve a intentar la mutación con rollback confirmado (%s)', async (code) => {
    const updates = failNextUnitUpdate(code)
    expect((await submit()).status).toBe(500)
    expect(tables.units[0]).not.toHaveProperty('notes')
    expect((await submit()).status).toBe(code ? 200 : 409)
    expect(updates()).toBe(code ? 2 : 1)
    expect(tables.agent_actions).toHaveLength(code ? 1 : 0)
  })

  it('audita un cambio ya guardado al repetir la misma clave sin volver a escribir', async () => {
    const db = fixture.db!
    const from = db.from.bind(db)
    let available = false
    let writes = 0
    vi.spyOn(db, 'from').mockImplementation((table) => {
      const query = from(table)
      if (table === 'units') {
        const update = query.update
        query.update = (body) => { writes++; return update(body) }
      }
      if (table === 'agent_actions' && !available) {
        query.then = (resolve, reject) =>
          Promise.resolve({ data: null, error: { message: 'unavailable' } }).then(resolve, reject)
      }
      return query
    })
    expect((await submit()).status).toBe(500)
    expect(tables.units[0].notes).toBe(metadata.notes)
    expect(tables.idempotency_keys[0].expires_at).toBe('infinity')
    tables.units[0].notes = 'Cambio posterior'
    available = true
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(Date.now() + 2 * 86_400_000)
      const seed = tables.idempotency_keys[0].id as string
      const actionId = resourceAuditId('org-a', AGENT, 'action:' + seed)
      expect(actionId).not.toBe(tables.agent_runs[0].id)
      tables.agent_actions.push({ id: actionId, org_id: 'org-a', agent_id: AGENT, action_type: 'wrong.action' })
      expect((await submit()).status).toBe(503)
      tables.agent_actions.length = 0
      expect((await submit()).status).toBe(200)
    } finally {
      vi.useRealTimers()
    }
    expect(writes).toBe(1)
    expect(tables.units[0].notes).toBe('Cambio posterior')
    expect(tables.agent_runs).toHaveLength(1)
    expect(tables.agent_actions).toMatchObject([{ payload: { fields: ['notes'] } }])
    expect(JSON.stringify(tables.idempotency_keys)).not.toContain(metadata.notes)
  })
})
