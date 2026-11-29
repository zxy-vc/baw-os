import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { makeFakeSupabase, type Row } from '../helpers/fake-supabase'
import { hashApiKey } from '@/lib/agents/auth'
import { resourceAuditId } from '@/lib/agents/v1/resource-audit'
import { PATCH as patchIncident } from '@/app/api/v1/incidents/[id]/route'
import { PATCH as patchTask } from '@/app/api/v1/tasks/[id]/route'
import { POST as createTask } from '@/app/api/v1/tasks/route'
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
