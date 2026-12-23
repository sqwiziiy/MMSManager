import {describe,it,expect} from 'vitest'
import {parseInstallPort,portFailure} from './install-port'

describe('create port input and terminal receipts',()=>{
  it('accepts only plain decimal with the target-specific limits, never sanitizes invalid input into another port',()=>{
    for(const text of ['','0','65536','123456','000001','1e4','25.1','0xff','+25565','-12',' 25565','２５５６５']) expect(parseInstallPort(text,'node')).toBeNull()
    expect(parseInstallPort('1','')).toBe(1); expect(parseInstallPort('1023','node')).toBeNull()
    expect(parseInstallPort('1024','node')).toBe(1024);expect(parseInstallPort('65535','node')).toBe(65535)
  })
  it('recognizes only known definitive port failures',()=>{
    expect(portFailure('PORT_CONFLICT')).toBe('registered');expect(portFailure('PORT_IN_USE')).toBe('in-use')
    expect(portFailure('PORT_VALUE_INVALID')).toBe('invalid');expect(portFailure('SESSION_INTERRUPTED')).toBeUndefined()
  })
})
