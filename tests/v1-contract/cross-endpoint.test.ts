// Comportamientos transversales de v1 que no pertenecen a un solo endpoint:
// idempotencia entre endpoints / concurrente, empates en la paginación y lo que la
// documentación promete pero v1 aún no hace (it.todo).
//
// Los `knownBug(...)` son BUGS REALES descubiertos al escribir los contratos. Cada uno son dos
// tests: «BUG CONOCIDO (hoy)» fija el síntoma exacto y «(comportamiento correcto)» es un
// `it.fails`. NO se arreglan en este PR (solo tests); al corregir, ambos se ponen rojos: borrar
// el primero y quitar `.fails` del segundo (ver contract.ts: knownBug).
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
import { useWorld, knownBug } from './contract'

const ctx = useWorld()

describe('Idempotency-Key', () => {
  // BUG: la caché de idempotencia es por (org, agent, key) y NO por endpoint, aunque la fila guarda
  // `endpoint`. Con un body textualmente igual, la misma llave usada en otro endpoint devuelve la
  // respuesta cacheada del primero y la segunda acción NO se ejecuta (el agente cree que creó la
  // task; solo existe la incidencia).
  // Fuente: src/lib/agents/v1/idempotency.ts:44-66 (el SELECT no filtra ni compara endpoint/method).
  knownBug(
    'la misma Idempotency-Key en OTRO endpoint devuelve la respuesta cacheada del primero y no ejecuta la acción',
    async () => {
      const w = ctx.w
      const key = await w.key({ scopes: ['incidents:write', 'tasks:write'] })
      w.policy(ORG_A, AGENT, { autonomy_level: 2 })
      const body = { title: 'Revisar boiler', priority: 'low' } // válido como incidencia y como task
      const incidentsBefore = w.db.count('incidents')
      const first = await call(incidents.POST, { method: 'POST', path: '/incidents', key, body, idempotencyKey: 'misma-llave' })
      const tasksBefore = w.db.count('tasks')
      const taskIdsBefore = w.db.rows('tasks').map((r) => r.id as string)
      const second = await call(tasks.POST, { method: 'POST', path: '/tasks', key, body, idempotencyKey: 'misma-llave' })
      const tasksCreated = w.db.count('tasks') - tasksBefore
      // reintentos de ambos: con llaves bien acotadas cada endpoint recupera SU respuesta
      const replayFirst = await call(incidents.POST, { method: 'POST', path: '/incidents', key, body, idempotencyKey: 'misma-llave' })
      const replaySecond = await call(tasks.POST, { method: 'POST', path: '/tasks', key, body, idempotencyKey: 'misma-llave' })
      // y de nuevo la incidencia DESPUÉS de todos los reintentos de /tasks
      const replayFirstAfter = await call(incidents.POST, { method: 'POST', path: '/incidents', key, body, idempotencyKey: 'misma-llave' })
      return {
        first, second, replayFirst, replayFirstAfter, replaySecond, tasksCreated,
        incidentsCreated: w.db.count('incidents') - incidentsBefore,
        tasksTotalCreated: w.db.count('tasks') - tasksBefore,
        taskIdsBefore,
        taskRow: second.json.data?.id ? w.db.rows('tasks', { id: second.json.data.id })[0] : undefined,
      }
    },
    ({ first, second, tasksCreated }) => {
      expect(first.status).toBe(200)
      expect(second).toEqual(first) // replay de la incidencia
      expect(tasksCreated).toBe(0)
    },
    // correcto: (a) la 2ª ejecuta SU acción: 200 cuyo id es el de la task NUEVA (no una sembrada) y
    // cada endpoint recupera su respuesta al reintentar sin ejecutar de nuevo; o (b) se rechaza con
    // 409 SIN crear la task. En ambos casos la respuesta cacheada de la incidencia sigue intacta.
    (x) => {
      expect([200, 409]).toContain(x.second.status)
      expect(x.second.json).not.toEqual(x.first.json)
      expect(x.incidentsCreated).toBe(1)
      expect(x.replayFirst).toEqual(x.first) // el conflicto no invalida la caché de la incidencia…
      expect(x.replayFirstAfter).toEqual(x.first) // …ni siquiera tras los reintentos de /tasks
      if (x.second.status === 409) {
        // el reintento de /tasks sigue rechazado: jamás el 200 cacheado de la incidencia
        expect(x.replaySecond.status).toBe(409)
        expect(x.replaySecond.json).not.toEqual(x.first.json)
        expect(x.tasksTotalCreated).toBe(0)
      } else {
        expect(x.tasksCreated).toBe(1)
        expect(x.taskIdsBefore).not.toContain(x.second.json.data.id) // no es una task sembrada
        expect(x.taskRow).toMatchObject({ title: 'Revisar boiler', org_id: ORG_A, created_by: 'agent:alicia-ops' })
        expect(x.replaySecond).toEqual(x.second)
        expect(x.tasksTotalCreated).toBe(1) // los reintentos no ejecutan otra vez
      }
    }
  )

  // BUG: check-then-act sin reserva atómica: dos requests concurrentes con la misma llave pasan
  // ambas por checkIdempotency (miss) y ejecutan la acción dos veces; el upsert final solo
  // sobrescribe la caché. Un reintento del agente por timeout duplica la escritura. La barrera
  // retiene a ambas en la consulta de la caché hasta que las dos llegan (determinista).
  // Fuente: src/lib/agents/v1/handler.ts:159 (check) y :292 (persist, después de ejecutar).
  knownBug(
    'dos requests concurrentes con la misma Idempotency-Key ejecutan la acción DOS veces',
    async () => {
      const gate = barrier(2)
      const w = await newWorld({}, { beforeExec: (t, op) => (t === 'idempotency_keys' && op === 'select' ? gate() : undefined) })
      const key = await w.key({ scopes: ['incidents:write'] })
      w.policy(ORG_A, AGENT, { autonomy_level: 2 })
      const n = w.db.count('incidents')
      const send = () => call(incidents.POST, { method: 'POST', path: '/incidents', key, body: { title: 'Fuga', priority: 'high' }, idempotencyKey: 'concurrente' })
      const [a, b] = await Promise.all([send(), send()])
      return { statuses: [a.status, b.status], created: w.db.count('incidents') - n, ids: [a.json.data?.id, b.json.data?.id] }
    },
    ({ statuses, created, ids: got }) => {
      expect(statuses).toEqual([200, 200])
      expect(created).toBe(2)
      expect(got[0]).not.toBe(got[1])
    },
    // correcto: una sola ejecución; la otra recibe el resultado guardado (200/mismo id) o un 409
    // (p. ej. idempotency_in_progress) — nunca dos incidencias
    ({ statuses, created, ids: got }) => {
      expect(created).toBe(1)
      for (const st of statuses) expect([200, 409]).toContain(st)
      if (statuses.every((st) => st === 200)) expect(got[0]).toBe(got[1])
    }
  )

  it('misma llave en otro endpoint con body distinto: o se rechaza (409) sin crear, o se ejecuta SU acción; nunca el replay del primero', async () => {
    const w = ctx.w
    const key = await w.key({ scopes: ['incidents:write', 'tasks:write'] })
    w.policy(ORG_A, AGENT, { autonomy_level: 2 })
    const first = await call(incidents.POST, { method: 'POST', path: '/incidents', key, body: { title: 'A', priority: 'low' }, idempotencyKey: 'k' })
    const tasksBefore = w.db.count('tasks')
    const r = await call(tasks.POST, { method: 'POST', path: '/tasks', key, body: { title: 'B' }, idempotencyKey: 'k' })
    expect(r.json).not.toEqual(first.json)
    if (r.status === 409) expect(w.db.count('tasks')).toBe(tasksBefore)
    else {
      expect(r.status).toBe(200)
      expect(w.db.rows('tasks', { id: r.json.data.id })[0]).toMatchObject({ title: 'B' })
    }
  })

  it('una llave vencida (>24 h) se reutiliza: ejecuta de nuevo y reemplaza la caché', async () => {
    const w = ctx.w
    const key = await w.key({ scopes: ['incidents:write'] })
    w.policy(ORG_A, AGENT, { autonomy_level: 2 })
    const body = { title: 'Fuga', priority: 'low' }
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
    await call(incidents.POST, { method: 'POST', path: '/incidents', key, body: { title: 'x', priority: 'low' }, idempotencyKey: 'ttl' })
    const ttl = Date.parse(w.db.rows('idempotency_keys')[0].expires_at as string) - t0
    expect(ttl).toBeGreaterThan(24 * 3600_000 - 5000)
    expect(ttl).toBeLessThan(24 * 3600_000 + 5000)
  })

  it('una llave en blanco equivale a no mandar llave (no cachea)', async () => {
    const w = ctx.w
    const key = await w.key({ scopes: ['incidents:write'] })
    w.policy(ORG_A, AGENT, { autonomy_level: 2 })
    const send = () => call(incidents.POST, { method: 'POST', path: '/incidents', key, body: { title: 'x', priority: 'low' }, headers: { 'idempotency-key': '   ' } })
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
  /** Otras columnas por las que también se empata (p. ej. el orden real del endpoint). */
  alsoTie?: string[]
  query?: Record<string, string>
}[] = [
  { name: 'units', route: units.GET, path: '/units', scope: 'units:read', table: 'units', orgCol: 'org_id', keyCol: 'created_at' },
  { name: 'contracts', route: contracts.GET, path: '/contracts', scope: 'contracts:read', table: 'contracts', orgCol: 'org_id', keyCol: 'created_at' },
  { name: 'occupants', route: occupants.GET, path: '/occupants', scope: 'occupants:read', table: 'occupants', orgCol: 'org_id', keyCol: 'created_at' },
  { name: 'payments', route: payments.GET, path: '/payments', scope: 'payments:read', table: 'payments', orgCol: 'org_id', keyCol: 'created_at', alsoTie: ['due_date'] },
  { name: 'incidents', route: incidents.GET, path: '/incidents', scope: 'incidents:read', table: 'incidents', orgCol: 'org_id', keyCol: 'created_at' },
  { name: 'tasks', route: tasks.GET, path: '/tasks', scope: 'tasks:read', table: 'tasks', orgCol: 'org_id', keyCol: 'created_at' },
  { name: 'reservations', route: reservations.GET, path: '/reservations', scope: 'reservations:read', table: 'reservations', orgCol: 'organization_id', keyCol: 'created_at' },
  { name: 'runs', route: runs.GET, path: '/runs', scope: 'runs:read', table: 'agent_runs', orgCol: 'org_id', keyCol: 'started_at' },
  { name: 'approvals', route: approvals.GET, path: '/approvals', scope: 'approvals:read', table: 'agent_approvals', orgCol: 'org_id', keyCol: 'requested_at', query: { status: 'all' } },
  { name: 'interactions', route: interactions.GET, path: '/interactions', scope: 'interactions:read', table: 'agent_interactions', orgCol: 'org_id', keyCol: 'created_at' },
]

describe('paginación con marcas de tiempo repetidas', () => {
  for (const e of LIST_ENDPOINTS) {
    knownBug(
      `${e.name}: con varias filas que comparten ${[e.keyCol, ...(e.alsoTie ?? [])].join('+')} a caballo entre páginas, la 2ª página se pierde filas`,
      async () => {
        const w = ctx.w
        const rows = w.db.rows(e.table, { [e.orgCol]: ORG_A })
        for (const r of rows) {
          r[e.keyCol] = '2026-06-01T00:00:00.000Z'
          for (const c of e.alsoTie ?? []) r[c] = '2026-06-01'
        }
        const key = await w.key({ scopes: [e.scope] })
        const all = await call(e.route, { path: e.path, key, query: { ...e.query, limit: 200 } })
        const expected: string[] = all.json.data.map((x: { id: string }) => x.id).sort()

        const seen: string[] = []
        const statuses: number[] = []
        let cursor: string | null = null
        let pages = 0
        do {
          const r = await call(e.route, { path: e.path, key, query: { ...e.query, limit: 2, ...(cursor ? { cursor } : {}) } })
          statuses.push(r.status)
          seen.push(...r.json.data.map((x: { id: string }) => x.id))
          cursor = r.json.pagination.next_cursor
          pages++
        } while (cursor && pages < 10)
        return { expected, seen: [...seen].sort(), statuses, total: rows.length }
      },
      // síntoma exacto de hoy: 3 filas, página 1 trae 2, la página 2 (cursor) responde 200 pero
      // vacía; la fila hermana se pierde.
      ({ expected, seen, statuses, total }) => {
        expect(total).toBe(3)
        expect(expected).toHaveLength(3)
        expect(statuses).toEqual([200, 200])
        expect(seen).toHaveLength(2)
        for (const id of seen) expect(expected).toContain(id)
      },
      ({ expected, seen }) => expect(seen).toEqual(expected)
    )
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
