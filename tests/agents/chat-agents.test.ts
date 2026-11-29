// #179: el chat in-app solo ofrece agentes que pueden contestar (credencial activa
// con `interactions:read`). Los solo-MCP (grok-bot) se listan deshabilitados y el
// servidor los rechaza sin crear una interacción `deferred` huérfana.
//
// Simulado: Supabase (en memoria), auth.getUser() y cookies(). Nada sale a la red
// ni toca la BD de prod.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'
import { makeFakeSupabase, type Row } from '../helpers/fake-supabase'

const h = vi.hoisted(() => ({
  user: null as null | { id: string },
  cookies: {} as Record<string, string>,
  db: null as unknown,
}))

vi.mock('next/headers', () => ({
  cookies: () => ({
    get: (name: string) => (name in h.cookies ? { name, value: h.cookies[name] } : undefined),
    getAll: () => Object.entries(h.cookies).map(([name, value]) => ({ name, value })),
    set: () => {},
  }),
}))
vi.mock('@/lib/supabase-server', () => ({
  createSupabaseServer: () => ({
    auth: { getUser: async () => ({ data: { user: h.user }, error: null }) },
  }),
}))
vi.mock('@/lib/api-auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api-auth')>()),
  createServiceClient: () => h.db,
}))
vi.mock('@/lib/supabase', () => ({ createServiceClient: () => h.db }))

import { connectedAgents, MCP_ONLY_MESSAGE, NO_CREDENTIAL_MESSAGE, EXPIRED_CREDENTIAL_MESSAGE } from '@/lib/agents/chat-agents'
import * as conversationsRoute from '@/app/api/chat/conversations/route'
import * as messagesRoute from '@/app/api/chat/conversations/[id]/messages/route'

const ORG_A = '00000000-0000-0000-0000-00000000000a'
const ORG_B = '00000000-0000-0000-0000-00000000000b'
const agent = (id: string) => ({ id, display_name: id, full_name: `Agente ${id}`, role_label: null, domain: 'ops', status: 'beta' })

let tables: Record<string, Row[]>

function post(url: string, body: unknown) {
  return new NextRequest(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}
const params = (id: string) => ({ params: Promise.resolve({ id }) })
const send = (convId: string) =>
  messagesRoute.POST(post(`http://x/api/chat/conversations/${convId}/messages`, { text: 'hola' }), params(convId))

beforeEach(() => {
  h.user = { id: 'u-owner-a' }
  h.cookies = { baw_active_org_id: ORG_A }
  tables = {
    platform_admins: [],
    org_members: [
      { user_id: 'u-owner-a', org_id: ORG_A, role: 'pm_owner', created_at: '2026-01-01', is_active: true },
    ],
    agents: ['alicia-ops', 'grok-bot', 'wild-bot', 'only-b', 'exp-bot', 'multi-bot', 'stale-bot', 'dead-bot'].map(agent),
    agent_credentials: [
      // con scope → chateable
      { id: 'c1', org_id: ORG_A, agent_id: 'alicia-ops', status: 'active', scopes: ['units:read', 'interactions:read'], expires_at: null },
      // solo-MCP: credencial activa sin interactions:read
      { id: 'c2', org_id: ORG_A, agent_id: 'grok-bot', status: 'active', scopes: ['units:read', 'incidents:read'], expires_at: null },
      // comodín: auth lo deja pasar por GET /v1/interactions
      { id: 'c3', org_id: ORG_A, agent_id: 'wild-bot', status: 'active', scopes: ['*'], expires_at: null },
      // el scope solo existe en una credencial revocada → no cuenta
      { id: 'c4', org_id: ORG_A, agent_id: 'grok-bot', status: 'revoked', scopes: ['interactions:read'], expires_at: null },
      // el scope solo existe en una credencial vencida → no cuenta
      { id: 'c5', org_id: ORG_A, agent_id: 'exp-bot', status: 'active', scopes: ['interactions:read'], expires_at: '2020-01-01T00:00:00Z' },
      // vencida (status 'expired') con el scope + activa sin él: se venció, no es «solo MCP»
      { id: 'c10', org_id: ORG_A, agent_id: 'stale-bot', status: 'expired', scopes: ['interactions:read'], expires_at: '2020-01-01T00:00:00Z' },
      { id: 'c11', org_id: ORG_A, agent_id: 'stale-bot', status: 'active', scopes: ['units:read'], expires_at: null },
      // solo credencial 'expired' (ninguna activa): no se lista
      { id: 'c12', org_id: ORG_A, agent_id: 'dead-bot', status: 'expired', scopes: ['interactions:read'], expires_at: '2020-01-01T00:00:00Z' },
      // varias credenciales: basta una con el scope
      { id: 'c6', org_id: ORG_A, agent_id: 'multi-bot', status: 'active', scopes: ['units:read'], expires_at: null },
      { id: 'c7', org_id: ORG_A, agent_id: 'multi-bot', status: 'active', scopes: ['interactions:read'], expires_at: null },
      // otra org
      { id: 'c8', org_id: ORG_B, agent_id: 'only-b', status: 'active', scopes: ['interactions:read'], expires_at: null },
      { id: 'c9', org_id: ORG_B, agent_id: 'alicia-ops', status: 'active', scopes: ['interactions:read'], expires_at: null },
    ],
    agent_conversations: [
      { id: 'conv-alicia', org_id: ORG_A, agent_id: 'alicia-ops', title: null, created_at: '2026-06-23', last_message_at: '2026-06-23' },
      { id: 'conv-grok', org_id: ORG_A, agent_id: 'grok-bot', title: null, created_at: '2026-06-23', last_message_at: '2026-06-22' },
    ],
    agent_interactions: [],
  }
  h.db = makeFakeSupabase(tables)
})

describe('connectedAgents (#179)', () => {
  it('pide scopes y expires_at a la BD (si no, nadie sería chateable en Supabase real)', async () => {
    const asked: string[] = []
    const real = h.db as { from: (t: string) => { select: (c: string, ...r: unknown[]) => unknown } }
    const from = real.from
    real.from = (t: string) => {
      const b = from(t)
      const select = b.select
      b.select = (c: string, ...r: unknown[]) => {
        if (t === 'agent_credentials') asked.push(c)
        return select(c, ...r)
      }
      return b
    }
    await connectedAgents(h.db as never, ORG_A)
    expect(asked.length).toBeGreaterThanOrEqual(1)
    for (const cols of asked) {
      expect(cols.split(',').map((c) => c.trim())).toEqual(expect.arrayContaining(['agent_id', 'scopes', 'expires_at']))
    }
  })

  it('marca chateable solo al agente con credencial activa y vigente con interactions:read (o *)', async () => {
    const list = await connectedAgents(h.db as never, ORG_A)
    const byId = Object.fromEntries(list.map((a) => [a.id, a]))
    expect(byId['alicia-ops'].chateable).toBe(true)
    expect(byId['alicia-ops'].chat_unavailable_reason).toBeNull()
    expect(byId['wild-bot'].chateable).toBe(true)
    expect(byId['multi-bot'].chateable).toBe(true)
    // sin scope → listado pero no chateable, con el texto exacto
    expect(byId['grok-bot'].chateable).toBe(false)
    expect(byId['grok-bot'].chat_unavailable_reason).toBe('Solo opera desde su propia app (MCP). Háblale ahí.')
    expect(MCP_ONLY_MESSAGE).toBe('Solo opera desde su propia app (MCP). Háblale ahí.')
    // credencial vencida: no puede recoger mensajes
    expect(byId['exp-bot'].chateable).toBe(false)
    expect(byId['exp-bot'].chat_unavailable_reason).toBe(EXPIRED_CREDENTIAL_MESSAGE) // no «solo MCP»
    expect(byId['stale-bot'].chateable).toBe(false)
    expect(byId['stale-bot'].chat_unavailable_reason).toBe(EXPIRED_CREDENTIAL_MESSAGE)
    expect(byId['dead-bot']).toBeUndefined()
  })

  it('un agente de otra org no aparece', async () => {
    const ids = (await connectedAgents(h.db as never, ORG_A)).map((a) => a.id)
    expect(ids).not.toContain('only-b')
    const idsB = (await connectedAgents(h.db as never, ORG_B)).map((a) => a.id).sort()
    expect(idsB).toEqual(['alicia-ops', 'only-b'])
  })

  it('el scope de una credencial de otra org no vuelve chateable al agente en esta org', async () => {
    // grok-bot en ORG_A sin scope; el scope existe solo en ORG_B
    tables.agent_credentials.push({ id: 'cx', org_id: ORG_B, agent_id: 'grok-bot', status: 'active', scopes: ['interactions:read'], expires_at: null })
    const grok = (await connectedAgents(h.db as never, ORG_A)).find((a) => a.id === 'grok-bot')!
    expect(grok.chateable).toBe(false)
  })
})

describe('GET /api/chat/conversations (#179)', () => {
  it('lista el agente solo-MCP como no chateable y marca sus hilos viejos', async () => {
    const json = await (await conversationsRoute.GET()).json()
    const grok = json.data.agents.find((a: { id: string }) => a.id === 'grok-bot')
    expect(grok).toMatchObject({ chateable: false, chat_unavailable_reason: MCP_ONLY_MESSAGE })
    expect(json.data.agents.find((a: { id: string }) => a.id === 'alicia-ops').chateable).toBe(true)
    expect(json.data.agents.map((a: { id: string }) => a.id)).not.toContain('only-b')
    const conv = (id: string) => json.data.conversations.find((c: { id: string }) => c.id === id)
    expect(conv('conv-alicia').agent_chateable).toBe(true)
    expect(conv('conv-grok').agent_chateable).toBe(false)
    expect(conv('conv-grok').agent_chat_unavailable_reason).toBe(MCP_ONLY_MESSAGE)
  })
})

describe('hilos de un agente sin ninguna credencial activa (#179)', () => {
  it('muestran el motivo real, no «solo MCP»', async () => {
    tables.agent_conversations.push({ id: 'conv-sin-cred', org_id: ORG_A, agent_id: 'only-b', title: null, created_at: '2026-06-23', last_message_at: '2026-06-21' })
    const json = await (await conversationsRoute.GET()).json()
    const conv = json.data.conversations.find((c: { id: string }) => c.id === 'conv-sin-cred')
    expect(conv.agent_chateable).toBe(false)
    expect(conv.agent_chat_unavailable_reason).toBe(NO_CREDENTIAL_MESSAGE)
    expect((await send('conv-sin-cred')).status).toBe(409)
    expect(tables.agent_interactions).toHaveLength(0)
  })
})

describe('POST /api/chat/conversations (#179)', () => {
  it('con scope → crea la conversación', async () => {
    const res = await conversationsRoute.POST(post('http://x/api/chat/conversations', { agent_id: 'alicia-ops' }))
    expect(res.status).toBe(200)
  })

  it('sin scope → 409 con el mensaje y no se crea conversación', async () => {
    const before = tables.agent_conversations.length
    const res = await conversationsRoute.POST(post('http://x/api/chat/conversations', { agent_id: 'grok-bot' }))
    expect(res.status).toBe(409)
    expect((await res.json()).error).toBe(MCP_ONLY_MESSAGE)
    expect(tables.agent_conversations).toHaveLength(before)
  })

  it('agente de otra org → 400', async () => {
    const res = await conversationsRoute.POST(post('http://x/api/chat/conversations', { agent_id: 'only-b' }))
    expect(res.status).toBe(400)
  })
})

describe('POST /api/chat/conversations/[id]/messages (#179)', () => {
  it('con scope → crea la interacción deferred', async () => {
    const res = await send('conv-alicia')
    expect(res.status).toBe(200)
    expect(tables.agent_interactions).toHaveLength(1)
    expect(tables.agent_interactions[0]).toMatchObject({ agent_id: 'alicia-ops', org_id: ORG_A, status: 'deferred' })
  })

  it('sin scope → 409 claro y NO se crea ninguna interacción huérfana', async () => {
    const res = await send('conv-grok')
    expect(res.status).toBe(409)
    expect((await res.json()).error).toBe(MCP_ONLY_MESSAGE)
    expect(tables.agent_interactions).toHaveLength(0)
  })
})
