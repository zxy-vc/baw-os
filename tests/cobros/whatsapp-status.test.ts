import { afterEach, expect, it, vi } from 'vitest'
import { GET } from '@/app/api/whatsapp/status/route'
import { OrgContextError, resolveOrgId } from '@/lib/org-context'

vi.mock('@/lib/org-context', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/org-context')>()),
  resolveOrgId: vi.fn(),
}))

afterEach(() => {
  vi.resetAllMocks()
  vi.unstubAllEnvs()
})

it('requiere una sesión', async () => {
  vi.mocked(resolveOrgId).mockRejectedValue(new OrgContextError('No authenticated user'))

  const res = await GET()

  expect(res.status).toBe(401)
  expect(await res.json()).toEqual({ error: 'Unauthorized' })
})

it.each([
  ['test-token', 'false', true, false],
  [undefined, 'true', false, false],
  ['test-token', 'true', true, true],
])('devuelve solo los estados de configuración y de envío automático', async (token, flag, configured, enabled) => {
  vi.mocked(resolveOrgId).mockResolvedValue('org-test')
  vi.stubEnv('WHATSAPP_ACCESS_TOKEN', token)
  vi.stubEnv('WHATSAPP_PHONE_NUMBER_ID', 'test-id')
  vi.stubEnv('COBRANZA_WHATSAPP_ENABLED', flag)

  const res = await GET()

  expect(res.status).toBe(200)
  expect(res.headers.get('cache-control')).toBe('private, no-store')
  expect(await res.json()).toEqual({ configured, cobranza_enabled: enabled })
})
