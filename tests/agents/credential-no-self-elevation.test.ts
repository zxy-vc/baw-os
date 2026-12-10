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
import * as interactionPatchRoute from '@/app/api/v1/interactions/[id]/route'
import * as discordProcessRoute from '@/app/api/agents/discord-interactions/process/route'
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
  appHex: 'abcdef00-0000-4000-8000-0000000000ab',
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
const FRAN_USER = '40000000-0000-4000-8000-000000000001'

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
  // El segundo id no trae uuid de BaW: se ignora (falla cerrado).
  vi.stubEnv('DISCORD_ADMIN_USER_IDS', `${FRAN_DISCORD}:${FRAN_USER}, 999999999999999999`)
  tables = {
    agent_credentials: [
      await credential(KEYS.writer, ORG_A, ['occupants:write', 'lifecycle:archive', 'interactions:read', 'interactions:write']),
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
      { user_id: FRAN_USER, org_id: ORG_A, role: 'pm_owner', is_active: true },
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
      interaction(INT.appHex),
      interaction(INT.discordCommand, {
        channel: 'discord',
        interaction_type: 'APPLICATION_COMMAND',
        created_by_user_id: null,
        discord_user_id: FRAN_DISCORD,
        interaction_id: 'snowflake-cmd',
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
  // Mismo UNIQUE que prod en idempotency_keys: la prueba humana se reclama una vez.
  h.db = makeFakeSupabase(tables, { unique: { idempotency_keys: ['org_id', 'agent_id', 'idempotency_key'] } })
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

const claimsFor = (claimKey: string) => tables.idempotency_keys.filter((r) => r.idempotency_key === claimKey)

async function expectExecuted(res: Response, interactionId: string, claimKey = `human-proof:app:${interactionId}`) {
  expect(res.status).toBe(200)
  expect(tables.agent_approvals).toHaveLength(0)
  expect(tables.occupants).toHaveLength(1)
  expect(tables.agent_runs[0]).toMatchObject({
    status: 'succeeded',
    input: expect.objectContaining({ trigger_source: 'human', human_interaction_id: interactionId }),
  })
  expect(claimsFor(claimKey)).toEqual([
    expect.objectContaining({ org_id: ORG_A, agent_id: AGENT, response_body: { human_proof: interactionId } }),
  ])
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

  it('uuid en mayúsculas se canoniza (la prueba legítima no se pierde)', async () => {
    await expectExecuted(await createOccupant(human(INT.appHex.toUpperCase())), INT.appHex)
  })

  it('chat in-app del platform admin → AUTO', async () => {
    await expectExecuted(await createOccupant(human(INT.appPlatformAdmin)), INT.appPlatformAdmin)
  })

  it('comando de Discord de un id mapeado a un owner de BaW → AUTO', async () => {
    await expectExecuted(await createOccupant(human(INT.discordCommand)), INT.discordCommand, 'human-proof:discord:snowflake-cmd')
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

  it('cerrar la interacción con el PATCH real apaga la prueba', async () => {
    const patch = await interactionPatchRoute.PATCH(
      new NextRequest(`https://baw-os.test/api/v1/interactions/${INT.appOwner}`, {
        method: 'PATCH',
        headers: { authorization: `Bearer ${KEYS.writer}`, 'content-type': 'application/json' },
        body: JSON.stringify({ status: 'completed', response: { text: 'listo' } }),
      })
    )
    expect(patch.status).toBe(200)
    await expectPending(await createOccupant(human(INT.appOwner)))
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

  it('Discord: el usuario de BaW mapeado pierde el rol → sus comandos dejan de servir', async () => {
    tables.org_members.find((m) => m.user_id === FRAN_USER)!.is_active = false
    await expectPending(await createOccupant(human(INT.discordCommand)))
  })

  it('Discord: id en la lista sin uuid de BaW → aprobación', async () => {
    vi.stubEnv('DISCORD_ADMIN_USER_IDS', FRAN_DISCORD)
    await expectPending(await createOccupant(human(INT.discordCommand)))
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
      claimKey: `human-proof:app:${INT.appOwner}`,
    })
  })
})

describe('#174 · la prueba es de un solo uso', () => {
  it('la misma interacción no autoriza una segunda escritura sin aprobación', async () => {
    await expectExecuted(await createOccupant(human(INT.appOwner)), INT.appOwner)
    const second = await post(
      occupantsRoute,
      '/api/v1/occupants',
      { authorization: `Bearer ${KEYS.writer}`, ...human(INT.appOwner) },
      { name: 'Otro inquilino' }
    )
    expect(second.status).toBe(202)
    expect(tables.occupants).toHaveLength(1)
    expect(tables.agent_approvals).toHaveLength(1)
  })

  it('dos escrituras en paralelo con la misma prueba: solo una sale en AUTO', async () => {
    const [a, b] = await Promise.all([
      createOccupant(human(INT.appOwner)),
      post(occupantsRoute, '/api/v1/occupants', { authorization: `Bearer ${KEYS.writer}`, ...human(INT.appOwner) }, { name: 'B' }),
    ])
    expect([a.status, b.status].sort()).toEqual([200, 202])
    expect(tables.occupants).toHaveLength(1)
    expect(tables.agent_approvals).toHaveLength(1)
  })

  it('una acción que ya era AUTO no gasta la prueba', async () => {
    tables.agent_policies[0].per_action = { 'occupant.create': 'AUTO' }
    const res = await createOccupant(human(INT.appOwner))
    expect(res.status).toBe(200)
    expect(claimsFor(`human-proof:app:${INT.appOwner}`)).toHaveLength(0)
    // De vuelta a REQUIRE_APPROVAL: la prueba sigue sin usar y sí baja a AUTO.
    tables.agent_policies[0].per_action = {}
    const second = await post(
      occupantsRoute,
      '/api/v1/occupants',
      { authorization: `Bearer ${KEYS.writer}`, ...human(INT.appOwner) },
      { name: 'X' }
    )
    expect(second.status).toBe(200)
    expect(tables.occupants).toHaveLength(2)
    expect(tables.agent_approvals).toHaveLength(0)
    expect(claimsFor(`human-proof:app:${INT.appOwner}`)).toHaveLength(1)
  })
})

describe('#174 · el reclamo no tiene huecos', () => {
  // Envuelve el Supabase en memoria para inyectar fallas o carreras en una tabla.
  function wrapDb(hook: (table: string, op: string, payload: Row) => { error?: unknown } | void) {
    const base = h.db as ReturnType<typeof makeFakeSupabase>
    const reads: string[] = []
    h.db = {
      ...base,
      from: (table: string) => {
        reads.push(table)
        const b = base.from(table)
        const insert = b.insert
        return Object.assign(b, {
          insert: (p: Row) => {
            const r = hook(table, 'insert', p)
            if (r?.error) {
              const fail = { data: null, error: r.error }
              const chain = { select: () => chain, single: () => chain, then: (res: (v: unknown) => unknown) => Promise.resolve(fail).then(res) }
              return chain
            }
            return insert(p)
          },
        })
      },
    }
    return reads
  }

  it('Discord re-entrega el mismo evento (otra fila, otro uuid): una sola escritura AUTO', async () => {
    const dupId = '20000000-0000-4000-8000-0000000000d2'
    tables.agent_interactions.push({
      ...tables.agent_interactions.find((r) => r.id === INT.discordCommand)!,
      id: dupId,
    })
    await expectExecuted(await createOccupant(human(INT.discordCommand)), INT.discordCommand, 'human-proof:discord:snowflake-cmd')
    const second = await post(occupantsRoute, '/api/v1/occupants', { authorization: `Bearer ${KEYS.writer}`, ...human(dupId) }, { name: 'Y' })
    expect(second.status).toBe(202)
    expect(tables.occupants).toHaveLength(1)
  })

  it('Discord: cerrar una copia del evento sin gastar la prueba apaga las re-entregas', async () => {
    const dupId = '20000000-0000-4000-8000-0000000000d3'
    tables.agent_interactions.push({
      ...tables.agent_interactions.find((r) => r.id === INT.discordCommand)!,
      id: dupId,
    })
    // El conector respondió una consulta y cerró la primera copia con el PATCH real.
    const patch = await interactionPatchRoute.PATCH(
      new NextRequest(`https://baw-os.test/api/v1/interactions/${INT.discordCommand}`, {
        method: 'PATCH',
        headers: { authorization: `Bearer ${KEYS.writer}`, 'content-type': 'application/json' },
        body: JSON.stringify({ status: 'completed', response: { text: 'saldo: 0' } }),
      })
    )
    expect(patch.status).toBe(200)
    await expectPending(await createOccupant(human(dupId)))
    expect(tables.idempotency_keys).toHaveLength(0)
  })

  it('si el reclamo falla por otra razón → aprobación, sin volver a consultar la política', async () => {
    const reads = wrapDb((table) => (table === 'idempotency_keys' ? { error: { code: 'XX000', message: 'boom' } } : undefined))
    await expectPending(await createOccupant(human(INT.appOwner)))
    expect(reads.filter((t) => t === 'agent_policies')).toHaveLength(1)
  })

  it('la interacción se cierra entre la verificación y el reclamo → aprobación', async () => {
    wrapDb((table) => {
      if (table === 'idempotency_keys') tables.agent_interactions.find((r) => r.id === INT.appOwner)!.status = 'completed'
    })
    await expectPending(await createOccupant(human(INT.appOwner)))
  })

  it('un cliente no puede usar el prefijo reservado como Idempotency-Key', async () => {
    for (const key of [`human-proof:app:${INT.appOwner}`, 'HUMAN-PROOF:x']) {
      const res = await createOccupant({ ...human(INT.appOwner), 'idempotency-key': key })
      expect(res.status).toBe(400)
      expect((await res.json()).error.code).toBe('invalid_idempotency_key')
    }
    expect(tables.occupants).toHaveLength(0)
    expect(tables.idempotency_keys).toHaveLength(0)
    // …y la prueba sigue intacta para una escritura legítima.
    await expectExecuted(await createOccupant(human(INT.appOwner)), INT.appOwner)
  })
})

describe('#174 · Discord /process no reabre interacciones cerradas', () => {
  const processReq = () =>
    discordProcessRoute.POST(
      new NextRequest('https://baw-os.test/api/agents/discord-interactions/process', {
        method: 'POST',
        headers: { authorization: 'Bearer internal-secret', 'content-type': 'application/json' },
        body: JSON.stringify({ interaction_id: 'snowflake-1', interaction_token: 'tok', agent_id: AGENT, raw_interaction: {} }),
      })
    )

  beforeEach(() => {
    vi.stubEnv('INTERNAL_WEBHOOK_SECRET', 'internal-secret')
    vi.stubEnv('ALICIA_WEBHOOK_URL', '')
    tables.agent_interactions.find((r) => r.id === INT.discordCommand)!.interaction_id = 'snowflake-1'
    tables.agent_interactions.find((r) => r.id === INT.discordCommand)!.status = 'deferred'
  })

  it('una interacción ya completada no vuelve a processing/deferred', async () => {
    const row = tables.agent_interactions.find((r) => r.id === INT.discordCommand)!
    row.status = 'completed'
    const res = await processReq()
    expect(res.status).toBe(404)
    expect(row.status).toBe('completed')
    await expectPending(await createOccupant(human(INT.discordCommand)))
  })

  it('el push fallido no reabre una interacción que el agente cerró mientras tanto', async () => {
    const row = tables.agent_interactions.find((r) => r.id === INT.discordCommand)!
    vi.stubEnv('ALICIA_WEBHOOK_URL', 'https://alicia.test/incoming')
    vi.stubGlobal('fetch', vi.fn(async () => {
      row.status = 'completed' // el agente la cerró por long-poll durante el push
      throw new Error('timeout')
    }))
    try {
      const res = await processReq()
      expect(res.status).toBe(200)
      expect(row.status).toBe('completed')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('el push incluye el id de la fila (baw_interaction_id) para la prueba', async () => {
    vi.stubEnv('ALICIA_WEBHOOK_URL', 'https://alicia.test/incoming')
    const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    try {
      await processReq()
      const body = JSON.parse((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body as string)
      expect(body.baw_interaction_id).toBe(INT.discordCommand)
    } finally {
      vi.unstubAllGlobals()
    }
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

  it('scopes no planos (arreglo multidimensional) → credencial rechazada', async () => {
    const nested = 'sk_live_nest' + '5'.repeat(44)
    tables.agent_credentials.push({ ...(await credential(nested, ORG_A, [])), scopes: [['*', 'occupants:write']] })
    const res = await createOccupant({}, nested)
    expect(res.status).toBe(403)
    expect((await res.json()).error.code).toBe('forbidden_credential_scope')
    expect(await verifyAgentBearer(nested)).toBeNull()
  })

  it("'*' ya no es comodín en el catálogo MCP", () => {
    expect(hasScope(['*'], 'occupants:write')).toBe(false)
    expect(toolsForScopes(['*'])).toHaveLength(0)
    expect(forbiddenAgentScopes(['units:read', '*', 'approvals:resolve'])).toEqual(['*', 'approvals:resolve'])
    expect(forbiddenAgentScopes(['units:read', 'approvals:read'])).toEqual([])
    expect(forbiddenAgentScopes([['*']])).toHaveLength(1)
    expect(forbiddenAgentScopes(null)).toHaveLength(1)
    expect(forbiddenAgentScopes(['units:read', null])).toHaveLength(1)
  })
})
