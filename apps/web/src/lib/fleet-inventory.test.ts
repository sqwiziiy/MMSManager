import { describe, expect, it } from 'vitest'
import { fleetInventory, inventoryCountText, registrationCountText } from './fleet-inventory'
const known = {inventoryKnown: true, localKnown: true}
describe('authorized game-node inventory', () => {
  it('counts all six registrations even when the panel has no local games', () => {
    const servers = Array.from({length:6}, (_, i) => ({state: i === 0 ? 'running' as const : 'stopped' as const}))
    const values = fleetInventory([{online:true, servers}], [], known)
    expect([values.total, values.running, values.other].map(inventoryCountText)).toEqual(['6','1','5'])
  })
  it('does not convert offline cached runtime or an unavailable inventory into confirmed zeros', () => {
    const values = fleetInventory([{online:false, servers:[{state:'running'}]}], [], known)
    expect(values.total).toEqual({value:1,complete:false})
    expect(registrationCountText(values.total)).toBe('≈1')
    expect([values.running,values.other].map(inventoryCountText)).toEqual(['—','—'])
    expect(inventoryCountText(fleetInventory([], [], {...known, inventoryKnown:false}).total)).toBe('—')
  })
  it('marks partially known counts and counts legacy registrations only when supplied', () => {
    const values = fleetInventory([{online:true, servers:[{state:'unavailable'},{state:'running'}]}], ['stopped'], known)
    expect([values.total,values.running,values.other].map(inventoryCountText)).toEqual(['3','1+','1+'])
    expect(inventoryCountText(fleetInventory([],[],known).total)).toBe('0')
  })
})
