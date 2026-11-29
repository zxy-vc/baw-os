// Contrato de POST /api/v1/agents/:id/run (agents:run → agent.run).
// El registry de runners es un DOBLE: el runner real de cobranza/renovaciones tocaría
// WhatsApp/Stripe y datos reales. Aquí se afirma el contrato del endpoint (scopes,
// clasificación, auditoría, idempotencia, org), no la lógica de los runners.
// agent.run es LOG por defecto (se ejecuta sin aprobación); REQUIRE_APPROVAL solo con override.
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@/lib/supabase', async () => (await import('./harness')).supabaseMock)
vi.mock('@/lib/agents/registry', async () => {
  const h = await import('./harness')
  return { getAgentRunner: (id: string) => h.runners[id] ?? null, listImplementedAgents: () => Object.keys(h.runners) }
})

import * as route from '@/app/api/v1/agents/[id]/run/route'
import * as grantRoute from '@/app/api/v1/approvals/[id]/grant/route'
import { call, newWorld, runners, ORG_A, ORG_B, resolverKey } from './harness'
import { useWorld, describeAuth, knownBug } from './contract'

const ctx = useWorld()
const run = vi.fn()

beforeEach(() => {
  run.mockReset()
  run.mockImplementation(async (c: { recordAction: (a: unknown) => Promise<void> }) => {
    await c.recordAction({ action_type: 'mora.notify', entity_type: 'payment', entity_id: 'p-1', status: 'ok', payload: { x: 1 }, result: { sent: true } })
    return { output: { notified: 1 }, metrics: { actions_ok: 1, actions_failed: 0 } }
  })
  runners.cobranza = { run }
  runners.renovaciones = { run: vi.fn() }
})

const COBRANZA = { agent: 'cobranza', scopes: ['agents:run'] }
const post = (key: string | undefined, slug: string, body?: unknown, extra: Record<string, unknown> = {}) =>
  call(route.POST, { method: 'POST', path: `/agents/${slug}/run`, key, body, ...extra })

describe('POST /v1/agents/:id/run', () => {
  describeAuth(ctx, {
    route: route.POST, method: 'POST', path: '/agents/alicia-ops/run', scope: 'agents:run',
    wrongScope: 'agents:read', body: { input: {} },
    okStatus: [501], // alicia-ops no tiene runner: autenticó y llegó al handler
  })

  describe('AUTO (LOG) → 200 + filas en agent_runs y agent_actions', () => {
    it('ejecuta el runner UNA vez con la org de la credencial, dry_run=true por defecto, y audita run formal + run sintético', async () => {
      const w = ctx.w
      const key = await w.key(COBRANZA)
      const runs = w.db.count('agent_runs')
      const actions = w.db.count('agent_actions')

      const r = await post(key, 'cobranza', { input: { mes: '2026-06' } })

      expect(r.status).toBe(200)
      expect(r.json.data).toMatchObject({
        agent_id: 'cobranza', status: 'succeeded', metrics: { actions_ok: 1, actions_failed: 0 }, output: { notified: 1 },
      })
      expect(run).toHaveBeenCalledTimes(1)
      expect(run).toHaveBeenCalledWith(expect.objectContaining({
        runId: r.json.data.run_id, orgId: ORG_A, agentId: 'cobranza', triggeredBy: 'agent',
        input: { mes: '2026-06', dry_run: true },
      }))

      // agent_runs: el run formal (del runner) + el sintético del wrapper
      expect(w.db.count('agent_runs')).toBe(runs + 2)
      const formal = w.db.rows('agent_runs', { id: r.json.data.run_id })[0]
      expect(formal).toMatchObject({
        org_id: ORG_A, agent_id: 'cobranza', triggered_by: 'agent', status: 'succeeded',
        input: { mes: '2026-06' }, output: { notified: 1 }, error: null,
      })
      expect(typeof formal.duration_ms).toBe('number')
      expect(formal.finished_at).toBeTruthy()
      const synthetic = w.db.rows('agent_runs').find((x) => (x.input as { endpoint?: string }).endpoint === '/v1/agents/:id/run')!
      expect(synthetic).toMatchObject({ org_id: ORG_A, status: 'succeeded', input: { action_type: 'agent.run' } })

      // agent_actions: la del runner (ligada al run formal) + agent.run (ligada al sintético)
      expect(w.db.count('agent_actions')).toBe(actions + 2)
      expect(w.db.rows('agent_actions', { run_id: formal.id })).toHaveLength(1)
      expect(w.db.rows('agent_actions', { run_id: formal.id })[0]).toMatchObject({ org_id: ORG_A, agent_id: 'cobranza', action_type: 'mora.notify', status: 'ok' })
      expect(w.db.rows('agent_actions', { run_id: synthetic.id })[0]).toMatchObject({
        org_id: ORG_A, action_type: 'agent.run', entity_type: 'agent_run', entity_id: formal.id, status: 'ok',
      })
      expect(w.db.count('agent_approvals')).toBe(4)
    })

    it('dry_run explícito false se respeta; un valor no booleano cae a true (seguro por defecto)', async () => {
      const key = await ctx.w.key(COBRANZA)
      await post(key, 'cobranza', { dry_run: false })
      await post(key, 'cobranza', { dry_run: 'no' })
      await post(key, 'cobranza', {})
      expect(run.mock.calls.map((c) => c[0].input.dry_run)).toEqual([false, true, true])
    })

    it('un runner que lanza deja el run en failed con el error y la acción agent.run en failed', async () => {
      const w = ctx.w
      run.mockRejectedValueOnce(new Error('kaput'))
      const key = await w.key(COBRANZA)
      const r = await post(key, 'cobranza', {})
      expect(r.status).toBe(200) // el endpoint reporta el fallo del runner en data.status
      expect(r.json.data.status).toBe('failed')
      expect(w.db.rows('agent_runs', { id: r.json.data.run_id })[0]).toMatchObject({ status: 'failed', error: 'kaput' })
      expect(w.db.rows('agent_actions').at(-1)).toMatchObject({ action_type: 'agent.run', status: 'failed', error: 'kaput' })
    })

    it('métricas con ok y failed mezclados → partial; solo failed → failed', async () => {
      const key = await ctx.w.key(COBRANZA)
      run.mockResolvedValueOnce({ output: {}, metrics: { actions_ok: 2, actions_failed: 1 } })
      expect((await post(key, 'cobranza', {})).json.data.status).toBe('partial')
      run.mockResolvedValueOnce({ output: {}, metrics: { actions_ok: 0, actions_failed: 3 } })
      expect((await post(key, 'cobranza', {})).json.data.status).toBe('failed')
    })
  })

  describe('REQUIRE_APPROVAL → 202 + fila en agent_approvals, sin ejecutar', () => {
    it('con per_action agent.run=REQUIRE_APPROVAL encola la aprobación y NO invoca al runner', async () => {
      const w = ctx.w
      const key = await w.key(COBRANZA)
      w.policy(ORG_A, 'cobranza', { autonomy_level: 2, per_action: { 'agent.run': 'REQUIRE_APPROVAL' } })
      const runs = w.db.count('agent_runs')

      const r = await post(key, 'cobranza', { input: { mes: '2026-06' }, dry_run: false })

      expect(r.status).toBe(202)
      expect(r.json.data.status).toBe('pending_approval')
      expect(w.db.rows('agent_approvals', { id: r.json.data.approval_id })[0]).toMatchObject({
        org_id: ORG_A, agent_id: 'cobranza', action_type: 'agent.run', resource_type: 'agent', status: 'pending',
        payload: { input: { mes: '2026-06' }, dry_run: false },
      })
      expect(run).not.toHaveBeenCalled()
      expect(w.db.count('agent_runs')).toBe(runs)
      expect(w.db.count('agent_actions')).toBe(0)
    })

    it('autonomía L0 → 403 agent_disabled y el runner no corre', async () => {
      const w = ctx.w
      const key = await w.key(COBRANZA)
      w.policy(ORG_A, 'cobranza', { autonomy_level: 0 })
      const r = await post(key, 'cobranza', {})
      expect(r.status).toBe(403)
      expect(r.json.error.code).toBe('agent_disabled')
      expect(run).not.toHaveBeenCalled()
      expect(w.db.writesTo()).toEqual([])
    })

    // BUG: agent.run se puede encolar como REQUIRE_APPROVAL (override por org), pero el
    // dispatcher no tiene case 'agent.run': conceder la aprobación falla con "No dispatcher
    // registered" y la aprobación queda colgada en pending para siempre.
    // Fuente: src/lib/agents/v1/dispatcher.ts:297 (el switch cae a `default` para 'agent.run').
    knownBug(
      'conceder una aprobación agent.run falla (sin dispatcher) y la deja pending',
      async () => {
        const w = ctx.w
        const key = await w.key(COBRANZA)
        const resolver = await resolverKey(w)
        w.policy(ORG_A, 'cobranza', { autonomy_level: 2, per_action: { 'agent.run': 'REQUIRE_APPROVAL' } })
        const pending = await post(key, 'cobranza', { input: {} })
        const g = await call(grantRoute.POST, { method: 'POST', path: `/approvals/${pending.json.data.approval_id}/grant`, key: resolver })
        return { g, status: w.db.rows('agent_approvals', { id: pending.json.data.approval_id })[0].status, calls: run.mock.calls.length }
      },
      ({ g, status, calls }) => {
        expect(g.status).toBe(500)
        expect(g.json.error.code).toBe('dispatch_failed')
        expect(g.json.error.message).toContain("No dispatcher registered for action_type='agent.run'")
        expect(status).toBe('pending')
        expect(calls).toBe(0)
      },
      ({ g, calls }) => {
        expect(g.status).toBe(200)
        expect(calls).toBe(1)
      }
    )

    // BUG: el classifier descarta el `error` de la lectura de agent_policies y lo interpreta como
    // "sin policy" (L1): con una policy L0 activa y un fallo transitorio de lectura, el agente
    // deshabilitado ejecuta su runner (agent.run es LOG; L1 no lo eleva). Falla ABIERTO.
    // Fuente: src/lib/agents/v1/classifier.ts:82 (`const { data: policy }` sin error) y :176.
    knownBug(
      'si falla la lectura de la policy, un agente en L0 ejecuta su runner (falla abierto)',
      async () => {
        const w = await newWorld({}, { failReads: new Set(['agent_policies']) })
        runners.cobranza = { run } // newWorld reinicia el registry de runners
        w.db.tables.agent_policies.push({ org_id: ORG_A, agent_id: 'cobranza', autonomy_level: 0, per_action: {}, active: true })
        const key = await w.key(COBRANZA)
        const r = await post(key, 'cobranza', {})
        return { r, calls: run.mock.calls.length, policyReadsFailed: w.db.failedReads.agent_policies ?? 0, runs: w.db.count('agent_runs') }
      },
      ({ r, calls, policyReadsFailed }) => {
        expect(policyReadsFailed).toBeGreaterThanOrEqual(1) // sí intentó leer la policy y falló
        expect(r.status).toBe(200)
        expect(calls).toBe(1)
      },
      // correcto: habiendo intentado leer la policy (falló), NO ejecuta: responde con un error
      // de disponibilidad/deshabilitado (no 401 de auth ni 501 de registro) y el runner no corre.
      ({ r, calls, policyReadsFailed, runs }) => {
        expect(policyReadsFailed).toBeGreaterThanOrEqual(1)
        expect([403, 500, 503]).toContain(r.status)
        expect(r.json.success).toBe(false)
        expect(calls).toBe(0)
        expect(runs).toBe(4) // ningún run nuevo (solo los sembrados)
      }
    )

    // BUG: el body del run acepta un array (typeof [] === 'object') y lo trata como `{}`: el
    // runner corre con input vacío. (null sí es válido a propósito: validate lo mapea a {}.)
    // Fuente: src/app/api/v1/agents/[id]/run/route.ts:28-35.
    knownBug(
      'POST agents/:id/run con body array ejecuta el runner con input vacío',
      async () => {
        const key = await ctx.w.key(COBRANZA)
        const r = await post(key, 'cobranza', [])
        return { r, calls: run.mock.calls.length }
      },
      ({ r, calls }) => {
        expect(r.status).toBe(200)
        expect(calls).toBe(1)
      },
      ({ r, calls }) => {
        expect(r.status).toBe(400)
        expect(calls).toBe(0)
      }
    )

    // BUG: el classifier evalúa `active:false` ANTES que L0: una policy inactiva con
    // autonomy_level=0 deja de bloquear (agent.run, que es LOG, se ejecuta; una acción
    // que requiere aprobación encola en vez de responder agent_disabled).
    // Fuente: src/lib/agents/v1/classifier.ts:189 (!isActive) antes de :198 (autonomyLevel === 0).
    knownBug(
      'una policy con autonomy_level 0 pero active:false NO deshabilita al agente (el runner corre)',
      async () => {
        const w = ctx.w
        const key = await w.key(COBRANZA)
        w.policy(ORG_A, 'cobranza', { autonomy_level: 0, active: false })
        const r = await post(key, 'cobranza', {})
        return { r, calls: run.mock.calls.length }
      },
      ({ r, calls }) => {
        expect(r.status).toBe(200)
        expect(calls).toBe(1)
      },
      ({ r, calls }) => {
        expect(r.status).toBe(403)
        expect(r.json.error.code).toBe('agent_disabled')
        expect(calls).toBe(0)
      }
    )
  })

  describe('restricciones del endpoint', () => {
    it('un agente no puede correr a otro: 403 forbidden_agent, sin runs ni ejecución', async () => {
      const w = ctx.w
      const key = await w.key(COBRANZA)
      const r = await post(key, 'renovaciones', {})
      expect(r.status).toBe(403)
      expect(r.json.error.code).toBe('forbidden_agent')
      expect(runners.renovaciones.run).not.toHaveBeenCalled()
      expect(w.db.writesTo()).toEqual([])
    })

    it('agente sin runner implementado → 501 runner_not_implemented, sin runs', async () => {
      const w = ctx.w
      const key = await w.key({ agent: 'alicia-ops', scopes: ['agents:run'] })
      const r = await post(key, 'alicia-ops', {})
      expect(r.status).toBe(501)
      expect(r.json.error.code).toBe('runner_not_implemented')
      expect(w.db.writesTo()).toEqual([])
    })

    it('body inválido → 400 sin ejecutar', async () => {
      const w = ctx.w
      const key = await w.key(COBRANZA)
      const bad = await post(key, 'cobranza', 'texto')
      expect(bad.status).toBe(400)
      expect(bad.json.error.code).toBe('invalid_body')
      const notJson = await post(key, 'cobranza', undefined, { rawBody: '{' })
      expect(notJson.status).toBe(400)
      expect(notJson.json.error.code).toBe('invalid_json')
      expect(run).not.toHaveBeenCalled()
      expect(w.db.writesTo()).toEqual([])
    })
  })

  describe('guard de agente ajeno (slug ≠ credencial)', () => {
    // BUG: el 403 forbidden_agent vive DENTRO del handler, pero el wrapper v1Write antes
    // consulta la caché y clasifica. Con override REQUIRE_APPROVAL, pedirle a otro agente que
    // corra se ENCOLA (202) en vez de rechazarse; y con la misma Idempotency-Key una llamada a
    // otro slug recibe el replay 200 del primero. Fuente: src/lib/agents/v1/handler.ts:159-200
    // (caché y approval) vs src/app/api/v1/agents/[id]/run/route.ts:43 (check del slug).
    knownBug(
      'con REQUIRE_APPROVAL, un slug ajeno se encola (202) en vez de rechazarse (403)',
      async () => {
        const w = ctx.w
        const key = await w.key(COBRANZA)
        w.policy(ORG_A, 'cobranza', { autonomy_level: 2, per_action: { 'agent.run': 'REQUIRE_APPROVAL' } })
        const before = w.db.count('agent_approvals')
        const r = await post(key, 'renovaciones', {})
        return { r, queued: w.db.count('agent_approvals') - before }
      },
      ({ r, queued }) => {
        expect(r.status).toBe(202)
        expect(queued).toBe(1)
      },
      ({ r, queued }) => {
        expect(r.status).toBe(403)
        expect(queued).toBe(0)
      }
    )

    knownBug(
      'con la misma Idempotency-Key, un slug ajeno recibe el replay 200 del propio en vez de 403',
      async () => {
        const w = ctx.w
        const key = await w.key(COBRANZA)
        const own = await post(key, 'cobranza', {}, { idempotencyKey: 'run-slug' })
        const other = await post(key, 'renovaciones', {}, { idempotencyKey: 'run-slug' })
        return { own, other }
      },
      ({ own, other }) => {
        expect(own.status).toBe(200)
        expect(other).toEqual(own)
      },
      ({ other }) => expect(other.status).toBe(403)
    )

    it('sin caché ni aprobación previas, el slug ajeno → 403 sin escrituras (ya cubierto arriba)', async () => {
      const key = await ctx.w.key(COBRANZA)
      expect((await post(key, 'renovaciones', {})).status).toBe(403)
      expect(ctx.w.db.writesTo()).toEqual([])
    })
  })

  describe('Idempotency-Key', () => {
    it('la misma llave dos veces → misma respuesta y el runner corre UNA vez', async () => {
      const w = ctx.w
      const key = await w.key(COBRANZA)
      const runs = w.db.count('agent_runs')
      const a = await post(key, 'cobranza', { input: { a: 1 } }, { idempotencyKey: 'run-1' })
      const b = await post(key, 'cobranza', { input: { a: 1 } }, { idempotencyKey: 'run-1' })
      expect(a.status).toBe(200)
      expect(b).toEqual(a)
      expect(run).toHaveBeenCalledTimes(1)
      expect(w.db.count('agent_runs')).toBe(runs + 2) // formal + sintético, no el doble
    })

    it('misma llave con otro body → 409 y no corre otra vez', async () => {
      const key = await ctx.w.key(COBRANZA)
      await post(key, 'cobranza', { input: { a: 1 } }, { idempotencyKey: 'run-2' })
      const r = await post(key, 'cobranza', { input: { a: 2 } }, { idempotencyKey: 'run-2' })
      expect(r.status).toBe(409)
      expect(run).toHaveBeenCalledTimes(1)
    })

    it('REQUIRE_APPROVAL: misma llave → mismo approval_id, una sola fila', async () => {
      const w = ctx.w
      const key = await w.key(COBRANZA)
      w.policy(ORG_A, 'cobranza', { autonomy_level: 2, per_action: { 'agent.run': 'REQUIRE_APPROVAL' } })
      const n = w.db.count('agent_approvals')
      const a = await post(key, 'cobranza', {}, { idempotencyKey: 'run-3' })
      const b = await post(key, 'cobranza', {}, { idempotencyKey: 'run-3' })
      expect(a.status).toBe(202)
      expect(b).toEqual(a)
      expect(w.db.count('agent_approvals')).toBe(n + 1)
    })
  })

  describe('aislamiento por org', () => {
    it('la credencial de la org B corre con orgId B y sus runs quedan en B', async () => {
      const w = ctx.w
      const keyB = await w.key({ org: ORG_B, ...COBRANZA })
      const r = await post(keyB, 'cobranza', {})
      expect(r.status).toBe(200)
      expect(run).toHaveBeenCalledWith(expect.objectContaining({ orgId: ORG_B }))
      expect(w.db.rows('agent_runs', { id: r.json.data.run_id })[0].org_id).toBe(ORG_B)
      expect(w.db.rows('agent_actions').every((a) => a.org_id === ORG_B)).toBe(true)
    })

    it('la policy de A (override a aprobación) no cambia a B: B sigue ejecutando', async () => {
      const w = ctx.w
      w.policy(ORG_A, 'cobranza', { autonomy_level: 2, per_action: { 'agent.run': 'REQUIRE_APPROVAL' } })
      const r = await post(await w.key({ org: ORG_B, ...COBRANZA }), 'cobranza', {})
      expect(r.status).toBe(200)
    })
  })
})
