import {installPort,nodeInstallPort,portPreflightResult} from '@mmsmanager/shared/file-link'
import {apiRequest, ApiRequestError} from '../api/client'

export type PortCheck = 'available'|'registered'|'in-use'|'invalid'|'checking'|'unavailable'|'offline'|'unsupported'
export const minimumInstallPort=(nodeId:string)=>nodeId?1024:1
export function parseInstallPort(raw:string,nodeId:string):number|null {
  if(!/^[0-9]{1,5}$/.test(raw))return null
  const port=Number(raw)
  return (nodeId?nodeInstallPort:installPort).safeParse(port).success?port:null
}
export function portFailure(code:string|null|undefined):PortCheck|undefined {
  switch(code){
    case 'PORT_CONFLICT_PARTIAL_PRESERVED': case 'PORT_CONFLICT': case 'GAME_PORT_CONFLICT':return 'registered'
    case 'PORT_IN_USE_PARTIAL_PRESERVED': case 'PORT_IN_USE': case 'GAME_PORT_IN_USE':return 'in-use'
    case 'PORT_VALUE_INVALID': return 'invalid'
    case 'PORT_CHECK_UNAVAILABLE_PARTIAL_PRESERVED': case 'PORT_CHECK_UNAVAILABLE':return 'unavailable'
    case 'NODE_PORT_CHECK_UNSUPPORTED':return 'unsupported'
    default:return undefined
  }
}
export async function preflightInstallPort(node:string,port:number,signal:AbortSignal):Promise<PortCheck>{
  try {
    return await apiRequest(node?'/api/v1/admin/nodes/'+encodeURIComponent(node)+'/port-preflight':'/api/v1/admin/server-installs/port-preflight', {
      parse(input:unknown) {
        const result=portPreflightResult.parse(input)
        if(result.port!==port)throw new TypeError('Port check scope mismatch')
        return result.reason
      },
    },{method:'POST',body:JSON.stringify({port}),signal})
  } catch(e){return (e instanceof ApiRequestError ? portFailure(e.code) : undefined) ?? 'unavailable'}
}
export function installPortText(state:PortCheck,port:string,node:string,t:(en:string,ru:string)=>string):string {
  const minimum=minimumInstallPort(node)
  switch(state){
    case 'invalid':return t('Enter a whole port number from '+minimum+' to 65535 (digits only).','Введите целый номер порта от '+minimum+' до 65535, только цифры.')
    case 'registered':return t('Port '+port+' is assigned to another server on this machine. Choose a different port.','Порт '+port+' назначен другому серверу на этой машине. Выберите другой порт.')
    case 'in-use':return t('Port '+port+' is already in use on this machine. Choose a different port.','Порт '+port+' уже занят на этой машине. Выберите другой порт.')
    case 'available':return t('Port '+port+' is available now. It is not reserved.','Порт '+port+' сейчас свободен. Он не зарезервирован.')
    case 'checking':return t('Checking the port on the selected machine…','Проверяем порт на выбранной машине…')
    case 'unsupported':return t('The node has not confirmed port-check support. Check its connection and update the agent and supervisor if needed.','Узел не подтвердил поддержку проверки порта. Проверьте соединение и при необходимости обновите агент и супервизор.')
    case 'offline':return t('The selected machine is offline. Its port cannot be verified.','Выбранная машина не в сети. Проверить её порт невозможно.')
    case 'unavailable':return t('Port availability could not be verified. Check the connection and server-port in the registered servers’ server.properties, then retry.','Не удалось проверить порт. Проверьте соединение и server-port в server.properties зарегистрированных серверов, затем повторите проверку.')
  }
}
