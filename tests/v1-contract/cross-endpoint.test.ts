// Comportamientos transversales de v1 que no pertenecen a un solo endpoint:
// idempotencia entre endpoints / concurrente, empates en la paginación y lo que la
// documentación promete pero v1 aún no hace (it.todo).
//
// Los it.fails son BUGS REALES descubiertos al escribir los contratos: afirman el
// comportamiento correcto y hoy fallan. NO se arreglan en este PR (solo tests); el día
// que se corrijan, vitest avisa ("Expect test to fail") y hay que quitar el `.fails`.
import { describe, it, expect, vi } from 'vitest'

vi.mock('@/lib/supabase', async () => (await import('./harness')).supabaseMock)

import * as incidents from '@/app/api/v1/incidents/route'
import * as tasks from '@/app/api/v1/tasks/route'
import * as units from '@/app/api/v1/units/route'
import * as contracts from '@/app/api/v1/contracts/route'
import * as occupants from '@/app/api/v1/occupants/route'
import * as payments from '@/app/api/v1/payments/route'
import * as reservations from '@/app/api/v1/reservations/route'
import * as runs from '@/app/api/v1/runs/route'
import * as approvals from '@/app/api/v1/approvals/route'
import * as interactions from '@/app/api/v1/interactions/route'
import { barrier, call, newWorld, ORG_A, AGENT, type RouteFn } from './harness'
import { useWorld } from './contract'

const ctx = useWorld()

describe('Idempotency-Key', () => {
  // BUG: la caché de idempotencia es por (org, agent, key) y NO por endpoint, aunque la
  // fila guarda `endpoint`. Con un body textualmente igual, la misma llave usada en otro
  // endpoint devuelve la respuesta cacheada del primero y la segunda acción NO se ejecuta
  // (el agente cree que creó la task; solo existe la incidencia).
  // Fuente: src/lib/agents/v1/idempotency.ts:44-66 (el SELECT no filtra ni compara endpoint/method).
  it.fails('BUG: la misma llave en OTRO endpoint no devuelve la respuesta cacheada del primero', async () => {
    const w = ctx.w
    const key = await w.key({ scopes: ['incidents:write', 'tasks:write'] })
    w.policy(ORG_A, AGENT, { autonomy_level: 2 })
    const body = { title: 'Revisar boiler' }
    const first = await call(incidents.POST, { method: 'POST', path: '/incidents', key, body, idempotencyKey: 'misma-llave' })
    expect(first.status).toBe(200)
    const tasksBefore = w.db.count('tasks')

    const second = await call(tasks.POST, { method: 'POST', path: '/tasks', key, body, idempotencyKey: 'misma-llave' })

    // correcto: o se ejecuta la task, o se rechaza con 409; nunca el replay de la incidencia
    expect(second.status === 409 || w.db.count('tasks') === tasksBefore + 1).toBe(true)
    expect(second.json).not.toEqual(first.json)
  })

  // BUG: check-then-act sin reserva atómica: dos requests concurrentes con la misma llave
  // pasan ambas por checkIdempotency (miss) y ejecutan la acción dos veces; el upsert final
  // solo sobrescribe la caché. Un reintento del agente por timeout duplica la escritura.
  // Fuente: src/lib/agents/v1/handler.ts:159 (check) y :292 (persist, después de ejecutar).
  it.fails('BUG: dos requests concurrentes con la misma Idempotency-Key ejecutan UNA sola vez', async () => {
    // barrera determinista: ambas requests consultan la caché (miss) antes de que alguna guarde
    const gate = barrier(2)
    const w = await newWorld({}, { beforeExec: (t, op) => (t === 'idempotency_keys' && op === 'select' ? gate() : undefined) })
    const key = await w.key({ scopes: ['incidents:write'] })
    w.policy(ORG_A, AGENT, { autonomy_level: 2 })
    const n = w.db.count('incidents')
    const send = () => call(incidents.POST, { method: 'POST', path: '/incidents', key, body: { title: 'Fuga' }, idempotencyKey: 'concurrente' })

    await Promise.all([send(), send()])

    expect(w.db.count('incidents')).toBe(n + 1)
  })

  it('misma llave en otro endpoint con body distinto → 409 (el body protege aunque la llave se reutilice)', async () => {
    const w = ctx.w
    const key = await w.key({ scopes: ['incidents:write', 'tasks:write'] })
    w.policy(ORG_A, AGENT, { autonomy_level: 2 })
    await call(incidents.POST, { method: 'POST', path: '/incidents', key, body: { title: 'A' }, idempotencyKey: 'k' })
    const tasksBefore = w.db.count('tasks')
    const r = await call(tasks.POST, { method: 'POST', path: '/tasks', key, body: { title: 'B' }, idempotencyKey: 'k' })
    expect(r.status).toBe(409)
    expect(w.db.count('tasks')).toBe(tasksBefore)
  })

  it('una llave vencida (>24 h) se reutiliza: ejecuta de nuevo y reemplaza la caché', async () => {
    const w = ctx.w
    const key = await w.key({ scopes: ['incidents:write'] })
    w.policy(ORG_A, AGENT, { autonomy_level: 2 })
    const body = { title: 'Fuga' }
    const first = await call(incidents.POST, { method: 'POST', path: '/incidents', key, body, idempotencyKey: 'vieja' })
    w.db.rows('idempotency_keys')[0].expires_at = '2020-01-01T00:00:00.000Z'
    const second = await call(incidents.POST, { method: 'POST', path: '/incidents', key, body, idempotencyKey: 'vieja' })
    expect(second.status).toBe(200)
    expect(second.json.data.id).not.toBe(first.json.data.id)
    expect(w.db.rows('idempotency_keys')).toHaveLength(1)
  })

  it('el TTL de la caché es de 24 h', async () => {
    const w = ctx.w
    const key = await w.key({ scopes: ['incidents:write'] })
    w.policy(ORG_A, AGENT, { autonomy_level: 2 })
    const t0 = Date.now()
    await call(incidents.POST, { method: 'POST', path: '/incidents', key, body: { title: 'x' }, idempotencyKey: 'ttl' })
    const ttl = Date.parse(w.db.rows('idempotency_keys')[0].expires_at as string) - t0
    expect(ttl).toBeGreaterThan(24 * 3600_000 - 5000)
    expect(ttl).toBeLessThan(24 * 3600_000 + 5000)
  })

  it('una llave en blanco equivale a no mandar llave (no cachea)', async () => {
    const w = ctx.w
    const key = await w.key({ scopes: ['incidents:write'] })
    w.policy(ORG_A, AGENT, { autonomy_level: 2 })
    const send = () => call(incidents.POST, { method: 'POST', path: '/incidents', key, body: { title: 'x' }, headers: { 'idempotency-key': '   ' } })
    await send()
    await send()
    expect(w.db.rows('idempotency_keys')).toHaveLength(0)
  })
})

// ── empates en la paginación ────────────────────────────────────────────────
// BUG: el cursor guarda {after_id, after_ts} pero todos los endpoints filtran solo por
// la marca de tiempo (lt/gt after_ts) e ignoran after_id. Filas con la MISMA marca
// (inserts en lote: now() es el de la transacción, imports, backfills) que quedan a
// caballo entre dos páginas se pierden: la página 2 empieza "después" de la marca y
// salta las hermanas. Fuente: src/lib/agents/v1/pagination.ts:8,27 (afterId se decodifica
// pero nunca se usa) y el `if (afterTs) q = q.lt/gt(...)` de cada route.ts de lista
// (p. ej. units/route.ts:28, tasks/route.ts:30, interactions/route.ts:45).
const LIST_ENDPOINTS: {
  name: string
  route: RouteFn
  path: string
  scope: string
  table: string
  orgCol: string
  keyCol: string
  query?: Record<string, string>
}[] = [
  { name: 'units', route: units.GET, path: '/units', scope: 'units:read', table: 'units', orgCol: 'org_id', keyCol: 'created_at' },
  { name: 'contracts', route: contracts.GET, path: '/contracts', scope: 'contracts:read', table: 'contracts', orgCol: 'org_id', keyCol: 'created_at' },
  { name: 'occupants', route: occupants.GET, path: '/occupants', scope: 'occupants:read', table: 'occupants', orgCol: 'org_id', keyCol: 'created_at' },
  { name: 'payments', route: payments.GET, path: '/payments', scope: 'payments:read', table: 'payments', orgCol: 'org_id', keyCol: 'created_at' },
  { name: 'incidents', route: incidents.GET, path: '/incidents', scope: 'incidents:read', table: 'incidents', orgCol: 'org_id', keyCol: 'created_at' },
  { name: 'tasks', route: tasks.GET, path: '/tasks', scope: 'tasks:read', table: 'tasks', orgCol: 'org_id', keyCol: 'created_at' },
  { name: 'reservations', route: reservations.GET, path: '/reservations', scope: 'reservations:read', table: 'reservations', orgCol: 'organization_id', keyCol: 'created_at' },
  { name: 'runs', route: runs.GET, path: '/runs', scope: 'runs:read', table: 'agent_runs', orgCol: 'org_id', keyCol: 'started_at' },
  { name: 'approvals', route: approvals.GET, path: '/approvals', scope: 'approvals:read', table: 'agent_approvals', orgCol: 'org_id', keyCol: 'requested_at', query: { status: 'all' } },
  { name: 'interactions', route: interactions.GET, path: '/interactions', scope: 'interactions:read', table: 'agent_interactions', orgCol: 'org_id', keyCol: 'created_at' },
]

describe('paginación con marcas de tiempo repetidas', () => {
  for (const e of LIST_ENDPOINTS) {
    it.fails(`BUG: ${e.name} no pierde filas cuando varias comparten ${e.keyCol} a caballo entre páginas`, async () => {
      const w = ctx.w
      const rows = w.db.rows(e.table, { [e.orgCol]: ORG_A })
      expect(rows.length).toBeGreaterThanOrEqual(3)
      for (const r of rows) r[e.keyCol] = '2026-06-01T00:00:00.000Z'
      const key = await w.key({ scopes: [e.scope] })

      const all = await call(e.route, { path: e.path, key, query: { ...e.query, limit: 200 } })
      const expected = all.json.data.map((x: { id: string }) => x.id).sort()
      expect(expected).toHaveLength(rows.filter((r) => e.name !== 'interactions' || r.status !== 'completed').length)

      const seen: string[] = []
      let cursor: string | null = null
      let pages = 0
      do {
        const r = await call(e.route, { path: e.path, key, query: { ...e.query, limit: 2, ...(cursor ? { cursor } : {}) } })
        seen.push(...r.json.data.map((x: { id: string }) => x.id))
        cursor = r.json.pagination.next_cursor
        pages++
      } while (cursor && pages < 10)

      expect([...seen].sort()).toEqual(expected)
    })
  }
})

// ── promesas de docs/AGENT_INTEGRATION.md que v1 aún no cumple ──────────────
describe('docs/AGENT_INTEGRATION.md vs. v1 hoy', () => {
  // docs:122 "Idempotency-Key obligatorio en POST/PATCH". Hoy es opcional: sin llave la
  // escritura se ejecuta cada vez (checkIdempotency devuelve miss con key=null).
  it.todo('POST sin Idempotency-Key se rechaza con 400 (docs/AGENT_INTEGRATION.md:122); hoy es opcional')
  // docs:124 "Rate-limit excedido → 429 con Retry-After". agent_policies.rate_caps existe y
  // GET /v1/agents lo muestra, pero ningún endpoint lo aplica.
  it.todo('exceder rate_caps responde 429 con Retry-After (docs/AGENT_INTEGRATION.md:124); hoy rate_caps no se aplica')
  // docs:368 "L0 Disabled: todas las acciones bloqueadas". Los writes responden 403
  // agent_disabled, pero los GET v1 (v1Read) no consultan la policy: un agente en L0 con
  // scopes de lectura sigue leyendo.
  it.todo('un agente en autonomía L0 tampoco lee (hoy solo los writes devuelven 403 agent_disabled)')
  // docs:122 dice PATCH con Idempotency-Key, pero PATCH /v1/interactions/:id no usa v1Write:
  // su protección es de estado (una cerrada no se reabre → 404), no de llave.
  it.todo('PATCH /v1/interactions/:id respeta Idempotency-Key')
})
