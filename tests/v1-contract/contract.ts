// Generadores de los casos de contrato que comparten TODOS los endpoints v1.
// Cada archivo *.test.ts los invoca con la config del endpoint y agrega sus
// casos específicos (filtros, validaciones, referencias ajenas…).
//
// Cada caso afirma efectos en la base (filas creadas / NO creadas), no solo el
// status HTTP: un 202 sin fila en agent_approvals, o un 200 sin filas en
// agent_runs/agent_actions, debe fallar.
import { describe, it, expect, beforeEach } from 'vitest'
import * as grantRoute from '@/app/api/v1/approvals/[id]/grant/route'
import * as denyRoute from '@/app/api/v1/approvals/[id]/deny/route'
import {
  newWorld, call, resolverKey, ORG_A, ORG_B, AGENT, OTHER_AGENT,
  type World, type RouteFn, type Policy, type Row,
} from './harness'

export interface Ctx {
  w: World
}

/** Crea el contexto y reconstruye el mundo sembrado antes de cada test. */
export function useWorld(): Ctx {
  const ctx = {} as Ctx
  beforeEach(async () => {
    ctx.w = await newWorld()
  })
  return ctx
}

/**
 * Bug conocido, en DOS tests para que un `it.fails` no pueda quedar verde por un error del arnés:
 *  1. «BUG CONOCIDO (hoy)»: fija el SÍNTOMA exacto actual (passing). Si el bug se arregla, o si
 *     el arnés/la API cambia de forma, este test se pone rojo.
 *  2. «BUG … (correcto)»: afirma el comportamiento correcto con `it.fails`. Al corregir el bug,
 *     vitest avisa «Expect test to fail»: borrar el test 1 y quitar `.fails` del 2.
 * `run` se ejecuta en un mundo nuevo en cada test; no hace aserciones.
 */
export function knownBug<T>(
  name: string,
  run: () => Promise<T>,
  symptom: (r: T) => void,
  correct: (r: T) => void
) {
  it(`BUG CONOCIDO (hoy): ${name}`, async () => symptom(await run()))
  it.fails(`BUG: ${name} (comportamiento correcto)`, async () => correct(await run()))
}

const WRITE_TABLES_NOTHING = (w: World) => expect(w.db.writesTo()).toEqual([])

function credOf(w: World, key: string): Row {
  const c = w.db.rows('agent_credentials').find((r) => r.api_key_prefix === key.slice(0, 12))
  if (!c) throw new Error('credencial no encontrada')
  return c
}

// ── autenticación y scopes (todo endpoint) ──────────────────────────────────

export interface AuthCfg {
  route: RouteFn
  method: 'GET' | 'POST' | 'PATCH'
  path: string
  scope: string
  /** Body válido (writes) para que, si la auth fallara, la acción SÍ se ejecutaría. */
  body?: unknown
  query?: Record<string, string>
  /** Scope de otro recurso/otra operación que NO debe servir. */
  wrongScope: string
  /** Cómo emitir la credencial del caso positivo (default: solo `scope`). Grant/deny usan resolverKey(). */
  mkKey?: (w: World) => Promise<string>
  /** Status HTTP que significan "pasó la autenticación" con una credencial válida (default 200/202). */
  okStatus?: number[]
}

export function describeAuth(ctx: Ctx, cfg: AuthCfg) {
  const req = (key?: string, extra: Record<string, unknown> = {}) =>
    call(cfg.route, { method: cfg.method, path: cfg.path, query: cfg.query, body: cfg.body, key, ...extra })

  describe('autenticación y scopes', () => {
    it('sin credencial → 401 missing_credentials y no escribe nada', async () => {
      const r = await req()
      expect(r.status).toBe(401)
      expect(r.json).toMatchObject({ success: false, error: { code: 'missing_credentials' } })
      WRITE_TABLES_NOTHING(ctx.w)
    })

    it('credencial con formato inválido → 401 invalid_credential_format', async () => {
      const r = await req('not-a-key')
      expect(r.status).toBe(401)
      expect(r.json.error.code).toBe('invalid_credential_format')
      WRITE_TABLES_NOTHING(ctx.w)
    })

    it('credencial desconocida → 401 invalid_credential', async () => {
      const r = await req('sk_live_zzzz' + 'e'.repeat(40))
      expect(r.status).toBe(401)
      expect(r.json.error.code).toBe('invalid_credential')
      WRITE_TABLES_NOTHING(ctx.w)
    })

    it('misma credencial pero hash distinto (prefijo igual) → 401', async () => {
      const key = await ctx.w.key({ scopes: [cfg.scope] })
      const forged = key.slice(0, 12) + 'x'.repeat(key.length - 12)
      const r = await req(forged)
      expect(r.status).toBe(401)
      expect(r.json.error.code).toBe('invalid_credential')
      WRITE_TABLES_NOTHING(ctx.w)
    })

    it('credencial revocada → 401', async () => {
      const key = await ctx.w.key({ scopes: [cfg.scope], status: 'revoked' })
      const r = await req(key)
      expect(r.status).toBe(401)
      WRITE_TABLES_NOTHING(ctx.w)
    })

    it('credencial expirada → 401 credential_expired', async () => {
      const key = await ctx.w.key({ scopes: [cfg.scope], expires_at: '2020-01-01T00:00:00.000Z' })
      const r = await req(key)
      expect(r.status).toBe(401)
      expect(r.json.error.code).toBe('credential_expired')
      WRITE_TABLES_NOTHING(ctx.w) // (el soft-mark a agent_credentials no cuenta)
    })

    it(`credencial sin el scope ${cfg.scope} → 403 forbidden_scope y no escribe nada`, async () => {
      const key = await ctx.w.key({ scopes: [] })
      const r = await req(key)
      expect(r.status).toBe(403)
      expect(r.json).toMatchObject({ success: false, error: { code: 'forbidden_scope' } })
      expect(r.json.error.message).toContain(cfg.scope)
      WRITE_TABLES_NOTHING(ctx.w)
    })

    it(`un scope de otro recurso (${cfg.wrongScope}) no sirve → 403`, async () => {
      const key = await ctx.w.key({ scopes: [cfg.wrongScope] })
      const r = await req(key)
      expect(r.status).toBe(403)
      expect(r.json.error.code).toBe('forbidden_scope')
      WRITE_TABLES_NOTHING(ctx.w)
    })

    it('x-api-key también autentica (resultado exitoso, no 401/403/500)', async () => {
      const key = await (cfg.mkKey ? cfg.mkKey(ctx.w) : ctx.w.key({ scopes: [cfg.scope] }))
      const r = await req(key, { keyHeader: 'x-api-key' })
      expect(cfg.okStatus ?? [200, 202]).toContain(r.status)
    })

    // (Sin caso para el scope comodín '*': PR #187 (#175) lo prohíbe en credenciales de agente.)
  })
}

// ── endpoints de lectura ────────────────────────────────────────────────────

export interface ReadCfg {
  route: RouteFn
  path: string
  scope: string
  wrongScope: string
  /** Ids de la org A en el orden documentado (más reciente primero salvo que se indique). */
  idsA: string[]
  idsB: string[]
  /** Claves exactas de cada fila (contrato de forma). */
  shape: string[]
  /** Texto que solo aparece en datos de la org B (no debe filtrarse jamás). */
  secretB: string
  /** Filtros por query string → ids esperados (de la org A). */
  /** `idsB`: lo que debe devolver el MISMO filtro con la credencial de la org B (exacto, puede ser []). */
  filters?: { name: string; query: Record<string, string>; ids: string[]; idsB: string[] }[]
}

export function describeRead(ctx: Ctx, cfg: ReadCfg) {
  const get = (key?: string, query?: Record<string, string | number>) =>
    call(cfg.route, { path: cfg.path, key, query })

  describeAuth(ctx, { route: cfg.route, method: 'GET', path: cfg.path, scope: cfg.scope, wrongScope: cfg.wrongScope })

  describe('lectura', () => {
    it('200 con SOLO las filas de la org de la credencial, en el orden documentado', async () => {
      const key = await ctx.w.key({ scopes: [cfg.scope] })
      const r = await get(key)
      expect(r.status).toBe(200)
      expect(r.json.success).toBe(true)
      expect(r.json.data.map((x: Row) => x.id)).toEqual(cfg.idsA)
      expect(r.json.pagination).toEqual({ next_cursor: null, limit: 50 })
    })

    it('cada fila trae exactamente las columnas del contrato', async () => {
      const key = await ctx.w.key({ scopes: [cfg.scope] })
      const r = await get(key)
      expect(r.status).toBe(200)
      for (const row of r.json.data) expect(Object.keys(row).sort()).toEqual([...cfg.shape].sort())
    })

    it('org A no ve ni un rastro de la org B', async () => {
      const key = await ctx.w.key({ scopes: [cfg.scope] })
      const r = await get(key)
      const text = JSON.stringify(r.json)
      expect(text).not.toContain(cfg.secretB)
      expect(text).not.toContain(ORG_B)
      for (const id of cfg.idsB) expect(text).not.toContain(id)
    })

    it('org B ve solo lo suyo (simetría)', async () => {
      const key = await ctx.w.key({ org: ORG_B, scopes: [cfg.scope] })
      const r = await get(key)
      expect(r.status).toBe(200)
      expect(r.json.data.map((x: Row) => x.id).sort()).toEqual([...cfg.idsB].sort())
      const text = JSON.stringify(r.json)
      for (const id of cfg.idsA) expect(text).not.toContain(id)
    })

    it('leer no escribe nada (ni runs, ni approvals, ni idempotencia)', async () => {
      const key = await ctx.w.key({ scopes: [cfg.scope] })
      await get(key)
      WRITE_TABLES_NOTHING(ctx.w)
    })

    it('pagina con cursor: sin repetir ni omitir filas y cerrando con next_cursor null', async () => {
      const key = await ctx.w.key({ scopes: [cfg.scope] })
      const seen: string[] = []
      let cursor: string | null = null
      let pages = 0
      do {
        const r = await get(key, { limit: 2, ...(cursor ? { cursor } : {}) })
        expect(r.status).toBe(200)
        expect(r.json.pagination.limit).toBe(2)
        expect(r.json.data.length).toBeLessThanOrEqual(2)
        seen.push(...r.json.data.map((x: Row) => x.id as string))
        cursor = r.json.pagination.next_cursor
        pages++
      } while (cursor && pages < 10)
      expect(seen).toEqual(cfg.idsA)
      expect(pages).toBe(Math.ceil(cfg.idsA.length / 2))
    })

    for (const f of cfg.filters ?? []) {
      it(`filtro ${f.name}`, async () => {
        const key = await ctx.w.key({ scopes: [cfg.scope] })
        const r = await get(key, f.query)
        expect(r.status).toBe(200)
        expect(r.json.data.map((x: Row) => x.id)).toEqual(f.ids)
      })
    }

    // Filtros de la org A usados con la credencial de B: solo puede devolver filas de B.
    for (const f of cfg.filters ?? []) {
      it(`filtro ${f.name} con la credencial de la org B nunca devuelve filas de A`, async () => {
        const key = await ctx.w.key({ org: ORG_B, scopes: [cfg.scope] })
        const r = await get(key, { ...f.query, limit: 200 })
        expect(r.status).toBe(200)
        expect(r.json.data.map((x: Row) => x.id)).toEqual(f.idsB)
      })
    }
  })
}

// ── endpoints de escritura (v1Write) ────────────────────────────────────────

export interface WriteCfg {
  route: RouteFn
  path: string
  method?: 'POST' | 'PATCH'
  scope: string
  wrongScope: string
  actionType: string
  endpoint: string
  /** Tabla de la entidad creada. Omitir si la acción no crea filas (messages). */
  entityTable?: string
  entityType: string
  /** Columna de org en entityTable (default org_id). */
  orgCol?: string
  /** Body válido y fresco (cada llamada devuelve uno nuevo). */
  body: () => Record<string, unknown>
  /** Otro body válido, distinto de body() (para Idempotency-Key reutilizada). */
  altBody: () => Record<string, unknown>
  /** Equivalentes para la credencial de la org B (si el body referencia ids de org). */
  bodyB?: () => Record<string, unknown>
  altBodyB?: () => Record<string, unknown>
  invalidBodies: { name: string; body: unknown }[]
  /** Qué clasifica el default de la acción a autonomía L2 sin overrides. */
  defaultAtL2: 'AUTO' | 'REQUIRE_APPROVAL'
  /** Policy que hace AUTO a esta acción. */
  autoPolicy: Policy
  /** Verificación extra de la fila creada y de la respuesta. */
  checkCreated?: (row: Row | undefined, body: Record<string, unknown>, data: Row) => void
  /** Se llama tras una ejecución AUTO exitosa (p. ej. efectos secundarios simulados). */
  afterExecute?: (data: Row) => void
  /** Se llama tras una ejecución diferida o rechazada: nada debió dispararse. */
  afterNotExecuted?: () => void
}

export function describeWrite(ctx: Ctx, cfg: WriteCfg) {
  const method = cfg.method ?? 'POST'
  const orgCol = cfg.orgCol ?? 'org_id'
  const post = (key: string | undefined, body: unknown, extra: Record<string, unknown> = {}) =>
    call(cfg.route, { method, path: cfg.path, key, body, ...extra })
  const n = (table: string) => ctx.w.db.count(table)
  const hasEntity = cfg.entityTable !== undefined
  const et = cfg.entityTable ?? '__sin_entidad__' // tabla inexistente: sus conteos siempre son 0

  describeAuth(ctx, {
    route: cfg.route, method, path: cfg.path, scope: cfg.scope, wrongScope: cfg.wrongScope, body: cfg.body(),
  })

  describe('REQUIRE_APPROVAL → 202 + fila en agent_approvals, sin ejecutar', () => {
    it('sin policy (autonomía L1 por defecto) encola la aprobación y NO ejecuta', async () => {
      const w = ctx.w
      const key = await w.key({ scopes: [cfg.scope] })
      const body = cfg.body()
      const before = { entity: n(et), runs: n('agent_runs'), actions: n('agent_actions'), appr: n('agent_approvals') }

      const r = await post(key, body, { headers: { 'x-baw-reason': 'lo pidió Fran por Discord' } })

      expect(r.status).toBe(202)
      expect(r.json.success).toBe(true)
      expect(r.json.data).toMatchObject({ status: 'pending_approval' })
      expect(typeof r.json.data.approval_id).toBe('string')
      expect(typeof r.json.data.expires_at).toBe('string')

      // fila en agent_approvals, ligada a la org/agente/credencial correctos
      expect(n('agent_approvals')).toBe(before.appr + 1)
      const approval = w.db.rows('agent_approvals', { id: r.json.data.approval_id })[0]
      expect(approval).toMatchObject({
        org_id: ORG_A,
        agent_id: AGENT,
        credential_id: credOf(w, key).id,
        action_type: cfg.actionType,
        resource_type: cfg.actionType.split('.')[0],
        status: 'pending',
        reason: 'lo pidió Fran por Discord',
      })
      expect(approval.payload).toMatchObject(body)

      // NO se ejecutó: ni entidad, ni run, ni acción de auditoría
      expect(n(et)).toBe(before.entity)
      expect(n('agent_runs')).toBe(before.runs)
      expect(n('agent_actions')).toBe(before.actions)
      expect(w.db.writesTo(et)).toEqual([])
      cfg.afterNotExecuted?.()
    })

    it('la razón (x-baw-reason) se trunca a 500 caracteres', async () => {
      const key = await ctx.w.key({ scopes: [cfg.scope] })
      const r = await post(key, cfg.body(), { headers: { 'x-baw-reason': 'x'.repeat(900) } })
      expect(r.status).toBe(202)
      const approval = ctx.w.db.rows('agent_approvals', { id: r.json.data.approval_id })[0]
      expect((approval.reason as string).length).toBe(500)
    })

    it('policy inactiva fuerza aprobación aunque per_action diga AUTO', async () => {
      const w = ctx.w
      const key = await w.key({ scopes: [cfg.scope] })
      w.policy(ORG_A, AGENT, { ...cfg.autoPolicy, autonomy_level: 4, active: false })
      const entity = n(et)
      const appr = n('agent_approvals')
      const r = await post(key, cfg.body())
      expect(r.status).toBe(202)
      expect(n(et)).toBe(entity)
      expect(n('agent_approvals')).toBe(appr + 1)
    })

    it('autonomía L0 → 403 agent_disabled, sin approval ni ejecución', async () => {
      const w = ctx.w
      const key = await w.key({ scopes: [cfg.scope] })
      w.policy(ORG_A, AGENT, { autonomy_level: 0 })
      const r = await post(key, cfg.body())
      expect(r.status).toBe(403)
      expect(r.json.error.code).toBe('agent_disabled')
      WRITE_TABLES_NOTHING(w)
    })
  })

  describe('AUTO → 200 + filas en agent_runs y agent_actions', () => {
    it(`ejecuta ${cfg.actionType}, crea la entidad en la org A y audita run + action`, async () => {
      const w = ctx.w
      const key = await w.key({ scopes: [cfg.scope] })
      w.policy(ORG_A, AGENT, cfg.autoPolicy)
      const body = cfg.body()
      const before = { entity: n(et), runs: n('agent_runs'), actions: n('agent_actions'), appr: n('agent_approvals') }

      const r = await post(key, body)

      expect(r.status).toBe(200)
      expect(r.json.success).toBe(true)
      const created = hasEntity ? w.db.rows(et, { id: r.json.data.id })[0] : undefined
      if (hasEntity) {
        expect(created).toBeDefined()
        expect(created![orgCol]).toBe(ORG_A)
        expect(n(et)).toBe(before.entity + 1)
      }
      cfg.checkCreated?.(created, body, r.json.data)

      // agent_runs: exactamente un run sintético, cerrado como succeeded
      expect(n('agent_runs')).toBe(before.runs + 1)
      const run = w.db.rows('agent_runs').at(-1)!
      expect(run).toMatchObject({
        org_id: ORG_A,
        agent_id: AGENT,
        triggered_by: 'agent',
        status: 'succeeded',
        input: { endpoint: cfg.endpoint, action_type: cfg.actionType },
      })
      expect(run.finished_at).toBeTruthy()

      // agent_actions: una acción ligada a ese run y a la entidad creada
      expect(n('agent_actions')).toBe(before.actions + 1)
      expect(w.db.rows('agent_actions').at(-1)).toMatchObject({
        run_id: run.id,
        org_id: ORG_A,
        agent_id: AGENT,
        action_type: cfg.actionType,
        entity_type: cfg.entityType,
        entity_id: r.json.data.id,
        status: 'ok',
      })

      // y no pasó por la cola de aprobaciones
      expect(n('agent_approvals')).toBe(before.appr)
      cfg.afterExecute?.(r.json.data)
    })

    it(`a autonomía L2 sin overrides ${cfg.actionType} es ${cfg.defaultAtL2}`, async () => {
      const w = ctx.w
      const key = await w.key({ scopes: [cfg.scope] })
      w.policy(ORG_A, AGENT, { autonomy_level: 2 })
      const entity = n(et)
      const r = await post(key, cfg.body())
      if (cfg.defaultAtL2 === 'AUTO') {
        expect(r.status).toBe(200)
        expect(n(et)).toBe(entity + 1)
      } else {
        expect(r.status).toBe(202)
        expect(n(et)).toBe(entity)
      }
    })

    it('un body con org_id ajeno no cambia la org de la fila creada', async () => {
      const w = ctx.w
      const key = await w.key({ scopes: [cfg.scope] })
      w.policy(ORG_A, AGENT, cfg.autoPolicy)
      const r = await post(key, { ...cfg.body(), org_id: ORG_B, organization_id: ORG_B })
      expect(r.status).toBe(200)
      if (!hasEntity) {
        // sin entidad: el audit debe quedar en la org de la credencial, no en la del body
        expect(w.db.rows('agent_runs').at(-1)).toMatchObject({ org_id: ORG_A })
        expect(w.db.rows('agent_actions').at(-1)).toMatchObject({ org_id: ORG_A })
        return
      }
      expect(w.db.rows(et, { id: r.json.data.id })[0][orgCol]).toBe(ORG_A)
      expect(w.db.rows(et, { [orgCol]: ORG_B }).some((row) => row.id === r.json.data.id)).toBe(false)
    })
  })

  describe('validación de body', () => {
    it('JSON inválido → 400 invalid_json, sin efectos', async () => {
      const w = ctx.w
      const key = await w.key({ scopes: [cfg.scope] })
      w.policy(ORG_A, AGENT, cfg.autoPolicy)
      const r = await post(key, undefined, { rawBody: '{no es json' })
      expect(r.status).toBe(400)
      expect(r.json.error.code).toBe('invalid_json')
      WRITE_TABLES_NOTHING(w)
    })

    // Bodies que ningún endpoint de escritura v1 debe aceptar, además de los propios del endpoint.
    const standardBad = [
      { name: 'body JSON null', body: null },
      { name: 'body array', body: [] },
    ]
    for (const bad of [...cfg.invalidBodies, ...standardBad]) {
      it(`${bad.name} → 400 invalid_body, sin aprobación ni ejecución (aunque la acción sea AUTO)`, async () => {
        const w = ctx.w
        const key = await w.key({ scopes: [cfg.scope] })
        w.policy(ORG_A, AGENT, cfg.autoPolicy)
        const r = await post(key, bad.body)
        expect(r.status).toBe(400)
        expect(r.json.error.code).toBe('invalid_body')
        WRITE_TABLES_NOTHING(w)
      })
    }
  })

  describe('Idempotency-Key', () => {
    it('AUTO: la misma llave dos veces → misma respuesta y UNA sola ejecución', async () => {
      const w = ctx.w
      const key = await w.key({ scopes: [cfg.scope] })
      w.policy(ORG_A, AGENT, cfg.autoPolicy)
      const body = cfg.body()
      const before = { entity: n(et), runs: n('agent_runs'), actions: n('agent_actions') }

      const first = await post(key, body, { idempotencyKey: 'k-auto-1' })
      const second = await post(key, body, { idempotencyKey: 'k-auto-1' })

      expect(first.status).toBe(200)
      expect(second).toEqual(first)
      expect(n(et)).toBe(before.entity + (hasEntity ? 1 : 0))
      expect(n('agent_runs')).toBe(before.runs + 1)
      expect(n('agent_actions')).toBe(before.actions + 1)
      expect(w.db.rows('idempotency_keys')).toHaveLength(1)
      expect(w.db.rows('idempotency_keys')[0]).toMatchObject({
        org_id: ORG_A, agent_id: AGENT, idempotency_key: 'k-auto-1', endpoint: cfg.endpoint, method, response_status: 200,
      })
      cfg.afterExecute?.(first.json.data)
    })

    it('REQUIRE_APPROVAL: la misma llave dos veces → mismo approval_id y UNA sola fila', async () => {
      const w = ctx.w
      const key = await w.key({ scopes: [cfg.scope] })
      const body = cfg.body()
      const appr = n('agent_approvals')

      const first = await post(key, body, { idempotencyKey: 'k-appr-1' })
      const second = await post(key, body, { idempotencyKey: 'k-appr-1' })

      expect(first.status).toBe(202)
      expect(second).toEqual(first)
      expect(n('agent_approvals')).toBe(appr + 1)
      expect(w.db.rows('idempotency_keys')[0]).toMatchObject({ response_status: 202 })
    })

    it('misma llave con body distinto → 409 idempotency_conflict y no ejecuta el segundo', async () => {
      const w = ctx.w
      const key = await w.key({ scopes: [cfg.scope] })
      w.policy(ORG_A, AGENT, cfg.autoPolicy)
      const first = await post(key, cfg.body(), { idempotencyKey: 'k-conflict' })
      expect(first.status).toBe(200)
      const entity = n(et)
      const runs = n('agent_runs')

      const second = await post(key, cfg.altBody(), { idempotencyKey: 'k-conflict' })

      expect(second.status).toBe(409)
      expect(second.json.error.code).toBe('idempotency_conflict')
      expect(n(et)).toBe(entity)
      expect(n('agent_runs')).toBe(runs)
    })

    it('llaves distintas → dos ejecuciones independientes', async () => {
      const w = ctx.w
      const key = await w.key({ scopes: [cfg.scope] })
      w.policy(ORG_A, AGENT, cfg.autoPolicy)
      const entity = n(et)
      const a = await post(key, cfg.body(), { idempotencyKey: 'k-1' })
      const b = await post(key, cfg.altBody(), { idempotencyKey: 'k-2' })
      expect([a.status, b.status]).toEqual([200, 200])
      expect(a.json.data.id).not.toBe(b.json.data.id)
      expect(n(et)).toBe(entity + (hasEntity ? 2 : 0))
    })

    it('la caché de idempotencia es por org: otra org con la misma llave ejecuta la suya', async () => {
      const w = ctx.w
      const keyA = await w.key({ scopes: [cfg.scope] })
      const keyB = await w.key({ org: ORG_B, scopes: [cfg.scope] })
      w.policy(ORG_A, AGENT, cfg.autoPolicy)
      w.policy(ORG_B, AGENT, cfg.autoPolicy)

      const a = await post(keyA, cfg.body(), { idempotencyKey: 'compartida' })
      const b = await post(keyB, (cfg.bodyB ?? cfg.body)(), { idempotencyKey: 'compartida' })

      expect([a.status, b.status]).toEqual([200, 200])
      expect(b.json.data.id).not.toBe(a.json.data.id) // B no recibió la respuesta cacheada de A
      if (hasEntity) {
        expect(w.db.rows(et, { id: b.json.data.id })[0][orgCol]).toBe(ORG_B)
        expect(w.db.rows(et, { id: a.json.data.id })[0][orgCol]).toBe(ORG_A)
      }
      expect(w.db.rows('idempotency_keys').map((r) => r.org_id).sort()).toEqual([ORG_A, ORG_B])
    })

    it('REQUIRE_APPROVAL: la caché del 202 también es por org (mismo agente, body y llave en A y B → cada una su approval_id)', async () => {
      const w = ctx.w
      const keyA = await w.key({ scopes: [cfg.scope] })
      const keyB = await w.key({ org: ORG_B, scopes: [cfg.scope] })
      const bodyA = cfg.body()
      const bodyB = (cfg.bodyB ?? cfg.body)()
      const a1 = await post(keyA, bodyA, { idempotencyKey: 'pend-compartida' })
      const b1 = await post(keyB, bodyB, { idempotencyKey: 'pend-compartida' })
      const approvalsBeforeReplay = n('agent_approvals')
      const a2 = await post(keyA, bodyA, { idempotencyKey: 'pend-compartida' })
      const b2 = await post(keyB, bodyB, { idempotencyKey: 'pend-compartida' })
      expect(n('agent_approvals')).toBe(approvalsBeforeReplay) // los replays no encolan nada

      expect([a1.status, b1.status]).toEqual([202, 202])
      expect(b1.json.data.approval_id).not.toBe(a1.json.data.approval_id)
      expect(a2).toEqual(a1) // cada org recupera la suya
      expect(b2).toEqual(b1)
      expect(w.db.rows('agent_approvals', { id: a1.json.data.approval_id })[0].org_id).toBe(ORG_A)
      expect(w.db.rows('agent_approvals', { id: b1.json.data.approval_id })[0].org_id).toBe(ORG_B)
      expect(w.db.rows('idempotency_keys').map((r) => r.org_id).sort()).toEqual([ORG_A, ORG_B])
      expect(w.db.rows('idempotency_keys').map((r) => r.response_status)).toEqual([202, 202])
    })

    it('la caché de idempotencia es por agente dentro de la misma org', async () => {
      const w = ctx.w
      const keyAlicia = await w.key({ scopes: [cfg.scope] })
      const keyHugo = await w.key({ agent: OTHER_AGENT, scopes: [cfg.scope] })
      w.policy(ORG_A, AGENT, cfg.autoPolicy)
      w.policy(ORG_A, OTHER_AGENT, cfg.autoPolicy)
      // body distinto: si la caché fuera global por llave, Hugo recibiría 409.
      const a = await post(keyAlicia, cfg.body(), { idempotencyKey: 'mismo-key' })
      const b = await post(keyHugo, cfg.altBody(), { idempotencyKey: 'mismo-key' })
      expect([a.status, b.status]).toEqual([200, 200])
      expect(b.json.data.id).not.toBe(a.json.data.id)
    })

    it('una respuesta 4xx de validación NO se cachea (se puede corregir y reintentar con la misma llave)', async () => {
      const w = ctx.w
      const key = await w.key({ scopes: [cfg.scope] })
      w.policy(ORG_A, AGENT, cfg.autoPolicy)
      const bad = await post(key, cfg.invalidBodies[0].body, { idempotencyKey: 'k-retry' })
      expect(bad.status).toBe(400)
      const ok = await post(key, cfg.body(), { idempotencyKey: 'k-retry' })
      expect(ok.status).toBe(200)
    })
  })

  describe('aprobar → ejecutar (grant / deny)', () => {
    it('conceder la aprobación ejecuta la acción UNA vez, en la org A, con audit', async () => {
      const w = ctx.w
      const key = await w.key({ scopes: [cfg.scope] })
      const resolver = await resolverKey(w)
      const body = cfg.body()
      const pending = await post(key, body)
      expect(pending.status).toBe(202)
      const approvalId = pending.json.data.approval_id
      const before = { entity: n(et), runs: n('agent_runs'), actions: n('agent_actions') }

      const granted = await call(grantRoute.POST, {
        method: 'POST', path: `/approvals/${approvalId}/grant`, key: resolver, body: { resolution_note: 'ok Fran' },
      })

      expect(granted.status).toBe(200)
      expect(granted.json.data).toMatchObject({ approval_id: approvalId, status: 'granted', action_type: cfg.actionType })
      const approval = w.db.rows('agent_approvals', { id: approvalId })[0]
      expect(approval).toMatchObject({ status: 'granted', resolution_note: 'ok Fran' })
      expect(approval.resolved_at).toBeTruthy()
      expect(approval.result).toEqual(granted.json.data.result)

      if (hasEntity) {
        expect(n(et)).toBe(before.entity + 1)
        const created = w.db.rows(et, { id: granted.json.data.result.id })[0]
        expect(created[orgCol]).toBe(ORG_A)
        cfg.checkCreated?.(created, body, created)
      }
      expect(n('agent_runs')).toBe(before.runs + 1)
      const run = w.db.rows('agent_runs').at(-1)!
      expect(run).toMatchObject({ org_id: ORG_A, status: 'succeeded', input: { approval_id: approvalId, action_type: cfg.actionType } })
      expect(n('agent_actions')).toBe(before.actions + 1)
      expect(w.db.rows('agent_actions').at(-1)).toMatchObject({
        run_id: run.id, org_id: ORG_A, agent_id: AGENT, action_type: cfg.actionType, status: 'ok',
      })

      // segunda concesión y denegación posterior: 409, sin ejecutar otra vez
      const again = await call(grantRoute.POST, { method: 'POST', path: `/approvals/${approvalId}/grant`, key: resolver })
      expect(again.status).toBe(409)
      expect(again.json.error.code).toBe('invalid_state')
      const deny = await call(denyRoute.POST, { method: 'POST', path: `/approvals/${approvalId}/deny`, key: resolver })
      expect(deny.status).toBe(409)
      expect(n(et)).toBe(before.entity + (hasEntity ? 1 : 0))
      expect(n('agent_runs')).toBe(before.runs + 1)
    })

    it('denegar la aprobación NO ejecuta nada y la deja en denied', async () => {
      const w = ctx.w
      const key = await w.key({ scopes: [cfg.scope] })
      const resolver = await resolverKey(w)
      const pending = await post(key, cfg.body())
      const approvalId = pending.json.data.approval_id
      const before = { entity: n(et), runs: n('agent_runs'), actions: n('agent_actions') }

      const denied = await call(denyRoute.POST, {
        method: 'POST', path: `/approvals/${approvalId}/deny`, key: resolver, body: { resolution_note: 'no' },
      })

      expect(denied.status).toBe(200)
      expect(denied.json.data).toMatchObject({ approval_id: approvalId, status: 'denied', action_type: cfg.actionType })
      expect(w.db.rows('agent_approvals', { id: approvalId })[0]).toMatchObject({ status: 'denied', resolution_note: 'no' })
      expect(n(et)).toBe(before.entity)
      expect(n('agent_runs')).toBe(before.runs)
      expect(n('agent_actions')).toBe(before.actions)
      cfg.afterNotExecuted?.()

      // una denegada ya no se puede conceder
      const grant = await call(grantRoute.POST, { method: 'POST', path: `/approvals/${approvalId}/grant`, key: resolver })
      expect(grant.status).toBe(409)
      expect(n(et)).toBe(before.entity)
    })

    it('la credencial de otra org no puede conceder ni denegar la aprobación (404) y no se ejecuta nada', async () => {
      const w = ctx.w
      const key = await w.key({ scopes: [cfg.scope] })
      const resolverB = await resolverKey(w, ORG_B)
      const pending = await post(key, cfg.body())
      const approvalId = pending.json.data.approval_id
      const before = { entity: n(et), runs: n('agent_runs') }

      for (const r of [grantRoute, denyRoute]) {
        const verb = r === grantRoute ? 'grant' : 'deny'
        const res = await call(r.POST, { method: 'POST', path: `/approvals/${approvalId}/${verb}`, key: resolverB })
        expect(res.status).toBe(404)
        expect(res.json.error.code).toBe('not_found')
      }
      expect(w.db.rows('agent_approvals', { id: approvalId })[0]).toMatchObject({ status: 'pending', resolved_at: null })
      expect(n(et)).toBe(before.entity)
      expect(n('agent_runs')).toBe(before.runs)
    })
  })

  describe('aislamiento por org', () => {
    it('la credencial de la org B crea en B, y su aprobación queda en B', async () => {
      const w = ctx.w
      const keyB = await w.key({ org: ORG_B, scopes: [cfg.scope] })

      // diferida → approval de B
      const pending = await post(keyB, (cfg.bodyB ?? cfg.body)())
      expect(pending.status).toBe(202)
      expect(w.db.rows('agent_approvals', { id: pending.json.data.approval_id })[0].org_id).toBe(ORG_B)

      // AUTO → fila de B; la org A queda intacta
      w.policy(ORG_B, AGENT, cfg.autoPolicy)
      const rowsA = JSON.stringify(w.db.rows(et, { [orgCol]: ORG_A }))
      const r = await post(keyB, (cfg.altBodyB ?? cfg.altBody)())
      expect(r.status).toBe(200)
      if (hasEntity) expect(w.db.rows(et, { id: r.json.data.id })[0][orgCol]).toBe(ORG_B)
      expect(JSON.stringify(w.db.rows(et, { [orgCol]: ORG_A }))).toBe(rowsA)
      expect(w.db.rows('agent_runs').at(-1)).toMatchObject({ org_id: ORG_B })
      expect(w.db.rows('agent_actions').at(-1)).toMatchObject({ org_id: ORG_B })
    })

    it('la policy de la org A no autoriza a la credencial de la org B (B sigue en aprobación)', async () => {
      const w = ctx.w
      const keyB = await w.key({ org: ORG_B, scopes: [cfg.scope] })
      w.policy(ORG_A, AGENT, { ...cfg.autoPolicy, autonomy_level: 4 }) // solo A es "full auto"
      const r = await post(keyB, (cfg.bodyB ?? cfg.body)())
      expect(r.status).toBe(202)
      expect(w.db.writesTo(et)).toEqual([])
    })
  })
}


// ── referencias a recursos de otra org ──────────────────────────────────────

export interface ForeignRefCase {
  name: string
  /** Body válido salvo por la referencia, que apunta a un recurso de la org B. */
  foreign: () => Record<string, unknown>
  /** El mismo body, pero apuntando a un id que no existe en ninguna org. */
  missing: () => Record<string, unknown>
  foreignId: string
  missingId: string
}

export function describeForeignRefs(
  ctx: Ctx,
  cfg: {
    route: RouteFn
    path: string
    scope: string
    actionType: string
    entityTable: string
    autoPolicy: Policy
    cases: ForeignRefCase[]
  }
) {
  describe('referencias a recursos de otra org', () => {
    for (const c of cfg.cases) {
      it(`${c.name}: 404 not_found, no inserta nada y no distingue "ajeno" de "inexistente"`, async () => {
        const w = ctx.w
        const key = await w.key({ scopes: [cfg.scope] })
        w.policy(ORG_A, AGENT, cfg.autoPolicy)
        const rows = w.db.count(cfg.entityTable)

        const foreign = await call(cfg.route, { method: 'POST', path: cfg.path, key, body: c.foreign() })
        const missing = await call(cfg.route, { method: 'POST', path: cfg.path, key, body: c.missing() })

        expect(foreign.status).toBe(404)
        expect(foreign.json.error.code).toBe('not_found')
        expect(missing.status).toBe(404)
        expect(foreign.json.error.message.replace(c.foreignId, '<id>')).toBe(
          missing.json.error.message.replace(c.missingId, '<id>')
        )
        expect(w.db.count(cfg.entityTable)).toBe(rows)
        expect(w.db.count('agent_actions')).toBe(0)
        expect(w.db.count('agent_approvals')).toBe(4) // solo las sembradas
      })

      it(`${c.name}: encolada como aprobación, conceder NO la ejecuta (dispatch_failed) y sigue pendiente`, async () => {
        const w = ctx.w
        const key = await w.key({ scopes: [cfg.scope] })
        const resolver = await resolverKey(w)
        const pending = await call(cfg.route, { method: 'POST', path: cfg.path, key, body: c.foreign() })
        expect(pending.status).toBe(202) // el encolado no valida refs; el dispatcher sí
        const approvalId = pending.json.data.approval_id
        const rows = w.db.count(cfg.entityTable)

        const granted = await call(grantRoute.POST, { method: 'POST', path: `/approvals/${approvalId}/grant`, key: resolver })

        expect(granted.status).toBe(500)
        expect(granted.json.error.code).toBe('dispatch_failed')
        expect(w.db.count(cfg.entityTable)).toBe(rows)
        const approval = w.db.rows('agent_approvals', { id: approvalId })[0]
        expect(approval.status).toBe('pending')
        expect(approval.resolved_at).toBeNull()
        expect(JSON.stringify(approval.result)).not.toContain('SECRETO-B')
      })
    }
  })
}
