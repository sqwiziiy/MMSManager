import type { ProcessExitSummary } from '@mmsmanager/shared'
import { useUiPreferences } from '../i18n/locale-context'

const causes:Record<ProcessExitSummary['reason'],[string,string]>={
  'graceful-stop':['Graceful stop confirmed','Штатная остановка подтверждена'],
  'clean-exit':['Exited successfully without a panel stop request','Успешное завершение без запроса остановки от панели'],
  signal:['Terminated by signal','Завершение по сигналу'],
  'jvm-fatal-report':['Matching JVM fatal error report found','Обнаружен соответствующий отчёт о фатальной ошибке JVM'],
  'nonzero-exit':['Nonzero exit code; cause not confirmed','Ненулевой код выхода; причина не подтверждена'],
  disappeared:['Process no longer found; exit was not observed','Процесс больше не найден; момент завершения не наблюдался'],
  unknown:['Exit cause unknown','Причина завершения неизвестна'],
}
export function ProcessExitFact({value}:{value?:ProcessExitSummary}){
  const {language}=useUiPreferences()
  if(!value)return null
  return <div><span>{language==='ru'?'Последнее завершение':'Last termination'}</span><strong>{causes[value.reason][language==='ru'?1:0]}{value.signal?' ('+value.signal+')':''}</strong><small><time dateTime={value.endedAt}>{new Date(value.endedAt).toLocaleString(language)}</time></small></div>
}
