// BaW OS — Gastos API
//
// BAW-2 (#72): GET y POST son de integración (API key + org explícita validada
// por request). El DELETE lo usan la página /gastos (sesión de un miembro) y las
// integraciones: con API key ya no cae a "la org más antigua"
// (`getOrgIdAsync()`), exige org explícita. El POST usa lista blanca de campos.
import { NextRequest } from 'next/server'
import { createServiceClient, apiError, apiOk } from '@/lib/api-auth'
import {
  requireIntegrationCaller,
  requireSessionOrIntegrationCaller,
  pickAllowedFields,
} from '@/lib/integration-auth'
import { findForeignRef } from '@/lib/agents/v1/org-refs'
import { EXPENSE_FIELDS } from '@/lib/legacy-fields'
import { logEvent } from '@/lib/webhooks'

export async function GET(request: NextRequest) {
  const caller = await requireIntegrationCaller(request)
  if (!caller.ok) return caller.response
  const { orgId } = caller

  const supabase = createServiceClient()
  const { searchParams } = new URL(request.url)

  const now = new Date()
  const year = parseInt(searchParams.get('year') || now.getFullYear().toString(), 10)
  const month = parseInt(searchParams.get('month') || (now.getMonth() + 1).toString(), 10)

  if (isNaN(year) || isNaN(month) || month < 1 || month > 12) {
    return apiError('Invalid year or month parameter')
  }

  const from = `${year}-${String(month).padStart(2, '0')}-01`
  // Day 0 of next month = last day of current month
  const lastDay = new Date(year, month, 0).getDate()
  const to = `${year}-${String(month).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`

  // D7 (ADR-022): la columna real es expense_date (20260401010000_expenses.sql);
  // este endpoint filtraba por una columna 'date' inexistente.
  const { data, error } = await supabase
    .from('expenses')
    .select('*')
    .eq('org_id', orgId)
    .gte('expense_date', from)
    .lte('expense_date', to)
    .order('expense_date', { ascending: false })

  if (error) return apiError(error.message, 500)
  return apiOk(data)
}

export async function POST(request: NextRequest) {
  const caller = await requireIntegrationCaller(request, { withBody: true })
  if (!caller.ok) return caller.response
  const { orgId } = caller

  const picked = pickAllowedFields(caller.body, EXPENSE_FIELDS)
  if (!picked.ok) return picked.response
  const values = picked.values

  const supabase = createServiceClient()
  const foreign = await findForeignRef(supabase, orgId, [
    { table: 'units', id: values.unit_id as string | undefined, field: 'unit_id' },
  ])
  if (foreign) return apiError(`${foreign} not found in this organization`, 404)

  const { data, error } = await supabase
    .from('expenses')
    .insert({ ...values, org_id: orgId })
    .select()
    .single()

  if (error) return apiError(error.message, 500)
  return apiOk(data)
}

export async function DELETE(request: NextRequest) {
  // Doble plano de auth: sesión de un miembro de la org (la página /gastos) o
  // API key + org explícita. En ambos casos el delete queda acotado a la org
  // del caller.
  const caller = await requireSessionOrIntegrationCaller(request)
  if (!caller.ok) return caller.response
  const { orgId } = caller

  const supabase = createServiceClient()
  const { searchParams } = new URL(request.url)

  const id = searchParams.get('id')
  if (!id) return apiError('id query param is required')

  const { data: deleted, error } = await supabase
    .from('expenses')
    .delete()
    .eq('id', id)
    .eq('org_id', orgId)
    .select('id')

  if (error) return apiError(error.message, 500)
  // Antes respondía "deleted" aunque el id no existiera o fuera de otra org.
  if (!deleted?.length) return apiError('Expense not found', 404)

  await logEvent('expense.deleted', { expense_id: id }, 'api', orgId)

  return apiOk({ deleted: id })
}
