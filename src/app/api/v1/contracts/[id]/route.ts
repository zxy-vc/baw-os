import { v1ResourceWrite } from '@/lib/agents/v1/resource-write'
import { updateContract } from '@/lib/agents/v1/contract-writes'

export const PATCH = v1ResourceWrite({
  scopes: ['contracts:write'],
  method: 'PATCH',
  endpoint: '/v1/contracts/[id]',
  actions: { 'contract.update': updateContract },
})
