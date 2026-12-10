// BaW OS — Hijos de una lista, leídos DENTRO de la org (BAW-2, issue #72)
//
// Con service-role un embed de PostgREST (`contracts(*, unit:units(*))`) solo
// filtra la tabla raíz: las FKs son por id, no por (org_id, id), así que una fila
// propia puede traer colgado un hijo de otra org. Aquí cada salto es su propia
// query con el filtro de org. Un hijo que no está en la org se entrega como
// `null`; nunca se devuelven datos ajenos. Para una sola fila con rechazo de la
// cadena completa ver `loadContractInOrg` (src/lib/org-scoped-contract.ts).
//
// En las escrituras los hijos se leen ANTES de escribir (`prepareEmbeds`): tras
// un insert/update confirmado no queda ninguna lectura que pueda fallar.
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
        .select(columnsWithId(embed.columns))
        .in('id', ids.slice(i, i + IN_CHUNK))
        .eq(embed.orgColumn ?? 'org_id', orgId)
      if (error) throw new Error(error.message)
      found = found.concat((data ?? []) as unknown as Row[])
    }
    if (embed.nested?.length) found = await attachInOrg(db, orgId, found, embed.nested)
    // Se empareja por el UUID canónico: la base devuelve el id en su forma
    // canónica aunque la FK haya llegado en mayúsculas, sin guiones o entre
    // llaves (todas son entradas válidas para una columna uuid).
    const children = new Map<string, Row>(found.map((c) => [refKey(String(c.id)), c]))
    out = out.map((row) => {
      const id = row[embed.fk]
      return { ...row, [embed.as]: (typeof id === 'string' && children.get(refKey(id))) || null }
    })
  }
  return out as T[]
}

// Clave de emparejamiento de un id: si es un UUID (con o sin guiones, con o sin
// llaves, en cualquier caja) sus 32 dígitos hex en minúsculas; si no, el texto
// en minúsculas.
function refKey(id: string): string {
  const hex = id.trim().toLowerCase().replace(/^\{(.*)\}$/, '$1').replace(/-/g, '')
  return /^[0-9a-f]{32}$/.test(hex) ? hex : id.toLowerCase()
}

// El hijo se empareja por `id`: la proyección siempre lo incluye.
function columnsWithId(columns?: string): string {
  if (!columns) return '*'
  const list = columns.split(',').map((c) => c.trim())
  return list.includes('*') || list.includes('id') ? columns : `id, ${columns}`
}

/**
 * Lee los hijos ANTES de escribir y devuelve una función que los cuelga en la
 * fila ya escrita, sin más queries. Así una escritura confirmada nunca termina
 * en 500 por una lectura posterior (el caller reintentaría y duplicaría, p.ej.
 * un pago). `source` son los valores que se van a guardar (o la fila existente
 * más los cambios): de ahí salen los ids de los hijos.
 */
export async function prepareEmbeds(
  db: DB,
  orgId: string,
  source: Row,
  embeds: OrgEmbed[],
): Promise<<T extends Row>(row: T) => T> {
  const [hydrated] = await attachInOrg(db, orgId, [source], embeds)
  const children: Row = {}
  for (const embed of embeds) children[embed.as] = hydrated[embed.as] ?? null
  return (row) => ({ ...row, ...children })
}

/** aplicación → unidad, con las columnas que devolvía su embed (#194). */
export const APPLICATION_UNIT_EMBED: OrgEmbed[] = [
  { as: 'unit', fk: 'unit_id', table: 'units', columns: 'id, number, floor, type' },
]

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
