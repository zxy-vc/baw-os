// Contrato de /api/v1/payments (GET payments:read · POST payments:write → payment.record).
// payment.record registra un pago YA recibido (contabilidad); NO cobra tarjetas:
// aquí no hay Stripe. El comprobante por WhatsApp (sendPaymentReceipt) es un doble.
import { describe, it, expect, vi } from 'vitest'

vi.mock('@/lib/supabase', async () => (await import('./harness')).supabaseMock)
vi.mock('@/lib/payment-receipt', async () => ({ sendPaymentReceipt: (await import('./harness')).receiptSpy }))

import * as route from '@/app/api/v1/payments/route'
import { call, ids, ORG_A, ORG_B, receiptSpy } from './harness'
import { useWorld, describeRead, describeWrite, describeForeignRefs, knownBug } from './contract'

const ctx = useWorld()
const MISSING = '99999999-9999-4999-8999-999999999999'

describe('GET /v1/payments', () => {
  describeRead(ctx, {
    route: route.GET,
    path: '/payments',
    scope: 'payments:read',
    wrongScope: 'payments:write',
    // orden documentado: due_date descendente
    idsA: [ids.paymentA3, ids.paymentA2, ids.paymentA1],
    idsB: [ids.paymentB1],
    shape: ['id', 'org_id', 'contract_id', 'amount', 'amount_paid', 'late_fee_amount', 'due_date', 'paid_date', 'status', 'method', 'reference', 'notes', 'created_at'],
    secretB: 'SECRETO-B',
    filters: [
      { name: 'status=paid', query: { status: 'paid' }, ids: [ids.paymentA1], idsB: [ids.paymentB1] },
      { name: 'contract_id', query: { contract_id: ids.contractA1 }, ids: [ids.paymentA2, ids.paymentA1], idsB: [] },
      { name: 'due_from (inclusivo)', query: { due_from: '2026-04-05' }, ids: [ids.paymentA3, ids.paymentA2], idsB: [] },
      { name: 'due_to (inclusivo)', query: { due_to: '2026-04-05' }, ids: [ids.paymentA2, ids.paymentA1], idsB: [ids.paymentB1] },
    ],
  })

  it('filtrar por el contrato de la org B no devuelve nada a la org A', async () => {
    const key = await ctx.w.key({ scopes: ['payments:read'] })
    const r = await call(route.GET, { path: '/payments', key, query: { contract_id: ids.contractB1 } })
    expect(r.json.data).toEqual([])
  })

  // BUG: el orden es due_date DESC pero el cursor filtra por created_at < último.created_at.
  // Con pagos cuyo due_date y created_at no coinciden en orden (p. ej. un pago retroactivo
  // cargado después), la paginación omite filas.
  // Fuente: src/app/api/v1/payments/route.ts:24 (order due_date) y :32 (cursor created_at).
  knownBug(
    'payments: paginar con cursor omite pagos cuando due_date y created_at van en orden distinto',
    async () => {
      const w = ctx.w
      // A1 vence primero pero se creó al final; A3 vence al final pero se creó primero.
      w.db.rows('payments', { id: ids.paymentA1 })[0].created_at = '2026-06-03T00:00:00.000Z'
      w.db.rows('payments', { id: ids.paymentA2 })[0].created_at = '2026-06-02T00:00:00.000Z'
      w.db.rows('payments', { id: ids.paymentA3 })[0].created_at = '2026-06-01T00:00:00.000Z'
      const key = await w.key({ scopes: ['payments:read'] })
      const seen: string[] = []
      const statuses: number[] = []
      let cursor: string | null = null
      let pages = 0
      do {
        const r = await call(route.GET, { path: '/payments', key, query: { limit: 1, ...(cursor ? { cursor } : {}) } })
        statuses.push(r.status)
        seen.push(...r.json.data.map((x: { id: string }) => x.id))
        cursor = r.json.pagination.next_cursor
        pages++
      } while (cursor && pages < 10)
      return { seen, statuses }
    },
    ({ seen, statuses }) => {
      expect(statuses).toEqual([200, 200]) // la 2ª página responde bien… pero vacía
      expect(seen).toEqual([ids.paymentA3]) // …y A2 y A1 se perdieron
    },
    ({ seen }) => expect(seen).toEqual([ids.paymentA3, ids.paymentA2, ids.paymentA1]) // orden due_date desc, sin omitir
  )
})

describe('POST /v1/payments', () => {
  const autoPolicy = { autonomy_level: 2, per_action: { 'payment.record': 'AUTO' } }
  describeWrite(ctx, {
    route: route.POST,
    path: '/payments',
    scope: 'payments:write',
    wrongScope: 'payments:read',
    actionType: 'payment.record',
    endpoint: '/v1/payments',
    entityTable: 'payments',
    entityType: 'payment',
    body: () => ({ contract_id: ids.contractA1, amount: 1500, method: 'cash', reference: 'recibo-77', paid_date: '2026-06-02', due_date: '2026-06-01' }),
    altBody: () => ({ contract_id: ids.contractA3, amount: 700 }),
    bodyB: () => ({ contract_id: ids.contractB1, amount: 1500 }),
    altBodyB: () => ({ contract_id: ids.contractB1, amount: 700 }),
    invalidBodies: [
      { name: 'sin contract_id', body: { amount: 10 } },
      { name: 'contract_id vacío', body: { contract_id: '', amount: 10 } },
      { name: 'amount = 0', body: { contract_id: ids.contractA1, amount: 0 } },
      { name: 'amount negativo', body: { contract_id: ids.contractA1, amount: -5 } },
      { name: 'amount como string', body: { contract_id: ids.contractA1, amount: '10' } },
    ],
    defaultAtL2: 'REQUIRE_APPROVAL',
    autoPolicy,
    checkCreated: (row) => {
      expect(row).toMatchObject({
        contract_id: ids.contractA1, amount: 1500, amount_paid: 1500, status: 'paid', method: 'cash',
        reference: 'recibo-77', paid_date: '2026-06-02', due_date: '2026-06-01',
      })
    },
    afterExecute: (data) => {
      // el comprobante sale exactamente una vez, para el pago persistido (id exacto) y la org de la credencial
      expect(receiptSpy).toHaveBeenCalledTimes(1)
      expect(receiptSpy).toHaveBeenCalledWith(data.id, ORG_A)
      expect(ctx.w.db.rows('payments', { id: data.id as string })).toHaveLength(1)
    },
    afterNotExecuted: () => expect(receiptSpy).not.toHaveBeenCalled(),
  })

  describeForeignRefs(ctx, {
    route: route.POST,
    path: '/payments',
    scope: 'payments:write',
    actionType: 'payment.record',
    entityTable: 'payments',
    autoPolicy,
    cases: [
      {
        name: 'contract_id de otra org',
        foreign: () => ({ contract_id: ids.contractB1, amount: 100 }),
        missing: () => ({ contract_id: MISSING, amount: 100 }),
        foreignId: ids.contractB1,
        missingId: MISSING,
      },
    ],
  })

  it('el comprobante de una credencial de la org B se pide con el id del pago de B y la org B', async () => {
    const w = ctx.w
    const key = await w.key({ org: ORG_B, scopes: ['payments:write'] })
    w.policy(ORG_B, 'alicia-ops', autoPolicy)
    const r = await call(route.POST, { method: 'POST', path: '/payments', key, body: { contract_id: ids.contractB1, amount: 5 } })
    expect(r.status).toBe(200)
    expect(receiptSpy).toHaveBeenCalledTimes(1)
    expect(receiptSpy).toHaveBeenCalledWith(r.json.data.id, ORG_B)
    expect(w.db.rows('payments', { id: r.json.data.id })[0].org_id).toBe(ORG_B)
  })

  it('un contrato de otra org tampoco dispara el comprobante de WhatsApp', async () => {
    const w = ctx.w
    const key = await w.key({ scopes: ['payments:write'] })
    w.policy(ORG_A, 'alicia-ops', autoPolicy)
    await call(route.POST, { method: 'POST', path: '/payments', key, body: { contract_id: ids.contractB1, amount: 100 } })
    expect(receiptSpy).not.toHaveBeenCalled()
  })

  it('defaults: paid_date/due_date = hoy, method transfer y nota con el agente', async () => {
    const w = ctx.w
    const key = await w.key({ scopes: ['payments:write'] })
    w.policy(ORG_A, 'alicia-ops', autoPolicy)
    const r = await call(route.POST, { method: 'POST', path: '/payments', key, body: { contract_id: ids.contractA1, amount: 10 } })
    const today = new Date().toISOString().split('T')[0]
    expect(w.db.rows('payments', { id: r.json.data.id })[0]).toMatchObject({
      method: 'transfer', due_date: today, paid_date: today, notes: 'Registrado vía agente alicia-ops',
    })
  })

  it('la respuesta cacheada (misma llave) NO reenvía el comprobante', async () => {
    const w = ctx.w
    const key = await w.key({ scopes: ['payments:write'] })
    w.policy(ORG_A, 'alicia-ops', autoPolicy)
    const body = { contract_id: ids.contractA1, amount: 10 }
    await call(route.POST, { method: 'POST', path: '/payments', key, body, idempotencyKey: 'rcpt' })
    await call(route.POST, { method: 'POST', path: '/payments', key, body, idempotencyKey: 'rcpt' })
    expect(receiptSpy).toHaveBeenCalledTimes(1)
  })

  // Observación (no se afirma como bug: puede ser intencional). El camino directo
  // envía comprobante (payments/route.ts:122) pero el dispatcher de aprobaciones no
  // (dispatcher.ts, case 'payment.record'): un pago aprobado no manda recibo.
  it.todo('payment.record concedido vía approval también envía el comprobante (hoy solo el camino directo lo envía)')
})
