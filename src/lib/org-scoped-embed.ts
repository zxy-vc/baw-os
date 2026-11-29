// BaW OS — Hijos de una lista, leídos DENTRO de la org (BAW-2, issue #72)
//
// Con service-role un embed de PostgREST (`contracts(*, unit:units(*))`) solo
// filtra la tabla raíz: las FKs son por id, no por (org_id, id), así que una fila
// propia puede traer colgado un hijo de otra org. Aquí cada salto es su propia
// query con el filtro de org. Un hijo que no está en la org se entrega como
// `null`; nunca se devuelven datos ajenos. Para una sola fila con rechazo de la
// cadena completa ver `loadContractInOrg` (src/lib/org-scoped-contract.ts).
import type { SupabaseClient } from '@supabase/supabase-js'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type DB = SupabaseClient<any, 'public', any>
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>

export interface OrgEmbed {
  /** Propiedad donde se cuelga el hijo (p.ej. 'unit'). */
  as: string
  /** Columna de la fila padre con el id del hijo (p.ej. 'unit_id'). */
  fk: string
  /** Tabla del hijo. */
  table: string
  /** Columnas del hijo; debe incluir `id`. Default '*'. */
  columns?: string
  /** Columna de org del hijo. Default 'org_id' (reservations usa organization_id). */
  orgColumn?: string
  /** Hijos del hijo, leídos con la misma regla. */
  nested?: OrgEmbed[]
}

// Tope de ids por query .in(): evita URLs de PostgREST demasiado largas.
const IN_CHUNK = 150

/**
 * Devuelve copias de `rows` con sus hijos colgados según `embeds`, leyendo cada
 * tabla hija con `.eq(orgColumn, orgId)`. No muta las filas de entrada. Lanza
 * si alguna lectura falla (no entrega listas a medio hidratar).
 */
export async function attachInOrg<T extends Row>(
  db: DB,
  orgId: string,
  rows: T[],
  embeds: OrgEmbed[],
): Promise<T[]> {
  let out: Row[] = rows.map((r) => ({ ...r }))
  if (out.length === 0) return out as T[]
  for (const embed of embeds) {
    const ids = Array.from(
      new Set(out.map((r) => r[embed.fk]).filter((v): v is string => typeof v === 'string' && !!v)),
    )
    let found: Row[] = []
    for (let i = 0; i < ids.length; i += IN_CHUNK) {
      const { data, error } = await db
        .from(embed.table)
        .select(embed.columns ?? '*')
        .in('id', ids.slice(i, i + IN_CHUNK))
        .eq(embed.orgColumn ?? 'org_id', orgId)
      if (error) throw new Error(error.message)
      found = found.concat((data ?? []) as unknown as Row[])
    }
    if (embed.nested?.length) found = await attachInOrg(db, orgId, found, embed.nested)
    const children = new Map<string, Row>(found.map((c) => [c.id as string, c]))
    out = out.map((row) => {
      const id = row[embed.fk]
      return { ...row, [embed.as]: (typeof id === 'string' && children.get(id)) || null }
    })
  }
  return out as T[]
}

/** contrato → unidad + ocupante (la forma que devolvían los embeds legacy). */
export const CONTRACT_EMBEDS: OrgEmbed[] = [
  { as: 'unit', fk: 'unit_id', table: 'units' },
  { as: 'occupant', fk: 'occupant_id', table: 'occupants' },
]

/** pago / cargo → contrato → unidad + ocupante. */
export const CONTRACT_CHAIN_EMBED: OrgEmbed = {
  as: 'contract',
  fk: 'contract_id',
  table: 'contracts',
  nested: CONTRACT_EMBEDS,
}
