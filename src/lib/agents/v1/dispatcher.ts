// BaW OS — Dispatcher de acciones aprobadas
// Cuando un humano hace POST /v1/approvals/:id/grant, no podemos re-llamar el
// handler HTTP original (no hay request, ni idempotency). En su lugar, el
// dispatcher conoce cómo ejecutar cada action_type a partir de su payload
// almacenado en agent_approvals.payload.
//
// Mantener este dispatcher en sync con los handlers de cada endpoint write.

import { createServiceClient } from '@/lib/supabase'
import { archiveEntity, ENTITY_TABLE, type LifecycleEntity } from '@/lib/lifecycle'
import { checkTaskEntity, findForeignRef } from './org-refs'
import { dispatchResourceAction } from './resource-approval'
import { cancelReservation, createReservation } from './reservation-writes'
import { assignIncident, resolveIncident, updateIncidentStatus } from './incident-writes'
import { assignTask, completeTask, updateTask } from './task-writes'
import { updateUnitMetadata, updateUnitPricing, updateUnitStatus } from './unit-writes'
import { updateContract } from './contract-writes'

export interface DispatchContext {
  approvalId: string
  orgId: string
  agentId: string
  actionType: string
  payload: Record<string, unknown>
  resolvedBy: string | null
  resolutionNote?: string
}

export interface DispatchResult {
  ok: boolean
  result?: Record<string, unknown>
  error?: string
  entityType?: string
  entityId?: string
  errorStatus?: number
  replayed?: boolean
}

function resourceAction(actionType: string) {
  switch (actionType) {
    case 'reservation.create':
      return createReservation
    case 'reservation.cancel':
      return cancelReservation

    case 'incident.update_status':
      return updateIncidentStatus
    case 'incident.assign':
      return assignIncident
    case 'incident.resolve':
      return resolveIncident

    case 'task.update':
      return updateTask
    case 'task.assign':
      return assignTask
    case 'task.complete':
      return completeTask

    case 'unit.update_metadata':
      return updateUnitMetadata
    case 'unit.update_status':
      return updateUnitStatus
    case 'unit.update_pricing':
      return updateUnitPricing

    case 'contract.update':
      return updateContract
  }
}

export function usesManagedApproval(actionType: string): boolean {
  return resourceAction(actionType) !== undefined
}

export async function dispatchApprovedAction(ctx: DispatchContext): Promise<DispatchResult> {
  const supabase = createServiceClient()
  const action = resourceAction(ctx.actionType)
  if (action) return dispatchResourceAction(supabase, ctx, action)

  switch (ctx.actionType) {
    case 'incident.create': {
      const p = ctx.payload as {
        unit_id?: string
        title: string
        description?: string
        priority?: string
        estimated_cost?: number
        reported_by?: string
      }
      const foreign = await findForeignRef(supabase, ctx.orgId, [
        { table: 'units', id: p.unit_id, field: 'unit_id' },
        { table: 'occupants', id: p.reported_by, field: 'reported_by' },
      ])
      if (foreign) return { ok: false, error: `${foreign} no pertenece a esta organización` }
      const { data, error } = await supabase
        .from('incidents')
        .insert({
          org_id: ctx.orgId,
          unit_id: p.unit_id ?? null,
          title: p.title,
          description: p.description ?? null,
          priority: p.priority ?? 'normal',
          estimated_cost: p.estimated_cost ?? null,
          // reported_by es uuid FK a occupants(id); para incidencias de un agente
          // va null (la autoría se registra en agent_actions/audit, no aquí).
          reported_by: p.reported_by ?? null,
          status: 'open',
        })
        .select('id')
        .single()
      if (error || !data) return { ok: false, error: error?.message || 'insert failed' }
      return { ok: true, result: { id: data.id }, entityType: 'incident', entityId: data.id as string }
    }

    case 'task.create': {
      const p = ctx.payload as {
        title: string
        description?: string
        assigned_to?: string
        entity_type?: string
        entity_id?: string
        due_date?: string
        priority?: string
      }
      const bad = await checkTaskEntity(supabase, ctx.orgId, p.entity_type, p.entity_id)
      if (bad) return { ok: false, error: bad }
      const { data, error } = await supabase
        .from('tasks')
        .insert({
          org_id: ctx.orgId,
          title: p.title,
          description: p.description ?? null,
          assigned_to: p.assigned_to ?? null,
          created_by: `agent:${ctx.agentId}`,
          entity_type: p.entity_type ?? null,
          entity_id: p.entity_id ?? null,
          due_date: p.due_date ?? null,
          priority: p.priority ?? 'normal',
          status: 'pending',
        })
        .select('id')
        .single()
      if (error || !data) return { ok: false, error: error?.message || 'insert failed' }
      return { ok: true, result: { id: data.id }, entityType: 'task', entityId: data.id as string }
    }

    case 'unit.create': {
      const p = ctx.payload as {
        number: string
        type?: string
        floor?: number
        status?: string
        area_m2?: number
        bedrooms?: number
        bathrooms?: number
        amenities?: string[]
        notes?: string
      }
      const { data, error } = await supabase
        .from('units')
        .insert({
          org_id: ctx.orgId,
          number: p.number,
          type: p.type ?? 'LTR',
          floor: p.floor ?? null,
          status: p.status ?? 'available',
          area_m2: p.area_m2 ?? null,
          bedrooms: p.bedrooms ?? null,
          bathrooms: p.bathrooms ?? null,
          amenities: p.amenities ?? null,
          notes: p.notes ?? null,
        })
        .select('id')
        .single()
      if (error || !data) return { ok: false, error: error?.message || 'insert failed' }
      return { ok: true, result: { id: data.id }, entityType: 'unit', entityId: data.id as string }
    }

    case 'payment.record': {
      const p = ctx.payload as {
        contract_id: string
        amount: number
        method?: string
        reference?: string
        paid_date?: string
        due_date?: string
        notes?: string
      }
      // BAW-2: mismo guard que POST /v1/payments — contrato de la org o nada.
      const { data: contract } = await supabase
        .from('contracts')
        .select('id')
        .eq('id', p.contract_id)
        .eq('org_id', ctx.orgId)
        .maybeSingle()
      if (!contract) return { ok: false, error: `contract ${p.contract_id} not found` }
      const today = new Date().toISOString().split('T')[0]
      const { data, error } = await supabase
        .from('payments')
        .insert({
          org_id: ctx.orgId,
          contract_id: p.contract_id,
          amount: p.amount,
          amount_paid: p.amount,
          due_date: p.due_date ?? today,
          paid_date: p.paid_date ?? today,
          status: 'paid',
          method: p.method ?? 'transfer',
          reference: p.reference ?? null,
          notes: p.notes ?? `Registrado vía agente ${ctx.agentId}`,
        })
        .select('id')
        .single()
      if (error || !data) return { ok: false, error: error?.message || 'insert failed' }
      return { ok: true, result: { id: data.id }, entityType: 'payment', entityId: data.id as string }
    }

    case 'occupant.create': {
      const p = ctx.payload as {
        name: string
        phone?: string
        email?: string
        type?: string
        notes?: string
        rfc?: string
        razon_social?: string
        regimen_fiscal?: string
        cp_fiscal?: string
        email_factura?: string
        requiere_factura?: boolean
      }
      const { data, error } = await supabase
        .from('occupants')
        .insert({
          org_id: ctx.orgId,
          name: p.name,
          phone: p.phone ?? null,
          email: p.email ?? null,
          type: p.type ?? 'both',
          notes: p.notes ?? null,
          rfc: p.rfc ?? null,
          razon_social: p.razon_social ?? null,
          regimen_fiscal: p.regimen_fiscal ?? null,
          cp_fiscal: p.cp_fiscal ?? null,
          email_factura: p.email_factura ?? null,
          requiere_factura: p.requiere_factura ?? false,
        })
        .select('id')
        .single()
      if (error || !data) return { ok: false, error: error?.message || 'insert failed' }
      return { ok: true, result: { id: data.id }, entityType: 'occupant', entityId: data.id as string }
    }

    case 'contract.create': {
      const p = ctx.payload as {
        unit_id: string
        occupant_id: string
        start_date: string
        end_date: string
        monthly_amount: number
        deposit_amount?: number
        payment_day?: number
        status?: string
      }
      const foreign = await findForeignRef(supabase, ctx.orgId, [
        { table: 'units', id: p.unit_id, field: 'unit_id' },
        { table: 'occupants', id: p.occupant_id, field: 'occupant_id' },
      ])
      if (foreign) return { ok: false, error: `${foreign} no pertenece a esta organización` }
      const { data, error } = await supabase
        .from('contracts')
        .insert({
          org_id: ctx.orgId,
          unit_id: p.unit_id,
          occupant_id: p.occupant_id,
          start_date: p.start_date,
          end_date: p.end_date,
          monthly_amount: p.monthly_amount,
          deposit_amount: p.deposit_amount ?? null,
          payment_day: p.payment_day ?? 5,
          status: p.status ?? 'active',
        })
        .select('id')
        .single()
      if (error || !data) return { ok: false, error: error?.message || 'insert failed' }
      return { ok: true, result: { id: data.id }, entityType: 'contract', entityId: data.id as string }
    }

    case 'message.send_to_tenant':
    case 'message.send_internal': {
      const p = ctx.payload as { channel: string; to: string; subject?: string; body: string }
      // Stub: registrar como queued. v2 hace delivery real.
      const messageId = crypto.randomUUID()
      return {
        ok: true,
        result: {
          message_id: messageId,
          channel: p.channel,
          to: p.to,
          delivery_status: 'queued',
          queued_at: new Date().toISOString(),
        },
        entityType: 'message',
        entityId: messageId,
      }
    }

    // Lifecycle — archivar (agentes pueden archivar con aprobación, nunca eliminar).
    case 'lifecycle.archive': {
      const p = ctx.payload as { entity?: LifecycleEntity; id?: string }
      if (!p.entity || !p.id || !(p.entity in ENTITY_TABLE)) {
        return { ok: false, error: 'payload inválido: entity/id requeridos' }
      }
      // Scoping por org: el agente solo archiva entidades de su propia org.
      const { data: row } = await supabase
        .from(ENTITY_TABLE[p.entity])
        .select('org_id')
        .eq('id', p.id)
        .maybeSingle()
      if (!row || (row as { org_id: string }).org_id !== ctx.orgId) {
        return { ok: false, error: 'entidad no encontrada en esta organización' }
      }
      try {
        await archiveEntity(supabase, p.entity, p.id)
      } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : 'archive failed' }
      }
      return { ok: true, result: { archived: p.id }, entityType: p.entity, entityId: p.id }
    }

    // Acciones que requieren aprobación pero deben ejecutarse mediante un runner
    // o un servicio externo: por ahora dejamos stubs explícitos.
    case 'payment.charge':
    case 'payment.refund':
    case 'cfdi.emit':
    case 'contract.sign':
    case 'contract.terminate': {
      return {
        ok: false,
        error: `Action '${ctx.actionType}' approval granted but executor not yet implemented (Fase 5)`,
      }
    }

    default:
      return {
        ok: false,
        error: `No dispatcher registered for action_type='${ctx.actionType}'`,
      }
  }
}
