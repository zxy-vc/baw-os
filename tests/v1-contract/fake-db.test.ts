// Auto-test del doble de Supabase: si el doble fuera complaciente, todos los contratos
// "pasarían" sin probar nada. Aquí se afirma que el doble se comporta como Postgres/PostgREST
// en lo que los tests de contrato necesitan.
import { describe, it, expect } from 'vitest'
import { makeFakeDb, loadSchema } from './fake-db'

const mk = (t: Record<string, Record<string, unknown>[]> = {}, o = {}) => makeFakeDb(t, o)
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const q = (db: ReturnType<typeof mk>, t: string): any => db.from(t)

describe('doble de Supabase', () => {
  it('el esquema se lee de las migraciones: reservations tiene organization_id y NO org_id', () => {
    const cols = loadSchema().get('reservations')!
    expect(cols.has('organization_id')).toBe(true)
    expect(cols.has('org_id')).toBe(false)
  })

  it('el esquema incluye columnas agregadas con ALTER TABLE ADD COLUMN', () => {
    const cols = loadSchema().get('agent_approvals')!
    for (const c of ['id', 'org_id', 'payload', 'status', 'requested_at', 'expires_at', 'resolution_note', 'result']) {
      expect(cols.has(c), c).toBe(true)
    }
  })

  it('rechaza columnas inexistentes en select / eq / order / insert (42703), como Postgres', async () => {
    const db = mk({ reservations: [{ id: '1', organization_id: 'a' }] })
    const sel = await q(db, 'reservations').select('id, org_id').eq('organization_id', 'a')
    expect(sel.error).toMatchObject({ code: '42703' })
    const flt = await q(db, 'reservations').select('id').eq('org_id', 'a')
    expect(flt.error).toMatchObject({ code: '42703' })
    const ord = await q(db, 'reservations').select('id').order('org_id')
    expect(ord.error).toMatchObject({ code: '42703' })
    const ins = await q(db, 'reservations').insert({ org_id: 'a' })
    expect(ins.error).toMatchObject({ code: '42703' })
    expect(db.tables.reservations).toHaveLength(1)
  })

  it('proyecta solo las columnas pedidas', async () => {
    const db = mk({ units: [{ id: '1', org_id: 'a', number: '101', notes: 'secreto' }] })
    const r = await q(db, 'units').select('id, number')
    expect(r.data).toEqual([{ id: '1', number: '101' }])
  })

  it('aplica eq / neq / in / is / lt / gte, order multi-columna y limit', async () => {
    const rows = [
      { id: 'a', k: 1, g: 'x' }, { id: 'b', k: 2, g: 'x' }, { id: 'c', k: 2, g: 'y' }, { id: 'd', k: 3, g: null },
    ]
    const db = mk({ t: rows })
    expect((await q(db, 't').select('id').eq('g', 'x')).data.map((r: { id: string }) => r.id)).toEqual(['a', 'b'])
    expect((await q(db, 't').select('id').neq('g', 'x')).data.map((r: { id: string }) => r.id)).toEqual(['c', 'd'])
    expect((await q(db, 't').select('id').in('id', ['a', 'd'])).data).toHaveLength(2)
    expect((await q(db, 't').select('id').is('g', null)).data).toEqual([{ id: 'd' }])
    expect((await q(db, 't').select('id').lt('k', 2)).data).toEqual([{ id: 'a' }])
    expect((await q(db, 't').select('id').gte('k', 2)).data).toHaveLength(3)
    const ordered = await q(db, 't').select('id').order('k', { ascending: false }).order('id', { ascending: false }).limit(3)
    expect(ordered.data.map((r: { id: string }) => r.id)).toEqual(['d', 'c', 'b'])
  })

  it('insert asigna id y created_at únicos y crecientes; respeta lo que ya trae', async () => {
    const db = mk({ t: [] })
    const a = await q(db, 't').insert({ x: 1 }).select('id, created_at').single()
    const b = await q(db, 't').insert({ x: 2 }).select('id, created_at').single()
    expect(a.data.id).not.toBe(b.data.id)
    expect(a.data.created_at < b.data.created_at).toBe(true)
    const c = await q(db, 't').insert({ id: 'fijo', created_at: 'ayer' }).select('id, created_at').single()
    expect(c.data).toEqual({ id: 'fijo', created_at: 'ayer' })
  })

  it('un insert/update sin .select() no devuelve filas (PostgREST)', async () => {
    const db = mk({ t: [{ id: '1', v: 1 }] })
    expect((await q(db, 't').insert({ v: 2 })).data).toBeNull()
    expect((await q(db, 't').update({ v: 9 }).eq('id', '1')).data).toBeNull()
    expect(db.tables.t[0].v).toBe(9)
  })

  it('UNIQUE → 23505 y la fila NO se inserta', async () => {
    const db = mk({ u: [{ id: '1', org_id: 'a', number: '1' }] }, { unique: { u: [['org_id', 'number']] } })
    const dup = await q(db, 'u').insert({ org_id: 'a', number: '1' }).select('id').single()
    expect(dup.error).toMatchObject({ code: '23505' })
    expect(db.tables.u).toHaveLength(1)
    expect((await q(db, 'u').insert({ org_id: 'b', number: '1' }).select('id').single()).error).toBeFalsy()
  })

  it('upsert con onConflict reemplaza en vez de duplicar', async () => {
    const db = mk({ k: [{ id: '1', org_id: 'a', key: 'x', v: 1 }] }, { unique: { k: [['org_id', 'key']] } })
    await q(db, 'k').upsert({ org_id: 'a', key: 'x', v: 2 }, { onConflict: 'org_id,key' })
    expect(db.tables.k).toHaveLength(1)
    expect(db.tables.k[0].v).toBe(2)
  })

  it('upsert con onConflict SIN índice único exacto → 42P10 y no escribe (como Postgres)', async () => {
    const db = mk({ k: [{ id: '1', org_id: 'a', key: 'x', v: 1 }] }, { unique: { k: [['org_id', 'key']] } })
    const r = await q(db, 'k').upsert({ org_id: 'a', key: 'x', endpoint: '/e', v: 2 }, { onConflict: 'org_id,key,endpoint' })
    expect(r.error).toMatchObject({ code: '42P10' })
    expect(db.tables.k[0].v).toBe(1)
    expect(db.writes).toEqual([])
  })

  it('NOT NULL: un insert que omite la columna → 23502 y no escribe', async () => {
    const db = mk({ units: [] }, { notNull: { units: ['building_id'] } })
    const r = await q(db, 'units').insert({ number: '1' }).select('id').single()
    expect(r.error).toMatchObject({ code: '23502' })
    expect(db.tables.units).toHaveLength(0)
  })

  it('failReads hace fallar solo los select de esa tabla', async () => {
    const db = mk({ a: [{ id: '1' }], b: [{ id: '1' }] }, { failReads: new Set(['a']) })
    expect((await q(db, 'a').select('id')).error).toBeTruthy()
    expect((await q(db, 'b').select('id')).error).toBeFalsy()
  })

  it('single() sin fila y maybeSingle() con varias filas devuelven error', async () => {
    const db = mk({ t: [{ id: '1', g: 'x' }, { id: '2', g: 'x' }] })
    expect((await q(db, 't').select('id').eq('g', 'zzz').single()).error).toMatchObject({ code: 'PGRST116' })
    expect((await q(db, 't').select('id').eq('g', 'x').maybeSingle()).error).toMatchObject({ code: 'PGRST116' })
    expect((await q(db, 't').select('id').eq('g', 'zzz').maybeSingle()).data).toBeNull()
  })

  it('count head devuelve el total sin filas', async () => {
    const db = mk({ t: [{ id: '1' }, { id: '2' }] })
    const r = await q(db, 't').select('id', { count: 'exact', head: true })
    expect(r).toMatchObject({ data: null, count: 2 })
  })

  it('registra cada escritura (y solo las escrituras)', async () => {
    const db = mk({ t: [{ id: '1', v: 1 }] })
    await q(db, 't').select('id')
    await q(db, 't').insert({ v: 2 })
    await q(db, 't').update({ v: 3 }).eq('id', '1')
    await q(db, 't').delete().eq('id', '1')
    expect(db.writes.map((w) => w.op)).toEqual(['insert', 'update', 'delete'])
  })

  it('los embeds (join) lanzan error: con service-role no filtran por org', async () => {
    const db = mk({ t: [] })
    expect((await q(db, 't').select('id, hijos(id)')).error).toBeTruthy()
  })

  it('.or() entiende and()/or() anidados (para cursores compuestos tipo keyset)', async () => {
    const rows = [
      { id: 'a', ts: '2026-01-02', n: 1 }, { id: 'b', ts: '2026-01-01', n: 2 },
      { id: 'c', ts: '2026-01-01', n: 1 }, { id: 'd', ts: '2026-01-03', n: 9 },
    ]
    const db = mk({ t: rows })
    const r = await q(db, 't').select('id').or('ts.lt.2026-01-02,and(ts.eq.2026-01-02,n.lt.2)').order('id')
    expect(r.data.map((x: { id: string }) => x.id)).toEqual(['a', 'b', 'c'])
  })

  it('ENUM/CHECK: un valor fuera de la lista → 23514 en insert y en update, y no escribe', async () => {
    const db = mk({ i: [{ id: '1', priority: 'low' }] }, { enums: { i: { priority: ['low', 'medium'] } } })
    const ins = await q(db, 'i').insert({ priority: 'normal' }).select('id').single()
    expect(ins.error).toMatchObject({ code: '23514' })
    const upd = await q(db, 'i').update({ priority: 'normal' }).eq('id', '1')
    expect(upd.error).toMatchObject({ code: '23514' })
    expect(db.tables.i).toEqual([{ id: '1', priority: 'low' }])
    expect((await q(db, 'i').insert({ priority: 'medium' }).select('id').single()).error).toBeFalsy()
  })

  it('beforeExec retiene la consulta hasta que se resuelve (carreras deterministas)', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const db = mk({ t: [{ id: '1' }] }, { beforeExec: () => gate })
    let done = false
    const p = q(db, 't').select('id').then((r: unknown) => ((done = true), r))
    await Promise.resolve()
    expect(done).toBe(false)
    release()
    await p
    expect(done).toBe(true)
  })

  it('uuidCols: eq e in con un valor que no es uuid → 22P02 (como Postgres), no "sin filas"', async () => {
    const db = mk({ t: [{ id: '00000000-0000-4000-8000-000000000001' }] }, { uuidCols: { t: ['id'] } })
    expect((await q(db, 't').select('id').eq('id', 'no-es-uuid')).error).toMatchObject({ code: '22P02' })
    expect((await q(db, 't').select('id').in('id', ['00000000-0000-4000-8000-000000000001', 'x'])).error).toMatchObject({ code: '22P02' })
    expect((await q(db, 't').select('id').eq('id', '00000000-0000-4000-8000-000000000001')).data).toHaveLength(1)
  })

  it('failedReads cuenta los intentos de lectura fallidos por tabla', async () => {
    const db = mk({ a: [] }, { failReads: new Set(['a']) })
    await q(db, 'a').select('id')
    await q(db, 'a').select('id')
    expect(db.failedReads).toEqual({ a: 2 })
  })
})
