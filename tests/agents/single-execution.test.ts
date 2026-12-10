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
import * as agentRunRoute from '@/app/api/v1/agents/[id]/run/route'
import { archiveEntity } from '@/lib/lifecycle'
import { hashApiKey } from '@/lib/agents/auth'
import { executeApprovalGrant } from '@/lib/agents/v1/approval-execution'
import {
  IDEMPOTENCY_IN_PROGRESS,
  checkIdempotency,
  persistIdempotency,
  releaseIdempotency,
} from '@/lib/agents/v1/idempotency'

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
        scopes: ['occupants:write', 'agents:run'],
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
    discord_approvers: [{ org_id: ORG_A, discord_user_id: '111111111111111111' }],
    idempotency_keys: [],
  }
  // UNIQUE de idempotency_keys como en prod, y gt/lt evaluados (vencimientos).
  baseDb = makeFakeSupabase(tables, {
    unique: { idempotency_keys: ['org_id', 'agent_id', 'idempotency_key'] },
    evalRange: true,
  })
  h.db = baseDb
})

afterEach(() => {
  vi.unstubAllEnvs()
})

// fail: la BD no aplica y responde error sin SQLSTATE (incierto para el que llama).
// reject: la BD rechaza con SQLSTATE 23514 (confirmado sin efecto).
// commit: la escritura SÍ se aplica pero la respuesta se pierde (error sin SQLSTATE).
// throw: excepción. delay: aplica normal pero tarde (para forzar solapamiento).
type Hook = (
  table: string,
  op: 'insert' | 'update' | 'delete',
  payload: Row
) => 'fail' | 'reject' | 'commit' | 'throw' | 'delay' | void

/** Inyecta fallas en inserts/updates de una tabla, sobre el Supabase en memoria. */
function injectFaults(hook: Hook) {
  h.db = {
    ...baseDb,
    from: (table: string) => {
      const b = baseDb.from(table)
      const wrap = (op: 'insert' | 'update' | 'delete', orig: (p: Row) => unknown) => (p: Row = {}) => {
        const r = hook(table, op, p)
        if (!r) return orig(p)
        if (r === 'commit') {
          const inner = orig(p) as Record<string, (...a: unknown[]) => unknown>
          const proxy: Record<string, unknown> = {}
          for (const m of ['select', 'single', 'maybeSingle', 'eq', 'in', 'gt', 'lt', 'is']) {
            proxy[m] = (...a: unknown[]) => {
              if (typeof inner[m] === 'function') inner[m](...a)
              return proxy
            }
          }
          proxy.then = (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) =>
            (inner as unknown as PromiseLike<unknown>)
              .then(() => ({ data: null, error: { message: 'respuesta perdida' } }))
              .then(res, rej)
          return proxy
        }
        if (r === 'delay') {
          // Retrasa el efecto para que las llamadas concurrentes se solapen de verdad.
          const inner = orig(p) as Record<string, (...a: unknown[]) => unknown>
          const proxy: Record<string, unknown> = {}
          for (const m of ['select', 'single', 'maybeSingle', 'eq', 'in', 'gt', 'lt', 'is']) {
            proxy[m] = (...a: unknown[]) => {
              if (typeof inner[m] === 'function') inner[m](...a)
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
            : Promise.resolve({
                data: null,
                error: r === 'reject' ? { code: '23514', message: `rechazo en ${table}.${op}` } : { message: `falla en ${table}.${op}` },
              })
        const chain: Record<string, unknown> = {}
        for (const m of ['select', 'single', 'maybeSingle', 'eq', 'in', 'gt', 'lt', 'is']) chain[m] = () => chain
        chain.then = (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => outcome.then(res, rej)
        return chain
      }
      const origDelete = b.delete
      return Object.assign(b, {
        insert: wrap('insert', b.insert),
        update: wrap('update', b.update),
        delete: wrap('delete', () => origDelete()),
      })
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

  it('INSERT confirmado con respuesta perdida (5xx) → la clave queda en curso; el reintento NO duplica', async () => {
    let once = true
    injectFaults((table, op) => {
      if (table === 'occupants' && op === 'insert' && once) {
        once = false
        return 'commit'
      }
    })
    const first = await createOccupant({ 'idempotency-key': 'k-5' })
    expect(first.status).toBe(500)
    expect(tables.occupants).toHaveLength(1) // el efecto sí ocurrió
    expect(tables.idempotency_keys[0]).toMatchObject({ response_status: IDEMPOTENCY_IN_PROGRESS })
    const retry = await createOccupant({ 'idempotency-key': 'k-5' })
    expect(retry.status).toBe(409)
    expect((await retry.json()).error.code).toBe('idempotency_in_progress')
    expect(tables.occupants).toHaveLength(1)
  })

  it('encolar la aprobación con respuesta perdida tampoco libera la clave', async () => {
    tables.agent_policies[0].per_action = {}
    let once = true
    injectFaults((table, op) => {
      if (table === 'agent_approvals' && op === 'insert' && once) {
        once = false
        return 'commit'
      }
    })
    expect((await createOccupant({ 'idempotency-key': 'k-5b' })).status).toBe(500)
    expect((await createOccupant({ 'idempotency-key': 'k-5b' })).status).toBe(409)
    expect(tables.agent_approvals).toHaveLength(1)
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
      endpoint: '/v1/occupants',
      method: 'POST',
      request_hash: 'viejo',
      response_status: 200,
      response_body: { old: true },
      expires_at: expiredAt,
    })
    // Retrasar el borrado de la fila vencida hace que ambos la lean antes de
    // que cualquiera la borre: después, el INSERT con UNIQUE decide.
    injectFaults((table, op) =>
      (table === 'occupants' && op === 'insert') || (table === 'idempotency_keys' && op === 'delete') ? 'delay' : undefined
    )
    const results = await Promise.all([
      createOccupant({ 'idempotency-key': 'k-9' }),
      createOccupant({ 'idempotency-key': 'k-9' }),
    ])
    expect(results.map((r) => r.status).sort()).toEqual([200, 409])
    expect(tables.occupants).toHaveLength(1)
    expect(tables.idempotency_keys).toHaveLength(1)
    // Fila nueva (id nuevo): el dueño anterior ya no puede tocarla.
    expect(tables.idempotency_keys[0]).toMatchObject({ response_status: 200 })
    expect(tables.idempotency_keys[0].id).not.toBe('idem-old')
  })

  it('un dueño anterior tardío no puede escribir ni borrar la reserva nueva', async () => {
    tables.idempotency_keys.push({
      id: 'idem-old',
      org_id: ORG_A,
      agent_id: AGENT,
      idempotency_key: 'k-10',
      endpoint: '/v1/occupants',
      method: 'POST',
      request_hash: 'viejo',
      response_status: 200,
      response_body: { old: true },
      expires_at: new Date(Date.now() - 60_000).toISOString(),
    })
    const ctx = { orgId: ORG_A, agentId: AGENT, credentialId: 'cred-wrtr', endpoint: '/v1/occupants', method: 'POST' as const }
    const req = new NextRequest('https://baw-os.test/x', { headers: { 'idempotency-key': 'k-10' } })
    const fresh = await checkIdempotency(req, ctx, '{"name":"x"}')
    expect(fresh).toMatchObject({ hit: false })
    const freshId = (fresh as { reservationId: string }).reservationId
    expect(freshId).not.toBe('idem-old')
    // El dueño de la generación anterior termina tarde: ni guardar ni liberar le funciona.
    const stale = { hit: false as const, key: 'k-10', bodyHash: 'viejo', reservationId: 'idem-old' }
    await persistIdempotency(ctx, stale, 200, { stale: true }).catch(() => {})
    await releaseIdempotency(ctx, stale)
    expect(tables.idempotency_keys).toHaveLength(1)
    expect(tables.idempotency_keys[0]).toMatchObject({ id: freshId, response_status: IDEMPOTENCY_IN_PROGRESS })
  })

  it('una reserva en curso vencida (efecto incierto) nunca se retoma', async () => {
    tables.idempotency_keys.push({
      id: 'idem-stuck',
      org_id: ORG_A,
      agent_id: AGENT,
      idempotency_key: 'k-11',
      endpoint: '/v1/occupants',
      method: 'POST',
      request_hash: 'x',
      response_status: IDEMPOTENCY_IN_PROGRESS,
      response_body: { state: 'in_progress' },
      expires_at: new Date(Date.now() - 60_000).toISOString(),
    })
    const res = await createOccupant({ 'idempotency-key': 'k-11' })
    expect(res.status).toBe(409)
    expect(tables.occupants).toHaveLength(0)
  })

  it('la misma clave en otro endpoint → 409 conflict (no devuelve la respuesta de otra operación)', async () => {
    const ctx = { orgId: ORG_A, agentId: AGENT, credentialId: 'c', endpoint: '/v1/tasks', method: 'POST' as const }
    expect((await createOccupant({ 'idempotency-key': 'k-12' }, 'Mismo')).status).toBe(200)
    const req = new NextRequest('https://baw-os.test/x', { headers: { 'idempotency-key': 'k-12' } })
    expect(await checkIdempotency(req, ctx, JSON.stringify({ name: 'Mismo' }))).toEqual({ conflict: true })
  })

  it('misma clave + misma prueba humana en paralelo → un AUTO, el otro 409, ninguna aprobación', async () => {
    const INTERACTION = '10000000-0000-4000-8000-0000000000aa'
    tables.agent_policies[0].per_action = {}
    tables.agent_interactions.push({
      id: INTERACTION,
      agent_id: AGENT,
      org_id: ORG_A,
      channel: 'app',
      interaction_type: 'chat_message',
      status: 'deferred',
      created_at: new Date(Date.now() - 60_000).toISOString(),
      created_by_user_id: 'u-owner-a',
      discord_user_id: null,
      interaction_id: null,
    })
    injectFaults((table, op) => (table === 'occupants' && op === 'insert' ? 'delay' : undefined))
    const headers = { 'idempotency-key': 'k-13', 'x-baw-trigger': 'human', 'x-baw-interaction-id': INTERACTION }
    const results = await Promise.all([createOccupant(headers), createOccupant(headers)])
    expect(results.map((r) => r.status).sort()).toEqual([200, 409])
    expect(tables.occupants).toHaveLength(1)
    expect(tables.agent_approvals).toHaveLength(0)
  })

  it('INSERT de la reserva confirmado con respuesta perdida → la misma llamada sigue y ejecuta una vez', async () => {
    let once = true
    injectFaults((table, op) => {
      if (table === 'idempotency_keys' && op === 'insert' && once) {
        once = false
        return 'commit'
      }
    })
    const res = await createOccupant({ 'idempotency-key': 'k-14' })
    expect(res.status).toBe(200)
    expect(tables.occupants).toHaveLength(1)
    expect(tables.idempotency_keys).toHaveLength(1)
    expect(tables.idempotency_keys[0]).toMatchObject({ response_status: 200 })
  })

  it('timeout → relectura → el INSERT de la reserva se confirma tarde: la misma llamada la reconoce y ejecuta', async () => {
    let stash: Row | null = null
    let n = 0
    injectFaults((table, op, p) => {
      if (table !== 'idempotency_keys' || op !== 'insert') return
      n++
      if (n === 1) {
        stash = p // el primer INSERT «sigue en curso»: la relectura no lo ve
        return 'fail'
      }
      if (n === 2 && stash) tables.idempotency_keys.push({ ...stash }) // se confirma antes del segundo intento
    })
    const res = await createOccupant({ 'idempotency-key': 'k-16' })
    expect(res.status).toBe(200)
    expect(tables.occupants).toHaveLength(1)
    expect(tables.idempotency_keys).toHaveLength(1)
    expect(tables.idempotency_keys[0]).toMatchObject({ response_status: 200 })
  })

  it('filas guardadas antes del despliegue con la plantilla /v1/agents/:id/run: replay solo si nombran el mismo agente', async () => {
    const ctxFor = (slug: string) => ({
      orgId: ORG_A,
      agentId: AGENT,
      credentialId: 'c',
      endpoint: `/v1/agents/${slug}/run`,
      legacyEndpoint: '/v1/agents/:id/run',
      method: 'POST' as const,
    })
    const req = new NextRequest('https://baw-os.test/x', { headers: { 'idempotency-key': 'k-17' } })
    const { hashApiKey: hash } = await import('@/lib/agents/auth')
    tables.idempotency_keys.push({
      id: 'legacy',
      org_id: ORG_A,
      agent_id: AGENT,
      idempotency_key: 'k-17',
      endpoint: '/v1/agents/:id/run',
      method: 'POST',
      request_hash: await hash('{}'),
      response_status: 200,
      response_body: { success: true, data: { agent_id: AGENT, run_id: 'r-1' } },
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    })
    expect(await checkIdempotency(req, ctxFor(AGENT), '{}')).toMatchObject({ hit: true, status: 200 })
    expect(await checkIdempotency(req, ctxFor('hugo-cos'), '{}')).toEqual({ conflict: true })
  })

  it('misma clave en otro destino de una ruta con parámetros (agents/:id/run) → conflict, no el 403 cacheado', async () => {
    const run = (slug: string) =>
      agentRunRoute.POST(
        new NextRequest(`https://baw-os.test/api/v1/agents/${slug}/run`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}`, 'idempotency-key': 'k-15' },
          body: '{}',
        })
      )
    tables.agent_policies[0].per_action = { 'agent.run': 'AUTO' }
    const wrong = await run('hugo-cos')
    expect(wrong.status).toBe(403)
    const right = await run(AGENT)
    expect(right.status).toBe(409)
    expect((await right.json()).error.code).toBe('idempotency_conflict')
    expect(tables.idempotency_keys[0]).toMatchObject({ endpoint: '/v1/agents/hugo-cos/run' })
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
        guild_id: 'test-guild',
        member: { user: { id: '111111111111111111', username: 'fran' } },
        data: { custom_id: `baw:${AGENT}:approval:${action}:${APPROVAL}`, component_type: 2 },
      }),
    })
  )

const approval = () => tables.agent_approvals.find((a) => a.id === APPROVAL)!

describe('#182 · una sola ejecución por aprobación', () => {
  it('dos grants simultáneos desde la app → un efecto, una auditoría', async () => {
    seedApproval()
    // Retrasar el reclamo hace que ambos lean 'pending' antes de que uno reclame.
    injectFaults((table, op) => (table === 'agent_approvals' && op === 'update' ? 'delay' : undefined))
    const results = await Promise.all([adminGrant(), adminGrant()])
    expect(results.map((r) => r.status).sort()).toEqual([200, 409])
    expect(tables.occupants).toHaveLength(1)
    expect(tables.agent_runs).toHaveLength(1)
    expect(tables.agent_actions).toHaveLength(1)
    expect(approval()).toMatchObject({ status: 'granted', resolved_by: 'u-owner-a', result: { id: 'new-occupants' } })
  })

  it('app + Discord + executeApprovalGrant a la vez → exactamente un éxito y un efecto', async () => {
    seedApproval()
    injectFaults((table, op) => (table === 'agent_approvals' && op === 'update' ? 'delay' : undefined))
    const [app, discord, direct] = await Promise.all([
      adminGrant(),
      discordClick('grant'),
      executeApprovalGrant({ approvalId: APPROVAL, orgId: ORG_A, audit: { triggeredBy: 'agent', resolvedVia: 'api' } }),
    ])
    const discordText = (await discord.json()).data.content as string
    const wins = [app.status === 200, /aprobada\*\* y ejecutada/.test(discordText), direct.kind === 'granted']
    expect(wins.filter(Boolean)).toHaveLength(1)
    if (app.status !== 200) expect(app.status).toBe(409)
    if (direct.kind !== 'granted') expect(direct.kind).toBe('not_pending')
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

  it('INSERT del dispatcher confirmado con respuesta perdida → incierto: NO vuelve a pending ni se re-ejecuta', async () => {
    seedApproval()
    let once = true
    injectFaults((table, op) => {
      if (table === 'occupants' && op === 'insert' && once) {
        once = false
        return 'commit'
      }
    })
    const first = await adminGrant()
    expect(first.status).toBe(500)
    expect((await first.json()).error.code).toBe('dispatch_unknown')
    expect(approval()).toMatchObject({ status: 'granted', result: expect.objectContaining({ execution: 'unknown' }) })
    expect((await adminGrant()).status).toBe(409)
    expect((await adminDeny()).status).toBe(409)
    expect(tables.occupants).toHaveLength(1)
  })

  it('rechazo confirmado de la BD (SQLSTATE 23xxx) → vuelve a pending; el reintento ejecuta una vez', async () => {
    seedApproval()
    let once = true
    injectFaults((table, op) => {
      if (table === 'occupants' && op === 'insert' && once) {
        once = false
        return 'reject'
      }
    })
    expect((await adminGrant()).status).toBe(500)
    expect(approval().status).toBe('pending')
    expect((await adminGrant()).status).toBe(200)
    expect(tables.occupants).toHaveLength(1)
  })

  it('reclamo confirmado con respuesta perdida → se recupera por claim y ejecuta una sola vez', async () => {
    seedApproval()
    let once = true
    injectFaults((table, op, p) => {
      if (table === 'agent_approvals' && op === 'update' && p.status === 'granted' && once) {
        once = false
        return 'commit'
      }
    })
    expect((await adminGrant()).status).toBe(200)
    expect(approval()).toMatchObject({ status: 'granted', result: { id: 'new-occupants' } })
    expect((await adminGrant()).status).toBe(409)
    expect(tables.occupants).toHaveLength(1)
    expect(tables.agent_actions).toHaveLength(1)
  })

  it('Discord: denegar una aprobación vencida → «expiró» y queda expired', async () => {
    seedApproval({ expires_at: new Date(Date.now() - 1000).toISOString() })
    const body = await (await discordClick('deny')).json()
    expect(body.data.content).toMatch(/expiró/)
    expect(approval().status).toBe('expired')
  })

  it('deny con error de BD → 500 y la aprobación sigue pendiente (no dice «ya resuelta»)', async () => {
    seedApproval()
    injectFaults((table, op, p) => (table === 'agent_approvals' && op === 'update' && p.status === 'denied' ? 'fail' : undefined))
    const res = await adminDeny()
    expect(res.status).toBe(500)
    const discord = await (await discordClick('deny')).json()
    expect(discord.data.content).toMatch(/puede seguir pendiente/)
    expect(approval().status).toBe('pending')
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

  it('el reclamo falla una vez sin aplicarse → se reintenta en la misma llamada y ejecuta una vez', async () => {
    seedApproval()
    let once = true
    injectFaults((table, op, p) => {
      if (table === 'agent_approvals' && op === 'update' && p.status === 'granted' && once) {
        once = false
        return 'fail'
      }
    })
    expect((await adminGrant()).status).toBe(200)
    expect(tables.occupants).toHaveLength(1)
  })

  it('el reclamo falla siempre → 503 reintentable (no «ya resuelta»), sigue pending y nada se ejecutó', async () => {
    seedApproval()
    injectFaults((table, op, p) => (table === 'agent_approvals' && op === 'update' && p.status === 'granted' ? 'fail' : undefined))
    const first = await adminGrant()
    expect(first.status).toBe(503)
    expect((await first.json()).error.code).toBe('persist_error')
    expect(approval().status).toBe('pending')
    expect(tables.occupants).toHaveLength(0)
    h.db = baseDb
    expect((await adminGrant()).status).toBe(200)
    expect(tables.occupants).toHaveLength(1)
  })

  it('timeout → relectura → el reclamo se confirma tarde: la misma llamada lo reconoce y ejecuta una vez', async () => {
    seedApproval()
    let stash: Row | null = null
    let n = 0
    injectFaults((table, op, p) => {
      if (table !== 'agent_approvals' || op !== 'update' || p.status !== 'granted') return
      n++
      if (n === 1) {
        stash = p // el primer UPDATE «sigue en curso»: no se aplica todavía
        return 'fail'
      }
      if (n === 2 && stash) Object.assign(approval(), stash) // …y se confirma antes del reintento
    })
    expect((await adminGrant()).status).toBe(200)
    expect(tables.occupants).toHaveLength(1)
    expect(approval()).toMatchObject({ status: 'granted', result: { id: 'new-occupants' } })
  })

  it('reencolar confirmado con respuesta perdida → informa requeued (sigue pendiente)', async () => {
    seedApproval({ action_type: 'payment.record', payload: { contract_id: 'contract-809', amount: 1 } })
    injectFaults((table, op, p) => (table === 'agent_approvals' && op === 'update' && p.status === 'pending' ? 'commit' : undefined))
    const outcome = await executeApprovalGrant({ approvalId: APPROVAL, orgId: ORG_A, audit: { triggeredBy: 'agent', resolvedVia: 'api' } })
    expect(outcome).toMatchObject({ kind: 'dispatch_failed', requeued: true })
    expect(approval().status).toBe('pending')
  })

  it('auditoría fallida tras el efecto → éxito con audited:false (y sin re-ejecución)', async () => {
    seedApproval()
    injectFaults((table, op) => (table === 'agent_runs' && op === 'insert' ? 'fail' : undefined))
    const res = await adminGrant()
    expect(res.status).toBe(200)
    expect((await res.json()).data).toMatchObject({ status: 'granted', audited: false })
    h.db = baseDb
    expect((await adminGrant()).status).toBe(409)
    expect(tables.occupants).toHaveLength(1)
  })

  it('archivado de edificio con cascada fallida → excepción (no cuenta como éxito)', async () => {
    tables.buildings = [{ id: 'b-1', org_id: ORG_A }]
    tables.units = [{ id: 'u-1', building_id: 'b-1', org_id: ORG_A }]
    injectFaults((table, op) => (table === 'units' && op === 'update' ? 'fail' : undefined))
    await expect(archiveEntity(h.db as never, 'building', 'b-1', ORG_A)).rejects.toThrow(/El edificio se archivó, pero sus unidades no/)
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
