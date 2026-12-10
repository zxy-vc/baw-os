// Supabase en memoria para los tests de contrato v1 (BAW-9).
//
// Por qué no usamos tests/helpers/fake-supabase.ts: ese helper ignora order,
// limit y los filtros de rango, asigna el mismo id a toda fila insertada y no
// proyecta columnas. Con eso un endpoint puede "pasar" devolviendo filas de más,
// columnas que no pidió o sin paginar. Este doble, en cambio:
//   - aplica de verdad eq / neq / in / is / lt / lte / gt / gte, order (multi-columna),
//     limit y range;
//   - proyecta SOLO las columnas pedidas en select();
//   - asigna id y created_at únicos y monótonos al insertar;
//   - rechaza columnas inexistentes (código 42703, como Postgres) en las tablas
//     cuyo esquema está versionado en supabase/migrations — así un select con
//     columnas "fantasma" (el bug de reservations.org_id) falla aquí;
//   - emula restricciones UNIQUE (23505), upsert con onConflict, y maybeSingle
//     con más de una fila (PGRST116);
//   - registra cada escritura para poder afirmar "esto NO se ejecutó".
// Nada sale a la red.
import fs from 'node:fs'
import path from 'node:path'

export type Row = Record<string, unknown>
export type Tables = Record<string, Row[]>

export interface WriteLog {
  table: string
  op: 'insert' | 'update' | 'delete' | 'upsert'
  row: Row
}

export interface FakeDbOptions {
  /** UNIQUE (cols) por tabla; el insert que choque devuelve 23505. */
  unique?: Record<string, string[][]>
  /** Columnas NOT NULL por tabla: un insert que las omita/nulee devuelve 23502 (como Postgres). */
  notNull?: Record<string, string[]>
  /** Valores permitidos por columna (ENUM / CHECK IN): un insert/update fuera de la lista → 23514. */
  enums?: Record<string, Record<string, string[]>>
  /**
   * Columnas de tipo UUID por tabla: un eq/in con un valor que no es UUID devuelve 22P02
   * ("invalid input syntax for type uuid"), como Postgres.
   */
  uuidCols?: Record<string, string[]>
  /** Hace fallar cualquier lectura (select) a estas tablas, como un error de PostgREST. */
  failReads?: Set<string>
  /** Defaults por tabla (además de id / created_at). */
  defaults?: Record<string, () => Row>
  /** Hace fallar cualquier escritura a estas tablas. */
  failWrites?: Set<string>
  /** Activa/desactiva la validación de columnas contra las migraciones. */
  strictColumns?: boolean
  /**
   * Gancho previo a ejecutar cada consulta (como el round-trip a la BD). Permite montar
   * carreras DETERMINISTAS: p. ej. una barrera que retiene dos requests concurrentes en
   * su SELECT hasta que ambas llegan (check-then-act). No usar temporizadores: serían flaky.
   */
  beforeExec?: (table: string, op: 'select' | 'insert' | 'update' | 'delete' | 'upsert') => Promise<void> | void
}

// ── esquema desde supabase/migrations ───────────────────────────────────────
// Solo cubre tablas con CREATE TABLE versionado (las tablas base units,
// contracts, occupants y payments se crearon fuera de las migraciones: sin
// esquema conocido no se valida su lista de columnas).

let schemaCache: Map<string, Set<string>> | null = null

function splitTopLevel(body: string): string[] {
  const parts: string[] = []
  let depth = 0
  let cur = ''
  for (const ch of body) {
    if (ch === '(') depth++
    if (ch === ')') depth--
    if (ch === ',' && depth === 0) {
      parts.push(cur)
      cur = ''
    } else cur += ch
  }
  if (cur.trim()) parts.push(cur)
  return parts
}

const CONSTRAINT_START = /^(primary|unique|check|constraint|foreign|exclude|like)\b/i

export function loadSchema(): Map<string, Set<string>> {
  if (schemaCache) return schemaCache
  const dir = path.resolve(__dirname, '../../supabase/migrations')
  // supabase/ci/bootstrap.sql reconstruye las tablas base (units, contracts, occupants, payments…)
  // que nacieron fuera de las migraciones; las migraciones posteriores la alteran.
  const bootstrap = path.resolve(__dirname, '../../supabase/ci/bootstrap.sql')
  const files = [bootstrap, ...fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort().map((f) => path.join(dir, f))]
  const schema = new Map<string, Set<string>>()
  const ident = '"?([a-z_][a-z0-9_]*)"?'

  for (const file of files) {
    const sql = fs
      .readFileSync(file, 'utf8')
      .replace(/--[^\n]*/g, '')
      .replace(/\/\*[\s\S]*?\*\//g, '')

    // CREATE TABLE [IF NOT EXISTS] [public.]name ( ... );
    const createRe = new RegExp(
      `create\\s+table\\s+(?:if\\s+not\\s+exists\\s+)?(?:public\\.)?${ident}\\s*\\(`,
      'gi'
    )
    let m: RegExpExecArray | null
    while ((m = createRe.exec(sql))) {
      const table = m[1].toLowerCase()
      let depth = 1
      let i = createRe.lastIndex
      const start = i
      while (i < sql.length && depth > 0) {
        if (sql[i] === '(') depth++
        if (sql[i] === ')') depth--
        i++
      }
      const body = sql.slice(start, i - 1)
      const cols = schema.get(table) ?? new Set<string>()
      for (const part of splitTopLevel(body)) {
        const t = part.trim()
        if (!t || CONSTRAINT_START.test(t)) continue
        const name = t.match(new RegExp(`^${ident}`, 'i'))
        if (name) cols.add(name[1].toLowerCase())
      }
      schema.set(table, cols)
    }

    // ALTER TABLE ... ADD COLUMN / DROP COLUMN / RENAME COLUMN
    const alterRe = new RegExp(
      `alter\\s+table\\s+(?:if\\s+exists\\s+)?(?:only\\s+)?(?:public\\.)?${ident}\\b([^;]*);`,
      'gi'
    )
    while ((m = alterRe.exec(sql))) {
      const table = m[1].toLowerCase()
      const cols = schema.get(table)
      if (!cols) continue // tabla sin CREATE versionado: no la modelamos
      const rest = m[2]
      for (const a of Array.from(rest.matchAll(new RegExp(`add\\s+column\\s+(?:if\\s+not\\s+exists\\s+)?${ident}`, 'gi')))) {
        cols.add(a[1].toLowerCase())
      }
      for (const d of Array.from(rest.matchAll(new RegExp(`drop\\s+column\\s+(?:if\\s+exists\\s+)?${ident}`, 'gi')))) {
        cols.delete(d[1].toLowerCase())
      }
      for (const r of Array.from(rest.matchAll(new RegExp(`rename\\s+column\\s+${ident}\\s+to\\s+${ident}`, 'gi')))) {
        cols.delete(r[1].toLowerCase())
        cols.add(r[2].toLowerCase())
      }
    }
  }
  schemaCache = schema
  return schema
}

// ── el doble ────────────────────────────────────────────────────────────────

type Filter = (r: Row) => boolean

function cmp(a: unknown, b: unknown): number {
  if (a === b) return 0
  if (a === null || a === undefined) return -1
  if (b === null || b === undefined) return 1
  return (a as string | number) < (b as string | number) ? -1 : 1
}

// PostgREST .or('a.lt.1,and(b.eq.2,c.lt.3)'): parser mínimo (eq/neq/lt/lte/gt/gte/is; and()/or() anidados).
function splitTop(s: string): string[] {
  const parts: string[] = []
  let depth = 0
  let cur = ''
  for (const ch of s) {
    if (ch === '(') depth++
    if (ch === ')') depth--
    if (ch === ',' && depth === 0) {
      parts.push(cur)
      cur = ''
    } else cur += ch
  }
  if (cur) parts.push(cur)
  return parts
}

function parseCond(s: string, cols: string[]): Filter {
  const grp = s.match(/^(and|or)\(([\s\S]*)\)$/)
  if (grp) {
    const subs = splitTop(grp[2]).map((p) => parseCond(p, cols))
    return grp[1] === 'and' ? (r) => subs.every((f) => f(r)) : (r) => subs.some((f) => f(r))
  }
  const [col, op, ...rest] = s.split('.')
  const val = rest.join('.')
  cols.push(col)
  const v = (r: Row) => (typeof r[col] === 'number' ? Number(val) : val)
  switch (op) {
    case 'eq': return (r) => r[col] === v(r)
    case 'neq': return (r) => r[col] !== v(r)
    case 'lt': return (r) => r[col] != null && cmp(r[col], v(r)) < 0
    case 'lte': return (r) => r[col] != null && cmp(r[col], v(r)) <= 0
    case 'gt': return (r) => r[col] != null && cmp(r[col], v(r)) > 0
    case 'gte': return (r) => r[col] != null && cmp(r[col], v(r)) >= 0
    case 'is': return (r) => (r[col] ?? null) === (val === 'null' ? null : val)
    default: throw new Error(`fake db: operador .or() no soportado: ${op}`)
  }
}

const T0 = Date.parse('2026-06-01T00:00:00.000Z')

export interface FakeDb {
  from: (table: string) => unknown
  rpc: (name: string, args?: unknown) => Promise<{ data: null; error: null }>
  tables: Tables
  writes: WriteLog[]
  /** Escrituras a las tablas dadas (o a todas), sin las de agent_credentials. */
  writesTo: (...tables: string[]) => WriteLog[]
  count: (table: string, where?: Row) => number
  rows: (table: string, where?: Row) => Row[]
  /** Cuántas lecturas fallaron por `failReads`, por tabla (prueba que el código SÍ intentó leer). */
  failedReads: Record<string, number>
}

export function makeFakeDb(tables: Tables, opts: FakeDbOptions = {}): FakeDb {
  const strict = opts.strictColumns !== false
  const schema = strict ? loadSchema() : new Map<string, Set<string>>()
  const writes: WriteLog[] = []
  const failedReads: Record<string, number> = {}
  let seq = 0

  const nextId = () => {
    seq++
    return `00000000-0000-4000-9000-${String(seq).padStart(12, '0')}`
  }
  const nextTs = () => new Date(T0 + seq * 1000).toISOString()

  const colError = (table: string, col: string) => ({
    data: null,
    error: { code: '42703', message: `column ${table}.${col} does not exist` },
  })

  function from(table: string) {
    const known = schema.get(table)
    const st = {
      op: 'select' as 'select' | 'insert' | 'update' | 'delete' | 'upsert',
      cols: null as string | null,
      head: false,
      wantCount: false,
      filters: [] as Filter[],
      filterCols: [] as string[],
      eqs: [] as { col: string; val: unknown }[],
      orders: [] as { col: string; asc: boolean }[],
      limit: null as number | null,
      range: null as [number, number] | null,
      payload: null as Row | Row[] | null,
      onConflict: null as string[] | null,
      single: null as null | 'single' | 'maybeSingle',
    }

    const project = (r: Row): Row => {
      if (st.cols === null || st.cols.trim() === '*') return { ...r }
      const out: Row = {}
      for (const c of st.cols.split(',').map((s) => s.trim())) out[c] = r[c] === undefined ? null : r[c]
      return out
    }

    const exec = (): { data: unknown; error: unknown; count?: number } => {
      // 1. columnas
      if (known) {
        const used = [...st.filterCols, ...st.orders.map((o) => o.col)]
        if (st.cols && st.cols.trim() !== '*') used.push(...st.cols.split(',').map((s) => s.trim()))
        const payloadRows = st.payload ? (Array.isArray(st.payload) ? st.payload : [st.payload]) : []
        for (const p of payloadRows) used.push(...Object.keys(p))
        for (const c of used) if (!known.has(c.toLowerCase())) return colError(table, c)
      }
      const uuidCols = opts.uuidCols?.[table]
      if (uuidCols) {
        const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
        for (const { col, val } of st.eqs) {
          if (uuidCols.includes(col) && !(typeof val === 'string' && UUID.test(val))) {
            return { data: null, error: { code: '22P02', message: `invalid input syntax for type uuid: "${String(val)}"` } }
          }
        }
      }
      if (st.cols && /[()]/.test(st.cols)) {
        return { data: null, error: { message: `fake db: embed no soportado en ${table}: ${st.cols}` } }
      }

      if (st.op === 'select' && opts.failReads?.has(table)) {
        failedReads[table] = (failedReads[table] ?? 0) + 1
        return { data: null, error: { code: 'XX000', message: `read of ${table} failed` } }
      }

      const allowed = opts.enums?.[table]
      if (allowed && st.payload && (st.op === 'insert' || st.op === 'upsert' || st.op === 'update')) {
        for (const p of Array.isArray(st.payload) ? st.payload : [st.payload]) {
          for (const [c, vals] of Object.entries(allowed)) {
            if (p[c] !== undefined && p[c] !== null && !vals.includes(p[c] as string)) {
              return { data: null, error: { code: '23514', message: `invalid value "${String(p[c])}" for ${table}.${c} (allowed: ${vals.join(', ')})` } }
            }
          }
        }
      }

      const all = tables[table] ?? (tables[table] = [])
      let rows: Row[]

      if (st.op === 'insert' || st.op === 'upsert') {
        if (opts.failWrites?.has(table)) return { data: null, error: { message: `write to ${table} failed` } }
        const list = Array.isArray(st.payload) ? st.payload : [st.payload as Row]
        rows = []
        for (const p of list) {
          if (st.op === 'upsert' && st.onConflict) {
            // Postgres exige un índice UNIQUE exactamente sobre las columnas de onConflict (42P10).
            const hasIndex = (opts.unique?.[table] ?? []).some(
              (u) => u.length === st.onConflict!.length && u.every((c) => st.onConflict!.includes(c))
            )
            if (!hasIndex) {
              return {
                data: null,
                error: { code: '42P10', message: `there is no unique constraint matching the ON CONFLICT specification on ${table}` },
              }
            }
            const existing = all.find((r) => st.onConflict!.every((c) => r[c] === p[c]))
            if (existing) {
              Object.assign(existing, p)
              writes.push({ table, op: 'upsert', row: { ...existing } })
              rows.push(existing)
              continue
            }
          }
          const row: Row = { id: nextId(), created_at: nextTs(), ...(opts.defaults?.[table]?.() ?? {}), ...p }
          for (const c of opts.notNull?.[table] ?? []) {
            if (row[c] === undefined || row[c] === null) {
              return { data: null, error: { code: '23502', message: `null value in column "${c}" of relation "${table}" violates not-null constraint` } }
            }
          }
          for (const uniq of opts.unique?.[table] ?? []) {
            if (all.some((r) => uniq.every((c) => r[c] === row[c]))) {
              return {
                data: null,
                error: { code: '23505', message: `duplicate key value violates unique constraint on ${table}(${uniq.join(',')})` },
              }
            }
          }
          all.push(row)
          writes.push({ table, op: st.op === 'upsert' ? 'upsert' : 'insert', row: { ...row } })
          rows.push(row)
        }
      } else {
        rows = all.filter((r) => st.filters.every((f) => f(r)))
        if (st.op === 'update') {
          if (opts.failWrites?.has(table)) return { data: null, error: { message: `write to ${table} failed` } }
          for (const r of rows) {
            Object.assign(r, st.payload)
            writes.push({ table, op: 'update', row: { ...r } })
          }
        }
        if (st.op === 'delete') {
          if (opts.failWrites?.has(table)) return { data: null, error: { message: `write to ${table} failed` } }
          tables[table] = all.filter((r) => !rows.includes(r))
          for (const r of rows) writes.push({ table, op: 'delete', row: { ...r } })
        }
      }

      if (st.orders.length) {
        rows = [...rows].sort((a, b) => {
          for (const o of st.orders) {
            const c = cmp(a[o.col], b[o.col])
            if (c !== 0) return o.asc ? c : -c
          }
          return 0
        })
      }
      const total = rows.length
      if (st.range) rows = rows.slice(st.range[0], st.range[1] + 1)
      if (st.limit !== null) rows = rows.slice(0, st.limit)

      if (st.head) return { data: null, error: null, count: total }

      // Sin .select() tras una escritura PostgREST no devuelve filas.
      if (st.op !== 'select' && st.cols === null) return { data: null, error: null }

      const projected = rows.map(project)
      const count = st.wantCount ? total : undefined
      if (st.single === 'single') {
        if (projected.length !== 1) {
          return { data: null, error: { code: 'PGRST116', message: `expected 1 row, got ${projected.length}` } }
        }
        return { data: projected[0], error: null, count }
      }
      if (st.single === 'maybeSingle') {
        if (projected.length > 1) {
          return { data: null, error: { code: 'PGRST116', message: `expected 0..1 rows, got ${projected.length}` } }
        }
        return { data: projected[0] ?? null, error: null, count }
      }
      return { data: projected, error: null, count }
    }

    const addFilter = (col: string, f: Filter) => {
      st.filterCols.push(col)
      st.filters.push(f)
      return b
    }

    const b = {
      select: (cols?: string, o?: { count?: string; head?: boolean }) => {
        st.cols = cols ?? '*'
        if (o?.head) st.head = true
        if (o?.count) st.wantCount = true
        return b
      },
      eq: (c: string, v: unknown) => {
        st.eqs.push({ col: c, val: v })
        return addFilter(c, (r) => r[c] === v)
      },
      neq: (c: string, v: unknown) => addFilter(c, (r) => r[c] !== v),
      or: (expr: string) => {
        const cols: string[] = []
        const subs = splitTop(expr).map((p) => parseCond(p, cols))
        st.filterCols.push(...cols)
        st.filters.push((r) => subs.some((f) => f(r)))
        return b
      },
      in: (c: string, vs: unknown[]) => {
        for (const v of vs) st.eqs.push({ col: c, val: v })
        return addFilter(c, (r) => vs.includes(r[c]))
      },
      is: (c: string, v: unknown) => addFilter(c, (r) => (r[c] ?? null) === v),
      lt: (c: string, v: unknown) => addFilter(c, (r) => r[c] != null && cmp(r[c], v) < 0),
      lte: (c: string, v: unknown) => addFilter(c, (r) => r[c] != null && cmp(r[c], v) <= 0),
      gt: (c: string, v: unknown) => addFilter(c, (r) => r[c] != null && cmp(r[c], v) > 0),
      gte: (c: string, v: unknown) => addFilter(c, (r) => r[c] != null && cmp(r[c], v) >= 0),
      order: (c: string, o?: { ascending?: boolean }) => {
        st.orders.push({ col: c, asc: o?.ascending !== false })
        return b
      },
      limit: (n: number) => {
        st.limit = n
        return b
      },
      range: (from: number, to: number) => {
        st.range = [from, to]
        return b
      },
      insert: (p: Row | Row[]) => {
        st.op = 'insert'
        st.payload = p
        return b
      },
      upsert: (p: Row | Row[], o?: { onConflict?: string }) => {
        st.op = 'upsert'
        st.payload = p
        st.onConflict = o?.onConflict ? o.onConflict.split(',').map((s) => s.trim()) : null
        return b
      },
      update: (p: Row) => {
        st.op = 'update'
        st.payload = p
        return b
      },
      delete: () => {
        st.op = 'delete'
        return b
      },
      single: () => {
        st.single = 'single'
        return b
      },
      maybeSingle: () => {
        st.single = 'maybeSingle'
        return b
      },
      then: (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) =>
        (opts.beforeExec ? Promise.resolve(opts.beforeExec(table, st.op)).then(exec) : Promise.resolve(exec())).then(res, rej),
    }
    return b
  }

  const matches = (r: Row, where?: Row) => !where || Object.entries(where).every(([k, v]) => r[k] === v)
  return {
    from,
    // RPCs fire-and-forget (touch_agent_credential): no-op.
    rpc: async () => ({ data: null, error: null }),
    tables,
    writes,
    failedReads,
    writesTo: (...ts) => writes.filter((w) => w.table !== 'agent_credentials' && (ts.length === 0 || ts.includes(w.table))),
    count: (table, where) => (tables[table] ?? []).filter((r) => matches(r, where)).length,
    rows: (table, where) => (tables[table] ?? []).filter((r) => matches(r, where)),
  }
}
