// #174 y #175: una credencial de agente no se auto-eleva.
//
//  - #174: `x-baw-trigger: human` ya no es autodeclarado. Solo baja
//    REQUIRE_APPROVAL a AUTO con una prueba verificable en el servidor
//    (`x-baw-interaction-id` → interacción abierta, reciente, de la misma org y
//    agente, creada por un owner/admin en el chat o en Discord). Los candados
//    duros no cambian. REST y MCP comparten el núcleo (withAuth).
//  - #175: una credencial con '*' o approvals:resolve se rechaza entera, y '*'
//    deja de ser comodín (REST, MCP y withAuth).
//
// Qué es real y qué es simulado:
//  - Real: authenticateAgentRequest / verifyAgentBearer (hash + scopes),
//    v1Write (idempotencia, clasificador, aprobaciones, auditoría), las rutas
//    v1 de occupants y lifecycle, la de grant, la ruta /api/mcp y su SDK.
//  - Simulado: Supabase (en memoria). Nada sale a la red.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { NextRequest } from 'next/server'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { makeFakeSupabase, type Row } from '../helpers/fake-supabase'

const h = vi.hoisted(() => ({ db: null as unknown }))
vi.mock('@/lib/supabase', () => ({ createServiceClient: () => h.db }))

import * as occupantsRoute from '@/app/api/v1/occupants/route'
import * as lifecycleRoute from '@/app/api/v1/lifecycle/route'
import * as grantRoute from '@/app/api/v1/approvals/[id]/grant/route'
import * as mcpRoute from '@/app/api/mcp/route'
import { hashApiKey, verifyAgentBearer, type AgentAuthResult } from '@/lib/agents/auth'
import { HUMAN_PROOF_MAX_AGE_MS, verifyHumanTrigger } from '@/lib/agents/v1/human-proof'
import { hasScope, toolsForScopes } from '@/lib/mcp/tools'
import { forbiddenAgentScopes } from '@/lib/agents/issuable-scopes'

const ORG_A = '00000000-0000-4000-8000-00000000000a'
const ORG_B = '00000000-0000-4000-8000-00000000000b'
const AGENT = 'alicia-ops'

const INT = {
  appOwner: '10000000-0000-4000-8000-000000000001',
  appViewer: '10000000-0000-4000-8000-000000000002',
  appOrgB: '10000000-0000-4000-8000-000000000003',
  appOtherAgent: '10000000-0000-4000-8000-000000000004',
  appCompleted: '10000000-0000-4000-8000-000000000005',
  appStale: '10000000-0000-4000-8000-000000000006',
  appPlatformAdmin: '10000000-0000-4000-8000-000000000007',
  appInactiveOwner: '10000000-0000-4000-8000-000000000008',
  appNoAuthor: '10000000-0000-4000-8000-000000000009',
  discordCommand: '20000000-0000-4000-8000-000000000001',
  discordButton: '20000000-0000-4000-8000-000000000002',
  discordStranger: '20000000-0000-4000-8000-000000000003',
  missing: '30000000-0000-4000-8000-000000000001',
}

const KEYS = {
  writer: 'sk_live_wrtr' + '1'.repeat(44),
  wildcard: 'sk_live_wild' + '2'.repeat(44),
  resolver: 'sk_live_rslv' + '3'.repeat(44),
  writerOrgB: 'sk_live_wrtb' + '4'.repeat(44),
}

const FRAN_DISCORD = '111111111111111111'

let tables: Record<string, Row[]>

async function credential(key: string, orgId: string, scopes: string[]): Promise<Row> {
  return {
    id: `cred-${key.slice(8, 12)}`,
    org_id: orgId,
    agent_id: AGENT,
    api_key_prefix: key.slice(0, 12),
    api_key_hash: await hashApiKey(key),
    scopes,
    status: 'active',
    expires_at: null,
    rate_limit_tier: 'standard',
  }
}

const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString()

function interaction(id: string, over: Row = {}): Row {
  return {
    id,
    agent_id: AGENT,
    org_id: ORG_A,
    channel: 'app',
    interaction_type: 'chat_message',
    status: 'deferred',
    created_at: minutesAgo(1),
    created_by_user_id: 'u-owner-a',
    discord_user_id: null,
    payload: {},
    ...over,
  }
}

beforeEach(async () => {
  vi.stubEnv('DISCORD_DEFAULT_ORG_ID', ORG_A)
  vi.stubEnv('DISCORD_ADMIN_USER_IDS', `${FRAN_DISCORD}, 222222222222222222`)
  tables = {
    agent_credentials: [
      await credential(KEYS.writer, ORG_A, ['occupants:write', 'lifecycle:archive', 'interactions:read']),
      await credential(KEYS.wildcard, ORG_A, ['*']),
      await credential(KEYS.resolver, ORG_A, ['occupants:write', 'approvals:resolve']),
      await credential(KEYS.writerOrgB, ORG_B, ['occupants:write']),
    ],
    // L2: occupant.create queda en REQUIRE_APPROVAL (default del clasificador).
    agent_policies: [
      { org_id: ORG_A, agent_id: AGENT, autonomy_level: 2, per_action: {}, active: true },
      { org_id: ORG_B, agent_id: AGENT, autonomy_level: 2, per_action: {}, active: true },
    ],
    platform_admins: [{ user_id: 'u-platform' }],
    org_members: [
      { user_id: 'u-owner-a', org_id: ORG_A, role: 'pm_owner', is_active: true },
      { user_id: 'u-viewer-a', org_id: ORG_A, role: 'pm_viewer', is_active: true },
      { user_id: 'u-former-owner', org_id: ORG_A, role: 'pm_owner', is_active: false },
      { user_id: 'u-owner-b', org_id: ORG_B, role: 'pm_owner', is_active: true },
    ],
    agent_interactions: [
      interaction(INT.appOwner),
      interaction(INT.appViewer, { created_by_user_id: 'u-viewer-a' }),
      interaction(INT.appOrgB, { org_id: ORG_B, created_by_user_id: 'u-owner-b' }),
      interaction(INT.appOtherAgent, { agent_id: 'hugo-cos' }),
      interaction(INT.appCompleted, { status: 'completed' }),
      interaction(INT.appStale, { created_at: new Date(Date.now() - HUMAN_PROOF_MAX_AGE_MS - 60_000).toISOString() }),
      interaction(INT.appPlatformAdmin, { created_by_user_id: 'u-platform' }),
      interaction(INT.appInactiveOwner, { created_by_user_id: 'u-former-owner' }),
      interaction(INT.appNoAuthor, { created_by_user_id: null }),
      interaction(INT.discordCommand, {
        channel: 'discord',
        interaction_type: 'APPLICATION_COMMAND',
        created_by_user_id: null,
        discord_user_id: FRAN_DISCORD,
      }),
      interaction(INT.discordButton, {
        channel: 'discord',
        interaction_type: 'MESSAGE_COMPONENT',
        created_by_user_id: null,
        discord_user_id: FRAN_DISCORD,
      }),
      interaction(INT.discordStranger, {
        channel: 'discord',
        interaction_type: 'APPLICATION_COMMAND',
        created_by_user_id: null,
        discord_user_id: '999999999999999999',
      }),
    ],
    occupants: [],
    units: [{ id: 'unit-a', org_id: ORG_A }],
    agent_runs: [],
    agent_actions: [],
    agent_approvals: [],
    idempotency_keys: [],
  }
  h.db = makeFakeSupabase(tables)
})

afterEach(() => {
  vi.unstubAllEnvs()
})

function post(
  route: { POST: (req: NextRequest) => Promise<Response> },
  path: string,
  headers: Record<string, string>,
  body: unknown
) {
  return route.POST(
    new NextRequest(`https://baw-os.test${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    })
  )
}

const createOccupant = (headers: Record<string, string>, key = KEYS.writer) =>
  post(occupantsRoute, '/api/v1/occupants', { authorization: `Bearer ${key}`, ...headers }, { name: 'Inquilino Nuevo' })

const human = (interactionId?: string) => ({
  'x-baw-trigger': 'human',
  ...(interactionId ? { 'x-baw-interaction-id': interactionId } : {}),
})

async function expectPending(res: Response) {
  expect(res.status).toBe(202)
  expect(tables.occupants).toHaveLength(0)
  expect(tables.agent_approvals).toHaveLength(1)
  expect(tables.agent_approvals[0]).toMatchObject({ org_id: ORG_A, action_type: 'occupant.create' })
}

async function expectExecuted(res: Response, interactionId: string) {
  expect(res.status).toBe(200)
  expect(tables.agent_approvals).toHaveLength(0)
  expect(tables.occupants).toHaveLength(1)
  expect(tables.agent_runs[0]).toMatchObject({
    input: expect.objectContaining({ trigger_source: 'human', human_interaction_id: interactionId }),
  })
}

// ── #174 · x-baw-trigger: human necesita prueba ─────────────────────────────
describe('#174 · human sin prueba no salta la aprobación', () => {
  it('human sin x-baw-interaction-id → aprobación', async () => {
    await expectPending(await createOccupant(human()))
  })

  it('sin header human → aprobación (base)', async () => {
    await expectPending(await createOccupant({}))
  })

  it('interacción válida sin x-baw-trigger: human → sigue en aprobación (la prueba sola no eleva)', async () => {
    await expectPending(await createOccupant({ 'x-baw-interaction-id': INT.appOwner }))
  })

  it('id malformado o inexistente → aprobación', async () => {
    await expectPending(await createOccupant(human('not-a-uuid')))
    tables.agent_approvals.length = 0
    await expectPending(await createOccupant(human(INT.missing)))
  })
})

describe('#174 · con interacción válida → AUTO', () => {
  it('chat in-app de un owner de la org → AUTO, auditado con la interacción', async () => {
    await expectExecuted(await createOccupant(human(INT.appOwner)), INT.appOwner)
  })

  it('header en mayúsculas y con espacios también se valida (no se cuela por formato)', async () => {
    await expectExecuted(
      await createOccupant({ 'x-baw-trigger': '  HUMAN ', 'x-baw-interaction-id': INT.appOwner }),
      INT.appOwner
    )
  })

  it('chat in-app del platform admin → AUTO', async () => {
    await expectExecuted(await createOccupant(human(INT.appPlatformAdmin)), INT.appPlatformAdmin)
  })

  it('comando de Discord de un id en DISCORD_ADMIN_USER_IDS → AUTO', async () => {
    await expectExecuted(await createOccupant(human(INT.discordCommand)), INT.discordCommand)
  })
})

describe('#174 · interacción que no prueba nada → aprobación', () => {
  it('interacción de otra org → aprobación', async () => {
    await expectPending(await createOccupant(human(INT.appOrgB)))
  })

  it('credencial de la org B con interacción de la org A → aprobación en B', async () => {
    const res = await createOccupant(human(INT.appOwner), KEYS.writerOrgB)
    expect(res.status).toBe(202)
    expect(tables.occupants).toHaveLength(0)
    expect(tables.agent_approvals[0]).toMatchObject({ org_id: ORG_B })
  })

  it('interacción de otro agente → aprobación', async () => {
    await expectPending(await createOccupant(human(INT.appOtherAgent)))
  })

  it('interacción ya cerrada (completed) → aprobación', async () => {
    await expectPending(await createOccupant(human(INT.appCompleted)))
  })

  it('cerrar la interacción con PATCH apaga la prueba', async () => {
    await expectExecuted(await createOccupant(human(INT.appOwner)), INT.appOwner)
    tables.agent_interactions.find((r) => r.id === INT.appOwner)!.status = 'completed'
    const res = await createOccupant(human(INT.appOwner))
    expect(res.status).toBe(202)
    expect(tables.occupants).toHaveLength(1)
  })

  it('interacción más vieja que la ventana → aprobación', async () => {
    await expectPending(await createOccupant(human(INT.appStale)))
  })

  it('autor pm_viewer, owner con membresía inactiva o sin autor → aprobación', async () => {
    for (const id of [INT.appViewer, INT.appInactiveOwner, INT.appNoAuthor]) {
      tables.agent_approvals.length = 0
      await expectPending(await createOccupant(human(id)))
    }
  })

  it('el owner que escribió pierde el rol → su interacción abierta deja de servir', async () => {
    tables.org_members.find((m) => m.user_id === 'u-owner-a')!.role = 'pm_viewer'
    await expectPending(await createOccupant(human(INT.appOwner)))
  })

  it('Discord: botón (MESSAGE_COMPONENT) o usuario fuera de la lista → aprobación', async () => {
    await expectPending(await createOccupant(human(INT.discordButton)))
    tables.agent_approvals.length = 0
    await expectPending(await createOccupant(human(INT.discordStranger)))
  })

  it('Discord sin DISCORD_ADMIN_USER_IDS → ningún comando sirve de prueba', async () => {
    vi.stubEnv('DISCORD_ADMIN_USER_IDS', '')
    await expectPending(await createOccupant(human(INT.discordCommand)))
  })

  it('Discord con DISCORD_DEFAULT_ORG_ID de otra org → aprobación', async () => {
    vi.stubEnv('DISCORD_DEFAULT_ORG_ID', ORG_B)
    await expectPending(await createOccupant(human(INT.discordCommand)))
  })

  it('verifyHumanTrigger explica por qué rechaza', async () => {
    const auth = { orgId: ORG_A, agentId: AGENT }
    const req = (id?: string) =>
      new Request('https://baw-os.test', { headers: id ? { 'x-baw-interaction-id': id } : {} })
    expect(await verifyHumanTrigger(auth, req())).toEqual({ ok: false, reason: 'missing_interaction_id' })
    expect(await verifyHumanTrigger(auth, req('x'))).toEqual({ ok: false, reason: 'malformed_interaction_id' })
    expect(await verifyHumanTrigger(auth, req(INT.appOrgB))).toEqual({ ok: false, reason: 'interaction_not_found' })
    expect(await verifyHumanTrigger(auth, req(INT.appStale))).toEqual({ ok: false, reason: 'interaction_stale' })
    expect(await verifyHumanTrigger(auth, req(INT.appViewer))).toEqual({ ok: false, reason: 'author_cannot_command' })
    expect(await verifyHumanTrigger(auth, req(INT.discordButton))).toEqual({ ok: false, reason: 'not_a_human_command' })
    expect(await verifyHumanTrigger(auth, req(INT.appOwner))).toEqual({
      ok: true,
      interactionId: INT.appOwner,
      channel: 'app',
    })
  })
})

describe('#174 · candados duros y núcleo compartido', () => {
  it('candado duro (lifecycle.archive) sigue en aprobación aun con prueba válida', async () => {
    const res = await post(
      lifecycleRoute,
      '/api/v1/lifecycle',
      { authorization: `Bearer ${KEYS.writer}`, ...human(INT.appOwner) },
      { entity: 'unit', id: 'unit-a' }
    )
    expect(res.status).toBe(202)
    expect(tables.agent_approvals[0]).toMatchObject({ action_type: 'lifecycle.archive' })
    expect(tables.agent_actions).toHaveLength(0)
  })

  const auth: AgentAuthResult = {
    ok: true,
    credentialId: 'cred-wrtr',
    orgId: ORG_A,
    agentId: AGENT,
    scopes: ['occupants:write'],
    rateLimitTier: 'standard',
  }
  const withAuthReq = (headers: Record<string, string>) =>
    occupantsRoute.POST.withAuth(
      auth,
      new NextRequest('https://baw-os.test/api/v1/occupants', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify({ name: 'Por MCP' }),
      })
    )

  it('withAuth (núcleo de MCP) hereda la regla: human sin prueba → aprobación', async () => {
    await expectPending(await withAuthReq(human()))
  })

  it('withAuth con prueba válida → AUTO (misma regla que REST)', async () => {
    await expectExecuted(await withAuthReq(human(INT.appOwner)), INT.appOwner)
  })

  it('/api/mcp no reenvía ni el trigger ni la interacción del cliente', async () => {
    const client = new Client({ name: 't', version: '0' })
    await client.connect(
      new StreamableHTTPClientTransport(new URL('https://baw-os.test/api/mcp'), {
        fetch: (input, init) => {
          const req = new NextRequest(
            input instanceof Request ? input.url : input.toString(),
            init as ConstructorParameters<typeof NextRequest>[1]
          )
          return (init?.method || 'GET').toUpperCase() === 'POST' ? mcpRoute.POST(req) : mcpRoute.GET(req)
        },
        requestInit: { headers: { authorization: `Bearer ${KEYS.writer}`, ...human(INT.appOwner) } },
      })
    )
    const r = await client.callTool({ name: 'crear_ocupante', arguments: { name: 'Vía MCP' } })
    const text = (r as { content: { text: string }[] }).content[0]?.text ?? ''
    expect(text).toMatch(/Pendiente de aprobación de Fran/)
    expect(tables.occupants).toHaveLength(0)
  })
})

// ── #175 · '*' y approvals:resolve no se honran ──────────────────────────────
describe('#175 · credenciales con * o approvals:resolve', () => {
  it('credencial con * → rechazada (403), aunque el endpoint pida cualquier scope', async () => {
    const res = await createOccupant(human(INT.appOwner), KEYS.wildcard)
    expect(res.status).toBe(403)
    expect((await res.json()).error.code).toBe('forbidden_credential_scope')
    expect(tables.occupants).toHaveLength(0)
    expect(tables.agent_approvals).toHaveLength(0)
  })

  it('credencial con approvals:resolve → rechazada entera, también en sus otros scopes', async () => {
    const res = await createOccupant({}, KEYS.resolver)
    expect(res.status).toBe(403)
    expect((await res.json()).error.code).toBe('forbidden_credential_scope')
    expect(tables.agent_approvals).toHaveLength(0)
  })

  it('una credencial no resuelve su propia aprobación (grant con * o approvals:resolve → 403)', async () => {
    await expectPending(await createOccupant(human()))
    const approvalId = tables.agent_approvals[0].id as string
    tables.agent_approvals[0].status = 'pending'
    tables.agent_approvals[0].expires_at = new Date(Date.now() + 3_600_000).toISOString()
    for (const key of [KEYS.wildcard, KEYS.resolver, KEYS.writer]) {
      const res = await post(grantRoute, `/api/v1/approvals/${approvalId}/grant`, { authorization: `Bearer ${key}` }, {})
      expect(res.status).toBe(403)
    }
    expect(tables.agent_approvals[0].status).toBe('pending')
    expect(tables.occupants).toHaveLength(0)
  })

  it('verifyAgentBearer (MCP) tampoco acepta * ni approvals:resolve', async () => {
    expect(await verifyAgentBearer(KEYS.wildcard)).toBeNull()
    expect(await verifyAgentBearer(KEYS.resolver)).toBeNull()
    expect(await verifyAgentBearer(KEYS.writer)).not.toBeNull()
  })

  it('/api/mcp con credencial * → 401', async () => {
    const res = await mcpRoute.POST(
      new NextRequest('https://baw-os.test/api/mcp', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${KEYS.wildcard}`,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      })
    )
    expect(res.status).toBe(401)
  })

  it('withAuth rechaza una identidad con * o approvals:resolve aunque venga de otro proveedor', async () => {
    for (const extra of ['*', 'approvals:resolve']) {
      const res = await occupantsRoute.POST.withAuth(
        {
          ok: true,
          credentialId: 'x',
          orgId: ORG_A,
          agentId: AGENT,
          scopes: ['occupants:write', extra],
          rateLimitTier: 'standard',
        },
        new NextRequest('https://baw-os.test/api/v1/occupants', { method: 'POST', body: '{"name":"x"}' })
      )
      expect(res.status).toBe(403)
      expect((await res.json()).error.code).toBe('forbidden_credential_scope')
    }
    expect(tables.occupants).toHaveLength(0)
    expect(tables.agent_approvals).toHaveLength(0)
  })

  it("'*' ya no es comodín en el catálogo MCP", () => {
    expect(hasScope(['*'], 'occupants:write')).toBe(false)
    expect(toolsForScopes(['*'])).toHaveLength(0)
    expect(forbiddenAgentScopes(['units:read', '*', 'approvals:resolve'])).toEqual(['*', 'approvals:resolve'])
    expect(forbiddenAgentScopes(['units:read', 'approvals:read'])).toEqual([])
  })
})
