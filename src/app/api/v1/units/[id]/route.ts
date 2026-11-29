import { v1ResourceWrite } from '@/lib/agents/v1/resource-write'
import { updateUnitMetadata, updateUnitPricing, updateUnitStatus } from '@/lib/agents/v1/unit-writes'

export const PATCH = v1ResourceWrite({
  scopes: ['units:write'],
  method: 'PATCH',
  endpoint: '/v1/units/[id]',
  actions: {
    'unit.update_metadata': updateUnitMetadata,
    'unit.update_status': updateUnitStatus,
    'unit.update_pricing': updateUnitPricing,
  },
})
