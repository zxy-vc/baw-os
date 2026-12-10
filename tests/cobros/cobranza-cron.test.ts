import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { makeFakeSupabase, type Row } from '../helpers/fake-supabase'
import { GET } from '@/app/api/cron/cobranza/route'

const { createServiceClient, sendWhatsAppTemplate } = vi.hoisted(() => ({
  createServiceClient: vi.fn(),
  sendWhatsAppTemplate: vi.fn(async () => ({ ok: true })),
}))

vi.mock('@/lib/supabase', () => ({ createServiceClient }))
vi.mock('@/lib/api-auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api-auth')>()),
  createServiceClient,
}))
vi.mock('@/lib/whatsapp', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/whatsapp')>()),
  sendWhatsAppTemplate,
}))

const secret = 'cron-test-secret'
let tables: Record<string, Row[]>

function request(query = '', authorization?: string) {
  return new Request(`http://localhost/api/cron/cobranza${query}`, {
    headers: authorization ? { authorization } : {},
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-07-10T12:00:00Z'))
  vi.stubEnv('CRON_SECRET', secret)
  vi.stubEnv('WHATSAPP_ACCESS_TOKEN', 'test-token')
  vi.stubEnv('WHATSAPP_PHONE_NUMBER_ID', 'test-id')
  vi.stubEnv('WHATSAPP_TEMPLATE_MORA', 'test-mora')
  vi.stubEnv('WHATSAPP_TEMPLATE_RECORDATORIO', 'test-recordatorio')
  vi.stubGlobal('fetch', vi.fn(() => { throw new Error('Unexpected network request') }))

  const orgId = 'org-test'
  const payment = { org_id: orgId, amount: 1000, status: 'pending', confirmed_at: null }
  tables = {
    organizations: [{ id: orgId }],
    payments: [
      { ...payment, id: 'overdue', contract_id: 'contract-1', due_date: '2026-07-01' },
      { ...payment, id: 'upcoming', contract_id: 'contract-2', due_date: '2026-07-12' },
    ],
    contracts: [
      { id: 'contract-1', org_id: orgId, occupant_id: 'occupant-test' },
      { id: 'contract-2', org_id: orgId, occupant_id: 'occupant-test' },
    ],
    occupants: [{ id: 'occupant-test', name: 'Inquilino de prueba', phone: '15550100100' }],
    audit_log: [],
    whatsapp_notifications: [],
    webhook_events: [],
  }
  const db = makeFakeSupabase(tables)
  createServiceClient.mockReturnValue({
    ...db,
    from(table: string) {
      const query = db.from(table)
      // Todos los pagos de la prueba están pendientes, así que neq('status', 'paid') no excluye filas.
      return Object.assign(query, { is: query.eq, neq: () => query })
    },
  })
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

function expectRunRecords(sent: boolean) {
  expect(tables.payments).toHaveLength(2)
  expect(tables.payments[0]).toMatchObject({
    id: 'overdue',
    late_fee_amount: 50,
    late_fee_level: 'warning',
    late_fee_updated_at: '2026-07-10T12:00:00.000Z',
  })
  expect(tables.payments[1]).not.toHaveProperty('late_fee_amount')
  expect(tables.agent_runs).toMatchObject([{
    output: { late_fee_sync: { attempted: 1, updated: 1, failed: 0 }, sent_count: sent ? 2 : 0 },
  }])

  expect(tables.agent_actions).toHaveLength(3)
  expect(tables.agent_actions.find((row) => row.action_type === 'mora.sync_late_fees')).toMatchObject({
    status: 'ok', result: { updated: 1, failed: 0 },
  })
  for (const actionType of ['cobranza.notify', 'cobranza.reminder']) {
    expect(tables.agent_actions.filter((row) => row.action_type === actionType)).toMatchObject([{
      status: sent ? 'ok' : 'skipped',
      payload: { sent },
      result: { message: sent ? 'WhatsApp enviado' : 'dry-run: no enviado' },
    }])
  }
  expect(tables.whatsapp_notifications).toEqual([])
  expect(tables.webhook_events).toEqual([])
  expect(fetch).not.toHaveBeenCalled()
}

it.each([
  ['false', '', 'whatsapp_disabled'],
  ['false', '?dry_run=false', 'whatsapp_disabled'],
  [undefined, '?dry_run=false', 'whatsapp_disabled'],
  ['TRUE', '?dry_run=false', 'whatsapp_disabled'],
  ['true', '?dry_run=true', 'dry_run_requested'],
  ['true', '?dry_run=false&dry_run=true', 'dry_run_requested'],
  ['true', '?dry_run=', 'invalid_dry_run_parameter'],
])('simula con flag %s y query %s, y persiste mora', async (flag, query, reason) => {
  vi.stubEnv('COBRANZA_WHATSAPP_ENABLED', flag)
  const res = await GET(request(query, `Bearer ${secret}`))

  expect(res.status).toBe(200)
  expect(await res.json()).toMatchObject({
    dry_run: true,
    dry_run_reason: reason,
    runs: [{ status: 'succeeded' }],
  })
  expect(sendWhatsAppTemplate).not.toHaveBeenCalled()
  expectRunRecords(false)
  expect(tables.audit_log).toEqual([])
})

// Las dos acciones constan como skipped, pero el resumen actual suma 3 ok y 0 skipped.
it.fails('cuenta el aviso y el recordatorio omitidos como skipped en las métricas del run', async () => {
  vi.stubEnv('COBRANZA_WHATSAPP_ENABLED', 'false')
  await GET(request('', `Bearer ${secret}`))
  expect(tables.agent_runs[0].metrics).toMatchObject({ actions_ok: 1, actions_skipped: 2 })
})

it('usa el cliente simulado para aviso y recordatorio con el flag encendido y sin query', async () => {
  vi.stubEnv('COBRANZA_WHATSAPP_ENABLED', 'true')
  const res = await GET(request('', `Bearer ${secret}`))

  expect(res.status).toBe(200)
  expect(await res.json()).toMatchObject({
    dry_run: false,
    dry_run_reason: null,
    runs: [{ status: 'succeeded' }],
  })
  expect(sendWhatsAppTemplate).toHaveBeenCalledTimes(2)
  expect(sendWhatsAppTemplate).toHaveBeenCalledWith('15550100100', expect.objectContaining({ name: 'test-mora' }))
  expect(sendWhatsAppTemplate).toHaveBeenCalledWith('15550100100', expect.objectContaining({ name: 'test-recordatorio' }))
  expectRunRecords(true)
  expect(tables.audit_log.map((row) => row.action).sort()).toEqual([
    'cobranza.recordatorio_enviado',
    'mora.notificacion_enviada',
  ])
})

it('reporta simulación cuando el flag está encendido y faltan credenciales', async () => {
  vi.stubEnv('COBRANZA_WHATSAPP_ENABLED', 'true')
  vi.stubEnv('WHATSAPP_ACCESS_TOKEN', undefined)
  const res = await GET(request('', `Bearer ${secret}`))

  expect(res.status).toBe(200)
  expect(await res.json()).toMatchObject({ dry_run: true, dry_run_reason: 'whatsapp_not_configured' })
  expect(sendWhatsAppTemplate).not.toHaveBeenCalled()
})

it.each([
  [secret, undefined],
  [secret, 'Bearer invalid-secret'],
  [undefined, `Bearer ${secret}`],
])('rechaza el cron sin una credencial válida', async (configuredSecret, authorization) => {
  vi.stubEnv('CRON_SECRET', configuredSecret)
  const res = await GET(request('?dry_run=false', authorization))

  expect(res.status).toBe(401)
  expect(createServiceClient).not.toHaveBeenCalled()
  expect(sendWhatsAppTemplate).not.toHaveBeenCalled()
})
