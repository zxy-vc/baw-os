// Contrato de /api/v1/messages (POST messages:send → message.send_to_tenant).
// v1 NO entrega mensajes: registra la intención y la audita (entrega real = fase 5).
// Por eso no hay tabla de entidad: el efecto verificable es agent_actions/agent_approvals.
import { describe, it, expect, vi } from 'vitest'

vi.mock('@/lib/supabase', async () => (await import('./harness')).supabaseMock)

import * as route from '@/app/api/v1/messages/route'
import { call, ORG_A } from './harness'
import { useWorld, describeWrite } from './contract'

const ctx = useWorld()
const autoPolicy = { autonomy_level: 2, per_action: { 'message.send_to_tenant': 'AUTO' } }
const valid = () => ({ channel: 'whatsapp', to: '+525555550001', body: 'Hola, tu pago vence el 5.', audience: 'tenant' })

describe('POST /v1/messages', () => {
  describeWrite(ctx, {
    route: route.POST,
    path: '/messages',
    scope: 'messages:send',
    wrongScope: 'incidents:write',
    actionType: 'message.send_to_tenant',
    endpoint: '/v1/messages',
    entityType: 'message',
    body: valid,
    altBody: () => ({ ...valid(), body: 'Otro texto distinto' }),
    invalidBodies: [
      { name: 'sin channel', body: { to: 'x', body: 'y' } },
      { name: 'sin to', body: { channel: 'email', body: 'y' } },
      { name: 'to vacío', body: { channel: 'email', to: '', body: 'y' } },
      { name: 'sin body', body: { channel: 'email', to: 'x' } },
      { name: 'body en blanco', body: { channel: 'email', to: 'x', body: '   ' } },
    ],
    defaultAtL2: 'REQUIRE_APPROVAL',
    autoPolicy,
    checkCreated: (_row, _body, data) => {
      expect(data).toMatchObject({ channel: 'whatsapp', to: '+525555550001', audience: 'tenant', delivery_status: 'queued', subject: null })
      expect(typeof data.id).toBe('string')
      expect(typeof data.queued_at).toBe('string')
    },
  })

  it('AUTO: la acción auditada queda ligada al mensaje (entity_type=message, entity_id=id devuelto) y el preview se trunca a 120', async () => {
    const w = ctx.w
    const key = await w.key({ scopes: ['messages:send'] })
    w.policy(ORG_A, 'alicia-ops', autoPolicy)
    const r = await call(route.POST, { method: 'POST', path: '/messages', key, body: { ...valid(), body: 'x'.repeat(500) } })
    expect(r.status).toBe(200)
    expect(r.json.data.preview).toHaveLength(120)
    const action = w.db.rows('agent_actions').at(-1)!
    expect(action).toMatchObject({ entity_type: 'message', entity_id: r.json.data.id, action_type: 'message.send_to_tenant' })
    // el texto completo queda en el payload auditado
    expect((action.payload as { body: string }).body).toHaveLength(500)
  })

  it('AUTO con context: el audit usa el entity del contexto', async () => {
    const w = ctx.w
    const key = await w.key({ scopes: ['messages:send'] })
    w.policy(ORG_A, 'alicia-ops', autoPolicy)
    const r = await call(route.POST, {
      method: 'POST', path: '/messages', key,
      body: { ...valid(), context: { entity_type: 'payment', entity_id: 'p-1' } },
    })
    expect(r.status).toBe(200)
    expect(w.db.rows('agent_actions').at(-1)).toMatchObject({ entity_type: 'payment', entity_id: 'p-1' })
  })

  it('audience=internal con acción AUTO se audita como message.send_internal', async () => {
    const w = ctx.w
    const key = await w.key({ scopes: ['messages:send'] })
    w.policy(ORG_A, 'alicia-ops', autoPolicy)
    const r = await call(route.POST, { method: 'POST', path: '/messages', key, body: { ...valid(), audience: 'internal', to: 'hugo-cos' } })
    expect(r.status).toBe(200)
    expect(w.db.rows('agent_actions').at(-1)).toMatchObject({ action_type: 'message.send_internal' })
  })

  it('audience desconocida se trata como tenant (la más restrictiva)', async () => {
    const w = ctx.w
    const key = await w.key({ scopes: ['messages:send'] })
    const r = await call(route.POST, { method: 'POST', path: '/messages', key, body: { ...valid(), audience: 'todos' } })
    expect(r.status).toBe(202)
    expect(w.db.rows('agent_approvals', { id: r.json.data.approval_id })[0].payload).toMatchObject({ audience: 'tenant' })
  })

  // Observación (no se afirma como bug): el comentario de route.ts:25-32 dice que los
  // mensajes internos se degradan a message.send_internal (LOG en el clasificador), pero
  // el clasificador siempre evalúa 'message.send_to_tenant': un mensaje interno también
  // queda en REQUIRE_APPROVAL por defecto. Pendiente de decisión de producto.
  it.todo('audience=internal se clasifica como message.send_internal (LOG) en vez de pedir aprobación')
})
