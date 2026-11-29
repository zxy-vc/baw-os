import type { createServiceClient } from '@/lib/supabase'
import { availabilityPeriods, CONTRACT_VISIBLE_STATUSES, findAvailability } from '@/lib/calendar-occupancy'

type DB = ReturnType<typeof createServiceClient>
const PAGE_SIZE = 500
const contractStatuses = CONTRACT_VISIBLE_STATUSES.filter((status) => status !== 'pending')

async function readPages<T extends { id: string }>(read: (cursor: string | null) => PromiseLike<{
  data: T[] | null
  error: unknown
}>): Promise<T[]> {
  const rows: T[] = []
  let cursor: string | null = null
  for (;;) {
    const { data, error } = await read(cursor)
    if (error || !data) throw new Error('No se pudo consultar la ocupación')
    rows.push(...data)
    if (data.length < PAGE_SIZE) return rows
    cursor = data[data.length - 1].id
  }
}

type PageQuery<T> = {
  gt: (column: string, value: string) => T
  range: (from: number, to: number) => T
  order: (column: string) => T
}

function page<T extends PageQuery<T>>(query: T, cursor: string | null): T {
  return (cursor === null ? query : query.gt('id', cursor)).order('id').range(0, PAGE_SIZE - 1)
}

export async function getUnitAvailability(db: DB, orgId: string, unitId: string, from: string, to: string) {
  const { data: unit, error } = await db.from('units').select('id')
    .eq('org_id', orgId).eq('id', unitId).is('archived_at', null).maybeSingle()
  if (error) throw new Error('No se pudo consultar la unidad')
  if (!unit) return null

  const now = Date.now()
  const [contracts, reservations, blocks, holds] = await Promise.all([
    readPages((cursor) => page(db.from('contracts').select('id, start_date, end_date, status')
      .eq('org_id', orgId).eq('unit_id', unitId).is('archived_at', null)
      .in('status', contractStatuses)
      .or(`end_date.is.null,end_date.gte.${from},status.eq.en_renovacion`), cursor)),
    readPages((cursor) => page(db.from('reservations').select('id, check_in, check_out, status, hold_expires_at')
      .eq('organization_id', orgId).eq('unit_id', unitId).gt('check_out', from), cursor)),
    readPages((cursor) => page(db.from('unit_blocks').select('id, start_date, end_date')
      .eq('org_id', orgId).eq('unit_id', unitId).gte('end_date', from), cursor)),
    // reservation_holds no tiene org_id en el esquema inicial. La unidad ya
    // fue verificada arriba con la org de la credencial.
    readPages((cursor) => page(db.from('reservation_holds').select('id, from_date, to_date, expires_at')
      .eq('unit_id', unit.id).gt('expires_at', new Date(now).toISOString()).gt('to_date', from), cursor)),
  ])
  return findAvailability(availabilityPeriods({ contracts, reservations, blocks, holds, now }), from, to)
}
