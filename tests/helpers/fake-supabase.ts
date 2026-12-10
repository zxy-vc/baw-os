// Supabase en memoria para tests de org scoping, disponibilidad e idempotencia.
// No resuelve embeds (`x:tabla(...)`): pedir uno lanza, porque con service-role
// un join no filtra los hijos por org — cada salto debe ser su propia query.
export type Row = Record<string, unknown>

function matchesColumn(row: Row, key: string, expected: unknown) {
  if (key === 'result->>claim') return (row.result as Row | null)?.claim === expected
  return row[key] === expected
}

// `unique` (opcional): una clave única (compuesta) por tabla, p.ej.
// { idempotency_keys: ['org_id', 'agent_id', 'idempotency_key'] }. Un insert
// (no upsert) con los mismos valores falla con error 23505 y no inserta.
// `evalRange` (opcional): gt/gte/lt/lte filtran de verdad (comparación directa,
// sirve para timestamps ISO). Sin esta opción solo se evalúan gt y lte para cadenas.
export function makeFakeSupabase(
  tables: Record<string, Row[]>,
  opts: { unique?: Record<string, string[]>; evalRange?: boolean } = {}
) {
  function from(table: string) {
    const state = {
      op: 'select' as 'select' | 'insert' | 'update' | 'delete',
      filters: [] as [string, unknown][],
      inFilters: [] as [string, unknown[]][],
      isFilters: [] as [string, unknown][],
      rangeFilters: [] as [string, 'gt' | 'gte' | 'lt' | 'lte', unknown][],
      payload: null as Row | null,
      single: null as null | 'single' | 'maybeSingle',
      countOnly: false,
      // PostgREST solo devuelve filas de un insert/update/delete si se encadena
      // .select() (Prefer: return=representation); sin él, data es null.
      returning: false,
      upsert: false,
      ignoreDuplicatesOn: [] as string[],
      range: null as [number, number] | null,
      alternatives: [] as Array<Array<(row: Row) => boolean>>,
    }
    const exec = () => {
      const all = tables[table] ?? []
      let rows = all.filter(
        (r) =>
          state.filters.every(([k, v]) => matchesColumn(r, k, v)) &&
          state.inFilters.every(([k, vs]) => vs.includes(r[k])) &&
          state.isFilters.every(([k, v]) => r[k] === v) &&
          state.alternatives.every((clauses) => clauses.some((matches) => matches(r))) &&
          state.rangeFilters.every(([k, op, v]) => {
            const a = r[k] as string | number
            if (!opts.evalRange && typeof a !== 'string') return false
            const b = v as string | number
            return op === 'gt' ? a > b : op === 'gte' ? a >= b : op === 'lt' ? a < b : a <= b
          })
      )
      if (state.op === 'insert') {
        const cols = opts.unique?.[table]
        const dup =
          !state.upsert &&
          cols &&
          all.some((r) => cols.every((c) => state.payload?.[c] != null && r[c] === state.payload?.[c]))
        if (dup) return { data: null, error: { code: '23505', message: `duplicate key value (${cols.join(', ')})` } }
        const now = Date.now()
        const defaults = table === 'agent_approvals' ? {
          status: 'pending', requested_at: new Date(now).toISOString(),
          expires_at: new Date(now + 86_400_000).toISOString(),
          resolved_by: null, resolved_at: null, result: null,
        } : {}
        const row: Row = { id: `new-${table}`, ...defaults, ...state.payload }
        if (table === 'agent_approvals' && state.payload?.id && all.some((r) => r.id === row.id)) {
          return { data: null, error: { code: '23505' } }
        }
        if (state.ignoreDuplicatesOn.length && all.some((r) => state.ignoreDuplicatesOn.every((k) => r[k] === row[k]))) {
          return { data: null, error: null }
        }
        tables[table] = [...all, row]
        rows = [row]
      }
      if (state.op === 'update') rows.forEach((r) => Object.assign(r, state.payload))
      if (state.op === 'delete') tables[table] = all.filter((r) => !rows.includes(r))
      if (state.countOnly) return { data: null, count: rows.length, error: null }
      if (state.op !== 'select' && !state.returning) return { data: null, error: null }
      const count = rows.length
      if (state.range) rows = rows.slice(state.range[0], state.range[1] + 1)
      if (state.single === 'single') {
        return rows.length
          ? { data: rows[0], error: null }
          : { data: null, error: { message: 'not found' } }
      }
      if (state.single === 'maybeSingle') return { data: rows[0] ?? null, error: null }
      // `count` acompaña a las filas para select('*', { count: 'exact' }) sin head.
      return { data: rows, count, error: null }
    }
    const range = (k: string, op: 'gt' | 'gte' | 'lt' | 'lte', v: unknown) => {
      if (opts.evalRange || op === 'gt' || op === 'lte') state.rangeFilters.push([k, op, v])
      return b
    }
    const b = {
      select: (cols?: string, opts?: { count?: string; head?: boolean }) => {
        if (cols?.includes('(')) throw new Error(`fake supabase: embed no soportado en ${table}: ${cols}`)
        if (opts?.head) state.countOnly = true
        if (state.op !== 'select') state.returning = true
        return b
      },
      eq: (k: string, v: unknown) => {
        state.filters.push([k, v])
        return b
      },
      in: (k: string, vs: unknown[]) => {
        state.inFilters.push([k, vs])
        return b
      },
      // .is(col, null): estricto, la fila debe traer la columna en null. Una
      // columna ausente NO cuenta como NULL (así un nombre mal escrito no pasa).
      is: (k: string, v: unknown) => {
        state.isFilters.push([k, v])
        return b
      },
      match: (filters: Row) => {
        state.filters.push(...Object.entries(filters))
        return b
      },
      order: () => b,
      gt: (k: string, v: unknown) => range(k, 'gt', v),
      gte: (k: string, v: unknown) => range(k, 'gte', v),
      lt: (k: string, v: unknown) => range(k, 'lt', v),
      lte: (k: string, v: unknown) => range(k, 'lte', v),
      limit: () => b,
      range: (start: number, end: number) => {
        state.range = [start, end]
        return b
      },
      or: (expression: string) => {
        // Las consultas legacy de contactos solo comprueban el aislamiento por org.
        if (table === 'contacts' || table === 'reservations' && expression.startsWith('guest_name.in.')) return b
        const clauses = expression.split(',').map((clause) => {
          const [field, operator, value] = clause.split('.')
          if (operator === 'is' && value === 'null') return (row: Row) => row[field] === null
          if (operator === 'eq') return (row: Row) => row[field] === value
          if (operator === 'gte') return (row: Row) => typeof row[field] === 'string' && row[field] >= value
          throw new Error(`fake supabase: filtro OR no soportado en ${table}: ${clause}`)
        })
        state.alternatives.push(clauses)
        return b
      },
      insert: (p: Row) => {
        state.op = 'insert'
        state.payload = p
        return b
      },
      // Basta para los usos actuales (cache de idempotencia): se comporta como insert.
      upsert: (p: Row, opts?: { onConflict?: string; ignoreDuplicates?: boolean }) => {
        if (opts?.ignoreDuplicates) state.ignoreDuplicatesOn = opts.onConflict?.split(',') ?? []
        state.op = 'insert'
        state.upsert = true
        state.payload = p
        return b
      },
      update: (p: Row) => {
        state.op = 'update'
        state.payload = p
        return b
      },
      delete: () => {
        state.op = 'delete'
        return b
      },
      single: () => {
        state.single = 'single'
        return b
      },
      maybeSingle: () => {
        state.single = 'maybeSingle'
        return b
      },
      then: (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) =>
        Promise.resolve(exec()).then(res, rej),
    }
    return b
  }
  // RPCs fire-and-forget (p.ej. touch_agent_credential): no-op.
  const rpc = async () => ({ data: null, error: null })
  return { from, rpc }
}
