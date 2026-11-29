// Contrato de /api/v1/lifecycle (POST lifecycle:archive → lifecycle.archive).
// Los agentes solo ARCHIVAN (reversible) y SIEMPRE con aprobación humana: la acción está
// en el guardrail duro del clasificador. No existe endpoint de borrado para agentes.
// Por eso el caso "AUTO" de este endpoint es el negativo: ninguna policy lo ejecuta directo.
import { describe, it, expect, vi } from 'vitest'

vi.mock('@/lib/supabase', async () => (await import('./harness')).supabaseMock)

import * as route from '@/app/api/v1/lifecycle/route'
import * as grantRoute from '@/app/api/v1/approvals/[id]/grant/route'
import { call, ids, ORG_A, ORG_B, AGENT } from './harness'
import { useWorld, describeAuth, knownBug } from './contract'

const ctx = useWorld()
const post = (key: string | undefined, body: unknown, extra: Record<string, unknown> = {}) =>
  call(route.POST, { method: 'POST', path: '/lifecycle', key, body, ...extra })
const grant = (key: string, id: string) =>
  call(grantRoute.POST, { method: 'POST', path: `/approvals/${id}/grant`, key })
const archivedAt = (id: string) => ctx.w.db.rows('units', { id })[0].archived_at

describe('POST /v1/lifecycle', () => {
  describeAuth(ctx, {
    route: route.POST, method: 'POST', path: '/lifecycle', scope: 'lifecycle:archive',
    wrongScope: 'units:write', body: { entity: 'unit', id: ids.unitA1 },
  })

  describe('REQUIRE_APPROVAL → 202 + fila en agent_approvals, sin archivar', () => {
    it('encola la aprobación y NO archiva', async () => {
      const w = ctx.w
      const key = await w.key({ scopes: ['lifecycle:archive'] })
      const runs = w.db.count('agent_runs')
      const r = await post(key, { entity: 'unit', id: ids.unitA1 })
      expect(r.status).toBe(202)
      expect(r.json.data.status).toBe('pending_approval')
      expect(w.db.rows('agent_approvals', { id: r.json.data.approval_id })[0]).toMatchObject({
        org_id: ORG_A, agent_id: AGENT, action_type: 'lifecycle.archive', resource_type: 'lifecycle',
        status: 'pending', payload: { entity: 'unit', id: ids.unitA1, action: 'archive' },
      })
      expect(archivedAt(ids.unitA1)).toBeNull()
      expect(w.db.writesTo('units')).toEqual([])
      expect(w.db.count('agent_runs')).toBe(runs)
      expect(w.db.count('agent_actions')).toBe(0)
    })

    it('ninguna policy lo baja a AUTO: ni L4 ni per_action AUTO (guardrail duro)', async () => {
      const w = ctx.w
      const key = await w.key({ scopes: ['lifecycle:archive'] })
      w.policy(ORG_A, AGENT, { autonomy_level: 4, per_action: { 'lifecycle.archive': 'AUTO' } })
      const r = await post(key, { entity: 'unit', id: ids.unitA1 })
      expect(r.status).toBe(202)
      expect(archivedAt(ids.unitA1)).toBeNull()
      expect(w.db.writesTo('units')).toEqual([])
      expect(w.db.count('agent_actions')).toBe(0)
    })

    it('autonomía L0 → 403 agent_disabled sin aprobación', async () => {
      const w = ctx.w
      const key = await w.key({ scopes: ['lifecycle:archive'] })
      w.policy(ORG_A, AGENT, { autonomy_level: 0 })
      const r = await post(key, { entity: 'unit', id: ids.unitA1 })
      expect(r.status).toBe(403)
      expect(r.json.error.code).toBe('agent_disabled')
      expect(w.db.writesTo()).toEqual([])
    })
  })

  describe('validación', () => {
    const bads: [string, unknown][] = [
      ['entity desconocida', { entity: 'payment', id: ids.unitA1 }],
      ['sin entity', { id: ids.unitA1 }],
      ['sin id', { entity: 'unit' }],
      ['id vacío', { entity: 'unit', id: '' }],
      ['action delete (los agentes no eliminan)', { entity: 'unit', id: ids.unitA1, action: 'delete' }],
      ['action force-delete', { entity: 'unit', id: ids.unitA1, action: 'force_delete' }],
      ['body que no es objeto', 'archivar'],
    ]
    for (const [name, body] of bads) {
      it(`${name} → 400 invalid_body, sin aprobación`, async () => {
        const w = ctx.w
        const key = await w.key({ scopes: ['lifecycle:archive'] })
        const r = await post(key, body)
        expect(r.status).toBe(400)
        expect(r.json.error.code).toBe('invalid_body')
        expect(w.db.writesTo()).toEqual([])
      })
    }

    it('JSON inválido → 400 invalid_json', async () => {
      const key = await ctx.w.key({ scopes: ['lifecycle:archive'] })
      const r = await post(key, undefined, { rawBody: '{' })
      expect(r.status).toBe(400)
      expect(r.json.error.code).toBe('invalid_json')
    })

    // BUG: validate usa `b.entity in ENTITY_TABLE` (cadena de prototipos): 'constructor',
    // 'toString', '__proto__'… pasan la validación y se encolan como aprobación; al concederla,
    // el dispatcher hace from(<función>). Mismo patrón que org-refs.ts resolvió con hasOwnProperty.
    // Fuente: src/app/api/v1/lifecycle/route.ts:26 (y dispatcher.ts:264, case 'lifecycle.archive').
    knownBug(
      'entity del prototipo ("constructor", "toString") pasa la validación y se encola',
      async () => {
        const w = ctx.w
        const key = await w.key({ scopes: ['lifecycle:archive'] })
        const approvals = w.db.count('agent_approvals')
        const statuses: number[] = []
        for (const entity of ['constructor', 'toString', 'hasOwnProperty']) {
          statuses.push((await post(key, { entity, id: ids.unitA1 })).status)
        }
        return { statuses, queued: w.db.count('agent_approvals') - approvals }
      },
      ({ statuses, queued }) => {
        expect(statuses).toEqual([202, 202, 202])
        expect(queued).toBe(3)
      },
      ({ statuses, queued }) => {
        expect(statuses).toEqual([400, 400, 400])
        expect(queued).toBe(0)
      }
    )
  })

  describe('aprobar → archivar', () => {
    it('conceder archiva la unidad (archived_at) y audita; nunca borra', async () => {
      const w = ctx.w
      const key = await w.key({ scopes: ['lifecycle:archive'] })
      const resolver = await w.key({ scopes: ['approvals:resolve'] })
      const pending = await post(key, { entity: 'unit', id: ids.unitA1 })
      const units = w.db.count('units')

      const g = await grant(resolver, pending.json.data.approval_id)

      expect(g.status).toBe(200)
      expect(g.json.data).toMatchObject({ status: 'granted', action_type: 'lifecycle.archive', result: { archived: ids.unitA1 } })
      expect(archivedAt(ids.unitA1)).toBeTruthy()
      expect(w.db.count('units')).toBe(units) // archivar ≠ eliminar
      expect(w.db.writesTo('units').map((x) => x.op)).toEqual(['update'])
      expect(w.db.rows('agent_actions').at(-1)).toMatchObject({ action_type: 'lifecycle.archive', entity_type: 'unit', entity_id: ids.unitA1, org_id: ORG_A, status: 'ok' })
      // las demás unidades de A y B quedan intactas
      for (const id of [ids.unitA2, ids.unitA3, ids.unitB1, ids.unitB2]) expect(archivedAt(id)).toBeNull()
    })

    it('una unidad de OTRA org: se encola, pero conceder NO la archiva (dispatch_failed) y sigue pendiente', async () => {
      const w = ctx.w
      const key = await w.key({ scopes: ['lifecycle:archive'] })
      const resolver = await w.key({ scopes: ['approvals:resolve'] })
      const pending = await post(key, { entity: 'unit', id: ids.unitB1 })
      expect(pending.status).toBe(202)

      const g = await grant(resolver, pending.json.data.approval_id)

      expect(g.status).toBe(500)
      expect(g.json.error.code).toBe('dispatch_failed')
      expect(archivedAt(ids.unitB1)).toBeNull()
      expect(w.db.writesTo('units')).toEqual([])
      expect(w.db.rows('agent_approvals', { id: pending.json.data.approval_id })[0]).toMatchObject({ status: 'pending' })
    })

    it('la credencial de la org B no puede conceder la aprobación de A: 404 y no archiva', async () => {
      const w = ctx.w
      const key = await w.key({ scopes: ['lifecycle:archive'] })
      const resolverB = await w.key({ org: ORG_B, scopes: ['approvals:resolve'] })
      const pending = await post(key, { entity: 'unit', id: ids.unitA1 })
      const g = await grant(resolverB, pending.json.data.approval_id)
      expect(g.status).toBe(404)
      expect(archivedAt(ids.unitA1)).toBeNull()
    })

    it('archivar un contrato y un inquilino de la org A funciona; un edificio inexistente falla sin efectos', async () => {
      const w = ctx.w
      const key = await w.key({ scopes: ['lifecycle:archive'] })
      const resolver = await w.key({ scopes: ['approvals:resolve'] })
      const c = await post(key, { entity: 'contract', id: ids.contractA2 })
      const o = await post(key, { entity: 'occupant', id: ids.occA2 })
      const b = await post(key, { entity: 'building', id: ids.unitA1 })
      expect((await grant(resolver, c.json.data.approval_id)).status).toBe(200)
      expect((await grant(resolver, o.json.data.approval_id)).status).toBe(200)
      expect((await grant(resolver, b.json.data.approval_id)).status).toBe(500)
      expect(w.db.rows('contracts', { id: ids.contractA2 })[0].archived_at).toBeTruthy()
      expect(w.db.rows('occupants', { id: ids.occA2 })[0].archived_at).toBeTruthy()
      expect(w.db.rows('contracts', { id: ids.contractB1 })[0].archived_at).toBeNull()
    })
  })

  describe('cascada de edificios', () => {
    it('archivar un edificio de A archiva sus unidades de A', async () => {
      const w = ctx.w
      const BLD = '00000000-0000-4000-8000-0000000000b1'
      w.db.tables.buildings.push({ id: BLD, org_id: ORG_A, archived_at: null })
      w.db.rows('units', { id: ids.unitA1 })[0].building_id = BLD
      const key = await w.key({ scopes: ['lifecycle:archive'] })
      const resolver = await w.key({ scopes: ['approvals:resolve'] })
      const p = await post(key, { entity: 'building', id: BLD })
      expect((await grant(resolver, p.json.data.approval_id)).status).toBe(200)
      expect(w.db.rows('buildings', { id: BLD })[0].archived_at).toBeTruthy()
      expect(archivedAt(ids.unitA1)).toBeTruthy()
      expect(archivedAt(ids.unitA2)).toBeNull() // otra unidad de A, sin edificio: intacta
    })

    // BUG (defensa en profundidad): archiveEntity('building') actualiza units con
    // .eq('building_id', id) SIN org_id. Si una unidad de otra org quedó ligada a un edificio
    // (los ids se enlazan sin FK compuesta con org), el archivado de A la archiva también.
    // Fuente: src/lib/lifecycle.ts:134 (cascada sin filtro de org; restoreEntity :142 igual).
    knownBug(
      'la cascada de archivado de un edificio de A archiva unidades de OTRA org ligadas a él',
      async () => {
        const w = ctx.w
        const BLD = '00000000-0000-4000-8000-0000000000b1'
        w.db.tables.buildings.push({ id: BLD, org_id: ORG_A, archived_at: null })
        w.db.rows('units', { id: ids.unitB1 })[0].building_id = BLD
        const key = await w.key({ scopes: ['lifecycle:archive'] })
        const resolver = await w.key({ scopes: ['approvals:resolve'] })
        const p = await post(key, { entity: 'building', id: BLD })
        const g = await grant(resolver, p.json.data.approval_id)
        return { g, unitB1: archivedAt(ids.unitB1) }
      },
      ({ g, unitB1 }) => {
        expect(g.status).toBe(200)
        expect(unitB1).toBeTruthy()
      },
      ({ unitB1 }) => expect(unitB1).toBeNull()
    )
  })

  describe('Idempotency-Key', () => {
    it('la misma llave dos veces → mismo approval_id y UNA sola fila en agent_approvals', async () => {
      const w = ctx.w
      const key = await w.key({ scopes: ['lifecycle:archive'] })
      const n = w.db.count('agent_approvals')
      const body = { entity: 'unit', id: ids.unitA1 }
      const a = await post(key, body, { idempotencyKey: 'arch-1' })
      const b = await post(key, body, { idempotencyKey: 'arch-1' })
      expect(a.status).toBe(202)
      expect(b).toEqual(a)
      expect(w.db.count('agent_approvals')).toBe(n + 1)
    })

    it('misma llave con otro body → 409', async () => {
      const key = await ctx.w.key({ scopes: ['lifecycle:archive'] })
      await post(key, { entity: 'unit', id: ids.unitA1 }, { idempotencyKey: 'arch-2' })
      const r = await post(key, { entity: 'unit', id: ids.unitA2 }, { idempotencyKey: 'arch-2' })
      expect(r.status).toBe(409)
      expect(r.json.error.code).toBe('idempotency_conflict')
    })
  })

  describe('aislamiento por org', () => {
    it('la aprobación encolada por la org B queda en B', async () => {
      const w = ctx.w
      const keyB = await w.key({ org: ORG_B, scopes: ['lifecycle:archive'] })
      const r = await post(keyB, { entity: 'unit', id: ids.unitB1 })
      expect(w.db.rows('agent_approvals', { id: r.json.data.approval_id })[0].org_id).toBe(ORG_B)
    })
  })
})
