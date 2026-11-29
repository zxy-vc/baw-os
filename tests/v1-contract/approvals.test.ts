// Contrato de /api/v1/approvals: GET (lista), GET /:id, POST /:id/grant y POST /:id/deny.
// grant/deny exigen approvals:resolve (scope que NO se emite desde la UI: ISSUABLE_SCOPES)
// y no pasan por el clasificador ni por Idempotency-Key: su "idempotencia" es de estado
// (una aprobación resuelta no se vuelve a resolver → 409).
// El ciclo completo "encolar → conceder → ejecutar" de cada acción está en el archivo
// de cada endpoint (describeWrite); aquí se cubre el contrato propio de approvals.
import { describe, it, expect, vi } from 'vitest'

vi.mock('@/lib/supabase', async () => (await import('./harness')).supabaseMock)

import * as listRoute from '@/app/api/v1/approvals/route'
import * as itemRoute from '@/app/api/v1/approvals/[id]/route'
import * as grantRoute from '@/app/api/v1/approvals/[id]/grant/route'
import * as denyRoute from '@/app/api/v1/approvals/[id]/deny/route'
import * as incidentsRoute from '@/app/api/v1/incidents/route'
import * as messagesRoute from '@/app/api/v1/messages/route'
import { barrier, call, ids, newWorld, resolverKey, type World, ORG_A, ORG_B, AGENT } from './harness'
import { useWorld, describeRead, describeAuth, knownBug } from './contract'

const ctx = useWorld()
const grant = (key: string | undefined, id: string, body?: unknown, extra: Record<string, unknown> = {}) =>
  call(grantRoute.POST, { method: 'POST', path: `/approvals/${id}/grant`, key, body, ...extra })
const deny = (key: string | undefined, id: string, body?: unknown, extra: Record<string, unknown> = {}) =>
  call(denyRoute.POST, { method: 'POST', path: `/approvals/${id}/deny`, key, body, ...extra })
const appr = (id: string) => ctx.w.db.rows('agent_approvals', { id })[0]

describe('GET /v1/approvals', () => {
  describeRead(ctx, {
    route: listRoute.GET,
    path: '/approvals',
    scope: 'approvals:read',
    wrongScope: 'approvals:resolve',
    idsA: [ids.apprA3, ids.apprA1], // por defecto solo pending, requested_at desc
    idsB: [ids.apprB1],
    shape: ['id', 'org_id', 'agent_id', 'action_type', 'resource_type', 'resource_id', 'reason', 'status', 'requested_at', 'expires_at', 'resolved_at', 'resolved_by', 'resolution_note', 'payload', 'created_at'],
    secretB: 'SECRETO-B',
    filters: [
      { name: 'status=all', query: { status: 'all' }, ids: [ids.apprA3, ids.apprA2, ids.apprA1], idsB: [ids.apprB1] },
      { name: 'status=granted', query: { status: 'granted' }, ids: [ids.apprA2], idsB: [] },
      { name: 'agent_id=hugo-cos', query: { agent_id: 'hugo-cos' }, ids: [ids.apprA3], idsB: [] },
    ],
  })

  it('pagina también con status=all (limit 2 → 2 + cursor → 1)', async () => {
    const key = await ctx.w.key({ scopes: ['approvals:read'] })
    const p1 = await call(listRoute.GET, { path: '/approvals', key, query: { status: 'all', limit: 2 } })
    expect(p1.json.data.map((x: { id: string }) => x.id)).toEqual([ids.apprA3, ids.apprA2])
    expect(p1.json.pagination.next_cursor).toBeTruthy()
    const p2 = await call(listRoute.GET, { path: '/approvals', key, query: { status: 'all', limit: 2, cursor: p1.json.pagination.next_cursor } })
    expect(p2.json.data.map((x: { id: string }) => x.id)).toEqual([ids.apprA1])
    expect(p2.json.pagination.next_cursor).toBeNull()
  })

  it('una aprobación encolada por un write aparece en la lista de SU org como pending, y no en la de la otra', async () => {
    const w = ctx.w
    const writer = await w.key({ scopes: ['incidents:write'] })
    const readerA = await w.key({ scopes: ['approvals:read'] })
    const readerB = await w.key({ org: ORG_B, scopes: ['approvals:read'] })
    const r = await call(incidentsRoute.POST, { method: 'POST', path: '/incidents', key: writer, body: { title: 'Nueva' } })
    expect(r.status).toBe(202)
    const a = await call(listRoute.GET, { path: '/approvals', key: readerA })
    const b = await call(listRoute.GET, { path: '/approvals', key: readerB })
    expect(a.json.data.map((x: { id: string }) => x.id)).toContain(r.json.data.approval_id)
    expect(b.json.data.map((x: { id: string }) => x.id)).not.toContain(r.json.data.approval_id)
  })
})

describe('bodies y ids mal formados en grant/deny', () => {
  // BUG: grant/deny aceptan cualquier JSON como "body vacío": un array (o un string) pasa
  // el parse y la aprobación se resuelve/ejecuta igual. El body debe ser un objeto.
  // Fuente: src/app/api/v1/approvals/[id]/grant/route.ts:26-32 y deny/route.ts:19-25.
  knownBug(
    'grant con body array ejecuta la acción como si el body fuera válido',
    async () => {
      const w = ctx.w
      const key = await resolverKey(w)
      const n = w.db.count('incidents')
      const r = await grant(key, ids.apprA1, undefined, { rawBody: '[]' })
      return { status: r.status, executed: w.db.count('incidents') - n, approval: appr(ids.apprA1).status }
    },
    (x) => expect(x).toEqual({ status: 200, executed: 1, approval: 'granted' }),
    // correcto: se rechaza SIN consumir la aprobación (sigue pending y reintentable con un body válido)
    (x) => expect(x).toEqual({ status: 400, executed: 0, approval: 'pending' })
  )

  knownBug(
    'deny con body array resuelve la aprobación como si el body fuera válido',
    async () => {
      const key = await resolverKey(ctx.w)
      const r = await deny(key, ids.apprA1, undefined, { rawBody: '[]' })
      return { status: r.status, approval: appr(ids.apprA1).status }
    },
    (x) => expect(x).toEqual({ status: 200, approval: 'denied' }),
    (x) => expect(x).toEqual({ status: 400, approval: 'pending' })
  )

  // BUG: el id de la ruta se pasa tal cual a `.eq('id', …)` sobre una PK uuid: un id malformado
  // revienta en Postgres (22P02) y la API responde 500 query_error en vez de 404/400.
  // Fuente: approvals/[id]/route.ts:30, grant/route.ts:38, deny/route.ts:35.
  for (const [name, mkKey, call_] of [
    ['GET /v1/approvals/:id', (w: World) => w.key({ scopes: ['approvals:read'] }), (k: string) => call(itemRoute.GET, { path: '/approvals/no-es-uuid', key: k })],
    ['POST /v1/approvals/:id/grant', (w: World) => resolverKey(w), (k: string) => grant(k, 'no-es-uuid')],
    ['POST /v1/approvals/:id/deny', (w: World) => resolverKey(w), (k: string) => deny(k, 'no-es-uuid')],
  ] as [string, (w: World) => Promise<string>, (k: string) => Promise<{ status: number; json: { error?: { code: string } } }>][]) {
    knownBug(
      `${name} con un id que no es uuid responde 500 query_error`,
      async () => call_(await mkKey(ctx.w)),
      (r) => {
        expect(r.status).toBe(500)
        expect(r.json.error?.code).toBe('query_error')
      },
      (r) => expect([400, 404]).toContain(r.status)
    )
  }
})

describe('GET /v1/approvals/:id', () => {
  describeAuth(ctx, {
    route: itemRoute.GET, method: 'GET', path: `/approvals/${ids.apprA1}`, scope: 'approvals:read', wrongScope: 'approvals:resolve',
  })
  const get = (key: string | undefined, id: string) => call(itemRoute.GET, { path: `/approvals/${id}`, key })

  it('200 con el detalle completo, payload incluido', async () => {
    const key = await ctx.w.key({ scopes: ['approvals:read'] })
    const r = await get(key, ids.apprA1)
    expect(r.status).toBe(200)
    expect(r.json.data).toMatchObject({ id: ids.apprA1, org_id: ORG_A, action_type: 'incident.create', status: 'pending', payload: { title: 'Fuga' } })
  })

  it('una aprobación de OTRA org → 404 (sin pistas de su contenido)', async () => {
    const key = await ctx.w.key({ scopes: ['approvals:read'] })
    const r = await get(key, ids.apprB1)
    expect(r.status).toBe(404)
    expect(r.json.error.code).toBe('not_found')
    expect(JSON.stringify(r.json)).not.toContain('SECRETO-B')
  })

  it('id inexistente → 404 y mismo error que uno ajeno', async () => {
    const key = await ctx.w.key({ scopes: ['approvals:read'] })
    const missing = await get(key, '99999999-9999-4999-8999-999999999999')
    const foreign = await get(key, ids.apprB1)
    expect(missing.status).toBe(foreign.status)
    expect(missing.json.error.code).toBe(foreign.json.error.code)
  })

  it('la org B ve la suya', async () => {
    const key = await ctx.w.key({ org: ORG_B, scopes: ['approvals:read'] })
    expect((await get(key, ids.apprB1)).json.data.org_id).toBe(ORG_B)
    expect((await get(key, ids.apprA1)).status).toBe(404)
  })
})

describe('POST /v1/approvals/:id/grant', () => {
  describeAuth(ctx, {
    route: grantRoute.POST, method: 'POST', path: `/approvals/${ids.apprA1}/grant`, scope: 'approvals:resolve', wrongScope: 'approvals:read', mkKey: (w) => resolverKey(w),
  })

  it('un agente con solo approvals:read o writes NO puede auto-aprobarse (403) y no se ejecuta nada', async () => {
    const w = ctx.w
    const key = await w.key({ scopes: ['approvals:read', 'incidents:write', 'incidents:read'] })
    const n = w.db.count('incidents')
    const r = await grant(key, ids.apprA1)
    expect(r.status).toBe(403)
    expect(appr(ids.apprA1).status).toBe('pending')
    expect(w.db.count('incidents')).toBe(n)
  })

  it('conceder una aprobación sembrada ejecuta incident.create en la org A, guarda resultado y nota', async () => {
    const w = ctx.w
    const key = await resolverKey(w)
    const n = w.db.count('incidents')
    const r = await grant(key, ids.apprA1, { resolution_note: 'sí, adelante' })
    expect(r.status).toBe(200)
    expect(w.db.count('incidents')).toBe(n + 1)
    expect(appr(ids.apprA1)).toMatchObject({ status: 'granted', resolution_note: 'sí, adelante', result: r.json.data.result })
    expect(w.db.rows('incidents', { id: r.json.data.result.id })[0]).toMatchObject({ org_id: ORG_A, title: 'Fuga', status: 'open' })
  })

  it('nota de resolución ausente se guarda como null', async () => {
    const key = await resolverKey(ctx.w)
    await grant(key, ids.apprA1)
    expect(appr(ids.apprA1).resolution_note).toBeNull()
  })

  it('JSON inválido → 400 y no ejecuta', async () => {
    const w = ctx.w
    const key = await resolverKey(w)
    const r = await grant(key, ids.apprA1, undefined, { rawBody: '{' })
    expect(r.status).toBe(400)
    expect(r.json.error.code).toBe('invalid_json')
    expect(appr(ids.apprA1).status).toBe('pending')
    expect(w.db.writesTo()).toEqual([])
  })

  it('aprobación inexistente → 404', async () => {
    const key = await resolverKey(ctx.w)
    expect((await grant(key, '99999999-9999-4999-8999-999999999999')).status).toBe(404)
  })

  it('una aprobación de OTRA org → 404, sin ejecutar y sin cambiar su estado', async () => {
    const w = ctx.w
    const key = await resolverKey(w)
    const before = JSON.stringify(appr(ids.apprB1))
    const n = w.db.count('incidents')
    const r = await grant(key, ids.apprB1)
    expect(r.status).toBe(404)
    expect(JSON.stringify(appr(ids.apprB1))).toBe(before)
    expect(w.db.count('incidents')).toBe(n)
    expect(w.db.writesTo()).toEqual([])
  })

  it.each(['granted', 'denied', 'expired', 'canceled'])('una aprobación en estado %s → 409 invalid_state, sin ejecutar', async (status) => {
    const w = ctx.w
    appr(ids.apprA1).status = status
    const key = await resolverKey(w)
    const n = w.db.count('incidents')
    const r = await grant(key, ids.apprA1)
    expect(r.status).toBe(409)
    expect(r.json.error.code).toBe('invalid_state')
    expect(w.db.count('incidents')).toBe(n)
    expect(w.db.writesTo()).toEqual([])
  })

  it('una aprobación vencida → 410, se marca expired y NO se ejecuta', async () => {
    const w = ctx.w
    appr(ids.apprA1).expires_at = '2020-01-01T00:00:00.000Z'
    const key = await resolverKey(w)
    const n = w.db.count('incidents')
    const r = await grant(key, ids.apprA1)
    expect(r.status).toBe(410)
    expect(r.json.error.code).toBe('expired')
    expect(appr(ids.apprA1).status).toBe('expired')
    expect(w.db.count('incidents')).toBe(n)
    expect(w.db.count('agent_actions')).toBe(0)
  })

  it('un action_type sin dispatcher → 500 dispatch_failed; la aprobación sigue pending con el error guardado', async () => {
    const w = ctx.w
    appr(ids.apprA1).action_type = 'cfdi.emit' // ejecutor aún no implementado (Fase 5)
    const key = await resolverKey(w)
    const r = await grant(key, ids.apprA1)
    expect(r.status).toBe(500)
    expect(r.json.error.code).toBe('dispatch_failed')
    expect(appr(ids.apprA1)).toMatchObject({ status: 'pending', resolved_at: null })
    expect((appr(ids.apprA1).result as { error: string }).error).toContain('cfdi.emit')
    // el intento fallido también queda auditado
    expect(w.db.rows('agent_runs').at(-1)).toMatchObject({ status: 'failed', org_id: ORG_A })
    expect(w.db.rows('agent_actions').at(-1)).toMatchObject({ action_type: 'cfdi.emit', status: 'failed' })
  })

  it('los irreversibles (payment.charge, cfdi.emit, contract.sign…) no ejecutan nada externo al conceder', async () => {
    const w = ctx.w
    const key = await resolverKey(w)
    for (const [i, action] of Array.from(['payment.charge', 'payment.refund', 'cfdi.emit', 'contract.sign', 'contract.terminate'].entries())) {
      w.db.tables.agent_approvals.push({
        id: `00000000-0000-4000-8000-00000000031${i}`, org_id: ORG_A, agent_id: AGENT, action_type: action, payload: {}, status: 'pending',
        requested_at: '2026-05-02T00:00:00.000Z', expires_at: '2099-01-01T00:00:00.000Z',
      })
      const r = await grant(key, `00000000-0000-4000-8000-00000000031${i}`)
      expect(r.status, action).toBe(500)
      expect(appr(`00000000-0000-4000-8000-00000000031${i}`).status).toBe('pending')
    }
    expect(w.db.writesTo().map((x) => x.table)).not.toContain('payments')
  })

  it('aprobar un message.send_to_tenant encolado por /v1/messages devuelve el mensaje en cola, sin entregarlo', async () => {
    const w = ctx.w
    const writer = await w.key({ scopes: ['messages:send'] })
    const resolver = await resolverKey(w)
    const p = await call(messagesRoute.POST, {
      method: 'POST', path: '/messages', key: writer,
      body: { channel: 'whatsapp', to: '+52555', body: 'hola', audience: 'tenant' },
    })
    const r = await grant(resolver, p.json.data.approval_id)
    expect(r.status).toBe(200)
    expect(r.json.data.result).toMatchObject({ channel: 'whatsapp', to: '+52555', delivery_status: 'queued' })
  })

  // BUG: un body JSON `null` pasa el JSON.parse y luego `bodyJson.resolution_note` lanza
  // TypeError — DESPUÉS de ejecutar el dispatcher y ANTES de marcar la aprobación: la acción
  // se ejecutó, la respuesta es 500 y la aprobación sigue pending (el reintento ejecuta otra vez).
  // Fuente: src/app/api/v1/approvals/[id]/grant/route.ts:61 (dispatch) y :76 (bodyJson.resolution_note).
  knownBug(
    'grant con body JSON null ejecuta la acción, lanza TypeError y deja la aprobación pending',
    async () => {
      const w = ctx.w
      const key = await resolverKey(w)
      const n = w.db.count('incidents')
      const r = await grant(key, ids.apprA1, undefined, { rawBody: 'null' }).catch(() => ({ status: 0 }))
      return { status: r.status, executed: w.db.count('incidents') - n, approval: w.db.rows('agent_approvals', { id: ids.apprA1 })[0].status }
    },
    (x) => expect(x).toEqual({ status: 0, executed: 1, approval: 'pending' }), // status 0 = la ruta lanzó
    (x) => expect(x).toEqual({ status: 400, executed: 0, approval: 'pending' })
  )

  // BUG: si el update que persiste la resolución falla, el error se ignora: responde 200
  // "granted" con la acción ya ejecutada y la aprobación sigue pending → re-concedible → doble
  // ejecución. Fuente: src/app/api/v1/approvals/[id]/grant/route.ts:72-82 (update sin revisar error).
  knownBug(
    'grant: si falla la persistencia de la resolución, responde 200 con la acción ejecutada y la aprobación pending',
    async () => {
      const w = await newWorld({}, { failWrites: new Set(['agent_approvals']) })
      const key = await resolverKey(w)
      const n = w.db.count('incidents')
      const r = await grant(key, ids.apprA1)
      return { status: r.status, executed: w.db.count('incidents') - n, approval: w.db.rows('agent_approvals', { id: ids.apprA1 })[0].status }
    },
    (x) => expect(x).toEqual({ status: 200, executed: 1, approval: 'pending' }),
    // correcto: jamás "ejecutada y aún concedible"
    (x) => expect(x.executed > 0 && x.approval === 'pending').toBe(false)
  )

  // docs/AGENT_INTEGRATION.md:294 pide Idempotency-Key en TODOS los POST con replay de la
  // respuesta; grant/deny no usan v1Write: el reintento recibe 409 invalid_state, no el 200.
  it.todo('grant/deny con la misma Idempotency-Key devuelven el 200 original (hoy el reintento recibe 409)')

  // BUG: grant lee la aprobación (status=pending), ejecuta el dispatcher y SOLO DESPUÉS marca
  // granted, con un update sin `.eq('status','pending')`. Dos grants concurrentes (doble clic,
  // Discord + UI, reintento del skill) pasan los dos la validación y ejecutan la acción dos
  // veces (dos incidencias). La barrera hace la carrera determinista (sin temporizadores).
  // Fuente: src/app/api/v1/approvals/[id]/grant/route.ts:45 (check) → :61 (dispatch) → :72 (update).
  knownBug(
    'dos grants concurrentes de la misma aprobación ejecutan la acción DOS veces',
    async () => {
      const gate = barrier(2) // ambos grants leen la aprobación (aún pending) antes de que alguno la actualice
      const w = await newWorld({}, { beforeExec: (t, op) => (t === 'agent_approvals' && op === 'select' ? gate() : undefined) })
      const key = await resolverKey(w)
      const before = new Set(w.db.rows('incidents').map((r) => r.id))
      const res = await Promise.all([grant(key, ids.apprA1), grant(key, ids.apprA1)])
      const created = w.db.rows('incidents').filter((r) => !before.has(r.id)).map((r) => r.id)
      const approval = w.db.rows('agent_approvals', { id: ids.apprA1 })[0]
      return {
        statuses: res.map((r) => r.status),
        resultIds: res.map((r) => (r.status === 200 ? r.json.data.result.id : null)),
        created,
        approvalStatus: approval.status,
        approvalResult: approval.result as { id?: string } | null,
      }
    },
    (x) => {
      expect(x.statuses).toEqual([200, 200])
      expect(x.created).toHaveLength(2)
      expect(x.approvalStatus).toBe('granted')
      expect([...x.resultIds].sort()).toEqual([...x.created].sort()) // cada 200 ejecutó la suya
    },
    // correcto: exactamente un 200, que corresponde a la ÚNICA incidencia creada y al resultado
    // persistido; el otro es un 409 y no ejecuta
    (x) => {
      const winners = x.statuses.map((st, i) => (st === 200 ? i : -1)).filter((i) => i >= 0)
      expect(winners).toHaveLength(1)
      expect(x.created).toHaveLength(1)
      expect(x.resultIds[winners[0]]).toBe(x.created[0])
      expect(x.approvalStatus).toBe('granted')
      expect(x.approvalResult?.id).toBe(x.created[0])
      expect(x.statuses.filter((st) => st !== 200)).toEqual([409])
    }
  )

  // BUG: mismo check-then-act entre grant y deny: ambos leen pending; la acción se ejecuta y
  // las dos peticiones confirman 200 con resoluciones incompatibles (granted y denied).
  knownBug(
    'grant y deny concurrentes de la misma aprobación confirman ambos 200',
    async () => {
      const gate = barrier(2)
      const w = await newWorld({}, { beforeExec: (t, op) => (t === 'agent_approvals' && op === 'select' ? gate() : undefined) })
      const key = await resolverKey(w)
      const n = w.db.count('incidents')
      const [g, d] = await Promise.all([grant(key, ids.apprA1), deny(key, ids.apprA1)])
      return { grant: g.status, deny: d.status, executed: w.db.count('incidents') - n, approval: w.db.rows('agent_approvals', { id: ids.apprA1 })[0].status }
    },
    (x) => expect(x).toEqual({ grant: 200, deny: 200, executed: 1, approval: 'granted' }),
    // correcto: gana exactamente una resolución y el estado persistido + la ejecución son coherentes
    (x) => {
      const grantWon = x.grant === 200
      const denyWon = x.deny === 200
      expect(grantWon !== denyWon).toBe(true)
      if (grantWon) expect({ executed: x.executed, approval: x.approval, deny: x.deny }).toEqual({ executed: 1, approval: 'granted', deny: 409 })
      else expect({ executed: x.executed, approval: x.approval, grant: x.grant }).toEqual({ executed: 0, approval: 'denied', grant: 409 })
    }
  )
})

describe('POST /v1/approvals/:id/deny', () => {
  describeAuth(ctx, {
    route: denyRoute.POST, method: 'POST', path: `/approvals/${ids.apprA1}/deny`, scope: 'approvals:resolve', wrongScope: 'approvals:read', mkKey: (w) => resolverKey(w),
  })

  it('deniega: status denied, resolved_at y nota; NO ejecuta ni audita acciones', async () => {
    const w = ctx.w
    const key = await resolverKey(w)
    const n = w.db.count('incidents')
    const r = await deny(key, ids.apprA1, { resolution_note: 'no procede' })
    expect(r.status).toBe(200)
    expect(r.json.data).toEqual({ approval_id: ids.apprA1, status: 'denied', action_type: 'incident.create' })
    expect(appr(ids.apprA1)).toMatchObject({ status: 'denied', resolution_note: 'no procede' })
    expect(appr(ids.apprA1).resolved_at).toBeTruthy()
    expect(w.db.count('incidents')).toBe(n)
    expect(w.db.count('agent_runs')).toBe(4)
    expect(w.db.count('agent_actions')).toBe(0)
  })

  // BUG: igual que grant: `bodyJson.resolution_note` con body JSON null lanza TypeError → 500
  // sin mensaje. Fuente: src/app/api/v1/approvals/[id]/deny/route.ts:46.
  knownBug(
    'deny con body JSON null lanza TypeError',
    async () => {
      const key = await resolverKey(ctx.w)
      return (await deny(key, ids.apprA1, undefined, { rawBody: 'null' }).catch(() => ({ status: 0 }))).status // 0 = la ruta lanzó
    },
    (status) => expect(status).toBe(0),
    (status) => expect(status).toBe(400)
  )

  // BUG: deny descarta el error del UPDATE: si no persiste, responde 200 "denied" y la aprobación
  // sigue pending (y concedible). Fuente: src/app/api/v1/approvals/[id]/deny/route.ts:41-48.
  knownBug(
    'deny: si falla la persistencia, responde 200 "denied" con la aprobación aún pending',
    async () => {
      const w = await newWorld({}, { failWrites: new Set(['agent_approvals']) })
      const key = await resolverKey(w)
      const r = await deny(key, ids.apprA1)
      return { status: r.status, approval: w.db.rows('agent_approvals', { id: ids.apprA1 })[0].status }
    },
    (x) => expect(x).toEqual({ status: 200, approval: 'pending' }),
    (x) => expect(x.status === 200 && x.approval === 'pending').toBe(false)
  )

  it('JSON inválido → 400, aprobación inexistente → 404, sin cambios', async () => {
    const w = ctx.w
    const key = await resolverKey(w)
    expect((await deny(key, ids.apprA1, undefined, { rawBody: '{' })).status).toBe(400)
    expect((await deny(key, '99999999-9999-4999-8999-999999999999')).status).toBe(404)
    expect(appr(ids.apprA1).status).toBe('pending')
    expect(w.db.writesTo()).toEqual([])
  })

  it('una aprobación de OTRA org → 404 y sigue pendiente', async () => {
    const w = ctx.w
    const key = await resolverKey(w)
    const r = await deny(key, ids.apprB1)
    expect(r.status).toBe(404)
    expect(appr(ids.apprB1).status).toBe('pending')
    expect(w.db.writesTo()).toEqual([])
  })

  it.each(['granted', 'denied', 'expired', 'canceled'])('una aprobación en estado %s → 409 y no cambia', async (status) => {
    const w = ctx.w
    appr(ids.apprA1).status = status
    const key = await resolverKey(w)
    const r = await deny(key, ids.apprA1)
    expect(r.status).toBe(409)
    expect(r.json.error.code).toBe('invalid_state')
    expect(appr(ids.apprA1).status).toBe(status)
    expect(w.db.writesTo()).toEqual([])
  })

  it('denegar dos veces: la segunda llamada → 409', async () => {
    const key = await resolverKey(ctx.w)
    expect((await deny(key, ids.apprA1)).status).toBe(200)
    expect((await deny(key, ids.apprA1)).status).toBe(409)
  })
})
