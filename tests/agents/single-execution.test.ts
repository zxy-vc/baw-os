// #190 y #182: una sola ejecución.
//
//  - #190: la idempotencia v1 reserva el Idempotency-Key ANTES del efecto. Dos
//    reintentos simultáneos con la misma clave ejecutan una sola vez; un 5xx o
//    un DISABLED liberan la reserva; si guardar la respuesta falla después del
//    efecto, la clave queda «en curso» y no se re-ejecuta.
//  - #182: cada aprobación se ejecuta una sola vez, sin importar cuántas
//    resoluciones lleguen a la vez ni por dónde (app, Discord, executeApprovalGrant).
//
// Qué es real y qué es simulado:
//  - Real: authenticateAgentRequest (hash + scopes), v1Write, idempotencia,
//    clasificador, la ruta v1 de occupants, /api/admin/approvals/:id/grant|deny
//    (requireAdminCaller + resolveOrgId), el endpoint de Discord, el dispatcher
//    y executeApprovalGrant.
//  - Simulado: Supabase (en memoria, con el UNIQUE de idempotency_keys), la
//    sesión humana (auth.getUser + cookie) y la firma Ed25519 de Discord.
//    Nada sale a la red; ni Stripe, ni FacturAPI, ni la BD de prod.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { NextRequest } from 'next/server'
import { makeFakeSupabase, type Row } from '../helpers/fake-supabase'

const h = vi.hoisted(() => ({
  db: null as unknown,
  user: null as null | { id: string },
  cookies: {} as Record<string, string>,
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
vi.mock('@/lib/agents/discord-verify', () => ({
  verifyDiscordRequest: async (req: Request) => ({ valid: true, rawBody: await req.text() }),
}))

import * as occupantsRoute from '@/app/api/v1/occupants/route'
import * as adminGrantRoute from '@/app/api/admin/approvals/[id]/grant/route'
import * as adminDenyRoute from '@/app/api/admin/approvals/[id]/deny/route'
import * as discordRoute from '@/app/api/agents/discord-interactions/route'
import { hashApiKey } from '@/lib/agents/auth'
import { executeApprovalGrant } from '@/lib/agents/v1/approval-execution'
import { IDEMPOTENCY_IN_PROGRESS } from '@/lib/agents/v1/idempotency'

const ORG_A = '00000000-0000-4000-8000-00000000000a'
const AGENT = 'alicia-ops'
const KEY = 'sk_live_wrtr' + '1'.repeat(44)
const APPROVAL = '50000000-0000-4000-8000-000000000001'

let tables: Record<string, Row[]>
let baseDb: ReturnType<typeof makeFakeSupabase>

beforeEach(async () => {
  vi.stubEnv('DISCORD_PUBLIC_KEY', 'test')
  vi.stubEnv('DISCORD_DEFAULT_ORG_ID', ORG_A)
  h.user = { id: 'u-owner-a' }
  h.cookies = { baw_active_org_id: ORG_A }
  tables = {
    agent_credentials: [
      {
        id: 'cred-wrtr',
        org_id: ORG_A,
        agent_id: AGENT,
        api_key_prefix: KEY.slice(0, 12),
        api_key_hash: await hashApiKey(KEY),
        scopes: ['occupants:write'],
        status: 'active',
        expires_at: null,
        rate_limit_tier: 'standard',
      },
    ],
    // occupant.create en AUTO por política: así el efecto ocurre en la llamada.
    agent_policies: [
      { org_id: ORG_A, agent_id: AGENT, autonomy_level: 2, per_action: { 'occupant.create': 'AUTO' }, active: true },
    ],
    platform_admins: [],
    org_members: [{ user_id: 'u-owner-a', org_id: ORG_A, role: 'pm_owner', is_active: true, created_at: '2026-01-01' }],
    agent_approvals: [],
    agent_interactions: [],
    occupants: [],
    contracts: [],
    payments: [],
    agent_runs: [],
    agent_actions: [],
    idempotency_keys: [],
  }
  baseDb = makeFakeSupabase(tables, { unique: { idempotency_keys: ['org_id', 'agent_id', 'idempotency_key'] } })
  h.db = baseDb
})

afterEach(() => {
  vi.unstubAllEnvs()
})

type Hook = (table: string, op: 'insert' | 'update', payload: Row) => 'fail' | 'throw' | 'delay' | void

/** Inyecta fallas en inserts/updates de una tabla, sobre el Supabase en memoria. */
function injectFaults(hook: Hook) {
  h.db = {
    ...baseDb,
    from: (table: string) => {
      const b = baseDb.from(table)
      const wrap = (op: 'insert' | 'update', orig: (p: Row) => unknown) => (p: Row) => {
        const r = hook(table, op, p)
        if (!r) return orig(p)
        if (r === 'delay') {
          // Retrasa el efecto para que las llamadas concurrentes se solapen de verdad.
          const inner = orig(p) as Record<string, (...a: unknown[]) => unknown>
          const proxy: Record<string, unknown> = {}
          for (const m of ['select', 'single', 'maybeSingle', 'eq', 'in']) {
            proxy[m] = (...a: unknown[]) => {
              inner[m](...a)
              return proxy
            }
          }
          proxy.then = (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) =>
            new Promise((ok) => setTimeout(ok, 30)).then(() => (inner as unknown as PromiseLike<unknown>).then(res, rej))
          return proxy
        }
        const outcome =
          r === 'throw'
            ? Promise.reject(new Error(`boom en ${table}.${op}`))
            : Promise.resolve({ data: null, error: { code: 'XX000', message: `falla en ${table}.${op}` } })
        const chain: Record<string, unknown> = {}
        for (const m of ['select', 'single', 'maybeSingle', 'eq', 'in', 'gt', 'lt']) chain[m] = () => chain
        chain.then = (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => outcome.then(res, rej)
        return chain
      }
      return Object.assign(b, { insert: wrap('insert', b.insert), update: wrap('update', b.update) })
    },
  }
}

const createOccupant = (headers: Record<string, string> = {}, name = 'Inquilino 809') =>
  occupantsRoute.POST(
    new NextRequest('https://baw-os.test/api/v1/occupants', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}`, ...headers },
      body: JSON.stringify({ name }),
    })
  )

// ── #190 · idempotencia atómica ─────────────────────────────────────────────
describe('#190 · dos reintentos simultáneos ejecutan una sola vez', () => {
  it('misma clave y mismo body en paralelo → un solo efecto; el otro 409 en curso', async () => {
    injectFaults((table, op) => (table === 'occupants' && op === 'insert' ? 'delay' : undefined))
    const results = await Promise.all([
      createOccupant({ 'idempotency-key': 'k-1' }),
      createOccupant({ 'idempotency-key': 'k-1' }),
      createOccupant({ 'idempotency-key': 'k-1' }),
    ])
    const statuses = results.map((r) => r.status).sort()
    expect(statuses).toEqual([200, 409, 409])
    const loser = results.find((r) => r.status === 409)!
    expect((await loser.json()).error.code).toBe('idempotency_in_progress')
    expect(tables.occupants).toHaveLength(1)
    expect(tables.agent_actions).toHaveLength(1)
    expect(tables.idempotency_keys).toHaveLength(1)
  })

  it('un reintento después de terminar recibe la respuesta guardada, sin re-ejecutar', async () => {
    const first = await createOccupant({ 'idempotency-key': 'k-2' })
    const second = await createOccupant({ 'idempotency-key': 'k-2' })
    expect(first.status).toBe(200)
    expect(second.status).toBe(200)
    expect(await second.json()).toEqual(await first.json())
    expect(tables.occupants).toHaveLength(1)
    expect(tables.idempotency_keys[0]).toMatchObject({ response_status: 200 })
  })

  it('misma clave con otro body → 409 conflict (también mientras la primera sigue en curso)', async () => {
    injectFaults((table, op) => (table === 'occupants' && op === 'insert' ? 'delay' : undefined))
    const [a, b] = await Promise.all([
      createOccupant({ 'idempotency-key': 'k-3' }, 'A'),
      createOccupant({ 'idempotency-key': 'k-3' }, 'B'),
    ])
    expect([a.status, b.status].sort()).toEqual([200, 409])
    const loser = a.status === 409 ? a : b
    expect((await loser.json()).error.code).toBe('idempotency_conflict')
    expect(tables.occupants).toHaveLength(1)
  })

  it('REQUIRE_APPROVAL en paralelo con la misma clave → una sola aprobación', async () => {
    tables.agent_policies[0].per_action = {}
    injectFaults((table, op) => (table === 'agent_approvals' && op === 'insert' ? 'delay' : undefined))
    const results = await Promise.all([
      createOccupant({ 'idempotency-key': 'k-4' }),
      createOccupant({ 'idempotency-key': 'k-4' }),
    ])
    expect(results.map((r) => r.status).sort()).toEqual([202, 409])
    expect(tables.agent_approvals).toHaveLength(1)
    const retry = await createOccupant({ 'idempotency-key': 'k-4' })
    expect(retry.status).toBe(202)
    expect(tables.agent_approvals).toHaveLength(1)
  })

  it('un 5xx libera la reserva: el reintento con la misma clave sí ejecuta', async () => {
    let failOnce = true
    injectFaults((table, op) => {
      if (table === 'occupants' && op === 'insert' && failOnce) {
        failOnce = false
        return 'fail'
      }
    })
    const first = await createOccupant({ 'idempotency-key': 'k-5' })
    expect(first.status).toBe(500)
    expect(tables.idempotency_keys).toHaveLength(0)
    const retry = await createOccupant({ 'idempotency-key': 'k-5' })
    expect(retry.status).toBe(200)
    expect(tables.occupants).toHaveLength(1)
  })

  it('DISABLED no deja la clave ocupada', async () => {
    tables.agent_policies[0].autonomy_level = 0
    const disabled = await createOccupant({ 'idempotency-key': 'k-6' })
    expect(disabled.status).toBeGreaterThanOrEqual(400)
    expect(tables.idempotency_keys).toHaveLength(0)
    tables.agent_policies[0].autonomy_level = 2
    expect((await createOccupant({ 'idempotency-key': 'k-6' })).status).toBe(200)
    expect(tables.occupants).toHaveLength(1)
  })

  it('si guardar la respuesta falla después del efecto, la clave queda en curso y no se re-ejecuta', async () => {
    injectFaults((table, op) => (table === 'idempotency_keys' && op === 'update' ? 'fail' : undefined))
    const first = await createOccupant({ 'idempotency-key': 'k-7' })
    expect(first.status).toBe(200)
    expect(tables.idempotency_keys[0]).toMatchObject({ response_status: IDEMPOTENCY_IN_PROGRESS })
    h.db = baseDb
    const retry = await createOccupant({ 'idempotency-key': 'k-7' })
    expect(retry.status).toBe(409)
    expect(tables.occupants).toHaveLength(1)
  })

  it('si no se puede reservar (falla distinta de la colisión) → 503, sin efecto', async () => {
    injectFaults((table, op) => (table === 'idempotency_keys' && op === 'insert' ? 'fail' : undefined))
    const res = await createOccupant({ 'idempotency-key': 'k-8' })
    expect(res.status).toBe(503)
    expect(tables.occupants).toHaveLength(0)
  })

  it('una clave expirada se retoma una sola vez aunque lleguen dos reintentos a la vez', async () => {
    const expiredAt = new Date(Date.now() - 60_000).toISOString()
    tables.idempotency_keys.push({
      id: 'idem-old',
      org_id: ORG_A,
      agent_id: AGENT,
      idempotency_key: 'k-9',
      request_hash: 'viejo',
      response_status: 200,
      response_body: { old: true },
      expires_at: expiredAt,
    })
    // Retrasar la toma (UPDATE) hace que ambos lean la fila expirada antes de
    // que cualquiera la tome: solo el compare-and-swap sobre expires_at decide.
    injectFaults((table, op) =>
      (table === 'occupants' && op === 'insert') || (table === 'idempotency_keys' && op === 'update') ? 'delay' : undefined
    )
    const results = await Promise.all([
      createOccupant({ 'idempotency-key': 'k-9' }),
      createOccupant({ 'idempotency-key': 'k-9' }),
    ])
    expect(results.map((r) => r.status).sort()).toEqual([200, 409])
    expect(tables.occupants).toHaveLength(1)
    expect(tables.idempotency_keys).toHaveLength(1)
    expect(tables.idempotency_keys[0]).toMatchObject({ id: 'idem-old', response_status: 200 })
  })

  it('sin Idempotency-Key el comportamiento no cambia', async () => {
    expect((await createOccupant()).status).toBe(200)
    expect((await createOccupant()).status).toBe(200)
    expect(tables.occupants).toHaveLength(2)
    expect(tables.idempotency_keys).toHaveLength(0)
  })
})

// ── #182 · una sola ejecución por aprobación ────────────────────────────────
function seedApproval(over: Row = {}) {
  tables.agent_approvals.push({
    id: APPROVAL,
    org_id: ORG_A,
    agent_id: AGENT,
    action_type: 'occupant.create',
    payload: { name: 'Inquilino aprobado' },
    status: 'pending',
    expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    result: null,
    ...over,
  })
}

const params = (id: string) => ({ params: Promise.resolve({ id }) })
const adminGrant = () =>
  adminGrantRoute.POST(new NextRequest(`https://baw-os.test/api/admin/approvals/${APPROVAL}/grant`, { method: 'POST' }), params(APPROVAL))
const adminDeny = () =>
  adminDenyRoute.POST(new NextRequest(`https://baw-os.test/api/admin/approvals/${APPROVAL}/deny`, { method: 'POST' }), params(APPROVAL))
const discordClick = (action: 'grant' | 'deny') =>
  discordRoute.POST(
    new NextRequest('https://baw-os.test/api/agents/discord-interactions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: `evt-${action}-${Math.random()}`,
        type: 3,
        token: 'tok',
        application_id: 'app',
        member: { user: { id: '111111111111111111', username: 'fran' } },
        data: { custom_id: `baw:${AGENT}:approval:${action}:${APPROVAL}`, component_type: 2 },
      }),
    })
  )

const approval = () => tables.agent_approvals.find((a) => a.id === APPROVAL)!

describe('#182 · una sola ejecución por aprobación', () => {
  it('dos grants simultáneos desde la app → un efecto, una auditoría', async () => {
    seedApproval()
    const results = await Promise.all([adminGrant(), adminGrant()])
    expect(results.map((r) => r.status).sort()).toEqual([200, 409])
    expect(tables.occupants).toHaveLength(1)
    expect(tables.agent_runs).toHaveLength(1)
    expect(tables.agent_actions).toHaveLength(1)
    expect(approval()).toMatchObject({ status: 'granted', resolved_by: 'u-owner-a', result: { id: 'new-occupants' } })
  })

  it('app + Discord + executeApprovalGrant a la vez → un solo efecto', async () => {
    seedApproval()
    await Promise.all([
      adminGrant(),
      discordClick('grant'),
      executeApprovalGrant({ approvalId: APPROVAL, orgId: ORG_A, audit: { triggeredBy: 'agent', resolvedVia: 'api' } }),
    ])
    expect(tables.occupants).toHaveLength(1)
    expect(tables.agent_actions).toHaveLength(1)
    expect(approval().status).toBe('granted')
  })

  it('reintentar un grant ya ejecutado → 409, sin efecto nuevo', async () => {
    seedApproval()
    expect((await adminGrant()).status).toBe(200)
    expect((await adminGrant()).status).toBe(409)
    const discord = await (await discordClick('grant')).json()
    expect(discord.data.content).toMatch(/ya fue resuelta/)
    expect(tables.occupants).toHaveLength(1)
    expect(tables.agent_actions).toHaveLength(1)
  })

  it('grant y deny simultáneos → gana uno, nunca ambos', async () => {
    seedApproval()
    const [g, d] = await Promise.all([adminGrant(), adminDeny()])
    expect([g.status, d.status].sort()).toEqual([200, 409])
    expect(approval().status).toBe(g.status === 200 ? 'granted' : 'denied')
    expect(tables.occupants).toHaveLength(g.status === 200 ? 1 : 0)
  })

  it('deny después del grant → 409 y la aprobación sigue granted', async () => {
    seedApproval()
    await adminGrant()
    expect((await adminDeny()).status).toBe(409)
    const discordDeny = await (await discordClick('deny')).json()
    expect(discordDeny.data.content).toMatch(/ya no está pendiente/)
    expect(approval().status).toBe('granted')
  })

  it('falla limpia del dispatcher → vuelve a pending; el reintento ejecuta una vez', async () => {
    seedApproval({
      action_type: 'payment.record',
      payload: { contract_id: 'contract-809', amount: 12000 },
    })
    const first = await adminGrant()
    expect(first.status).toBe(500)
    expect(approval()).toMatchObject({ status: 'pending', resolved_at: null, result: { error: 'contract contract-809 not found' } })
    expect(tables.payments).toHaveLength(0)

    tables.contracts.push({ id: 'contract-809', org_id: ORG_A })
    const results = await Promise.all([adminGrant(), adminGrant()])
    expect(results.map((r) => r.status).sort()).toEqual([200, 409])
    expect(tables.payments).toHaveLength(1)
    expect(approval().status).toBe('granted')
  })

  it('excepción inesperada del dispatcher → queda granted con execution unknown y no se re-ejecuta', async () => {
    seedApproval()
    injectFaults((table, op) => (table === 'occupants' && op === 'insert' ? 'throw' : undefined))
    const first = await adminGrant()
    expect(first.status).toBe(500)
    expect((await first.json()).error.code).toBe('dispatch_unknown')
    expect(approval()).toMatchObject({ status: 'granted', result: expect.objectContaining({ execution: 'unknown' }) })
    h.db = baseDb
    expect((await adminGrant()).status).toBe(409)
    expect(tables.occupants).toHaveLength(0)
  })

  it('si guardar el resultado falla después del efecto, no se re-ejecuta (marcador en curso)', async () => {
    seedApproval()
    injectFaults((table, op, p) =>
      table === 'agent_approvals' && op === 'update' && 'result' in p && !('status' in p) ? 'fail' : undefined
    )
    expect((await adminGrant()).status).toBe(200)
    expect(approval()).toMatchObject({ status: 'granted', result: expect.objectContaining({ execution: 'in_progress' }) })
    h.db = baseDb
    expect((await adminGrant()).status).toBe(409)
    expect(tables.occupants).toHaveLength(1)
  })

  it('aprobación expirada → 410 y queda expired, sin efecto', async () => {
    seedApproval({ expires_at: new Date(Date.now() - 1000).toISOString() })
    expect((await adminGrant()).status).toBe(410)
    expect(approval().status).toBe('expired')
    expect(tables.occupants).toHaveLength(0)
  })

  it('aprobación de otra org → 404 desde la app', async () => {
    seedApproval({ org_id: '00000000-0000-4000-8000-00000000000b' })
    expect((await adminGrant()).status).toBe(404)
    expect(tables.occupants).toHaveLength(0)
  })
})
