// Contrato de /api/v1/runs (solo GET runs:read).
import { describe, it, expect, vi } from 'vitest'

vi.mock('@/lib/supabase', async () => (await import('./harness')).supabaseMock)

import * as route from '@/app/api/v1/runs/route'
import * as tasksRoute from '@/app/api/v1/tasks/route'
import { call, ids, ORG_A, ORG_B } from './harness'
import { useWorld, describeRead } from './contract'

const ctx = useWorld()

describe('GET /v1/runs', () => {
  describeRead(ctx, {
    route: route.GET,
    path: '/runs',
    scope: 'runs:read',
    wrongScope: 'approvals:read',
    idsA: [ids.runA3, ids.runA2, ids.runA1], // started_at desc
    idsB: [ids.runB1],
    shape: ['id', 'org_id', 'agent_id', 'status', 'triggered_by', 'input', 'output', 'started_at', 'finished_at', 'duration_ms', 'metrics', 'error'],
    secretB: 'org-b',
    filters: [
      { name: 'agent_id', query: { agent_id: 'hugo-cos' }, ids: [ids.runA3], idsB: [] },
      { name: 'status=failed', query: { status: 'failed' }, ids: [ids.runA2], idsB: [] },
    ],
  })

  it('filtrar por un agent_id/status que solo existe en la org B no cruza orgs', async () => {
    const key = await ctx.w.key({ scopes: ['runs:read'] })
    const r = await call(route.GET, { path: '/runs', key, query: { agent_id: 'alicia-ops', status: 'succeeded' } })
    expect(r.json.data.map((x: { id: string }) => x.id)).toEqual([ids.runA1]) // runB1 también es alicia/succeeded
  })

  it('un run creado por una escritura AUTO aparece en la org dueña y solo ahí', async () => {
    const w = ctx.w
    const keyW = await w.key({ scopes: ['tasks:write'] })
    const keyA = await w.key({ scopes: ['runs:read'] })
    const keyB = await w.key({ org: ORG_B, scopes: ['runs:read'] })
    w.policy(ORG_A, 'alicia-ops', { autonomy_level: 2 })
    const t = await call(tasksRoute.POST, { method: 'POST', path: '/tasks', key: keyW, body: { title: 'x' } })
    expect(t.status).toBe(200)

    const a = await call(route.GET, { path: '/runs', key: keyA, query: { limit: 200 } })
    const b = await call(route.GET, { path: '/runs', key: keyB, query: { limit: 200 } })
    const mine = a.json.data.find((x: { input: { endpoint?: string } }) => x.input.endpoint === '/v1/tasks')
    expect(mine).toMatchObject({ org_id: ORG_A, agent_id: 'alicia-ops', status: 'succeeded', triggered_by: 'agent', input: { action_type: 'task.create' } })
    expect(b.json.data.some((x: { input: { endpoint?: string } }) => x.input.endpoint === '/v1/tasks')).toBe(false)
  })
})
