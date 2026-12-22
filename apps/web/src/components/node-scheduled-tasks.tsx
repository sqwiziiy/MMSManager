import {useEffect,useState} from 'react'
import {CalendarClock,Plus,Save,Trash2} from 'lucide-react'
import type {NodeTaskDefinition} from '@mmsmanager/shared'
import {changeNodeTask,nodeTasks} from '../api/node-configuration'
import {Button,Card,Field,SectionHeading} from './ui'
import {useRemoteText} from '../lib/use-remote-servers'

export function NodeTasks({n,s,zone,readOnly=false}:{n:string;s:string;zone:string;readOnly?:boolean}){
  const t=useRemoteText(), [rows,setRows]=useState<Awaited<ReturnType<typeof nodeTasks>>|null>(null)
  const blank=():NodeTaskDefinition=>({action:'start',frequency:'daily',enabled:true,at:null,weekday:null,timeZone:zone,localTime:'03:00'})
  const [form,setForm]=useState(blank),[id,setId]=useState<string|null>(null),[busy,setBusy]=useState(false),[error,setError]=useState(''),[once,setOnce]=useState('')
  useEffect(()=>{const c=new AbortController();let timer:ReturnType<typeof setTimeout>
    const load=()=>void nodeTasks(n,s,c.signal).then(r=>{if(!c.signal.aborted)setRows(r)}).catch(e=>{if(!c.signal.aborted)setError(String(e))}).finally(()=>{if(!c.signal.aborted)timer=setTimeout(load,4000)})
    load();return()=>{c.abort();clearTimeout(timer)}},[n,s])
  const action=(a:string)=>({start:t('Start','Запуск'),stop:t('Stop','Остановка'),restart:t('Restart','Перезапуск'),backup:t('Backup','Резервная копия')}[a]??a)
  const result=(r:string)=>({running:t('Running','Выполняется'),succeeded:t('Completed','Выполнено'),failed:t('Failed','Ошибка'),missed:t('Missed','Пропущено'),interrupted:t('Interrupted','Прервано')}[r]??r)
  const edit=(key:string|null,task?:NodeTaskDefinition)=>{setId(key);const f=task?{action:task.action,enabled:task.enabled,frequency:task.frequency,localTime:task.localTime,weekday:task.weekday,at:task.at,timeZone:task.timeZone}:blank();setForm(f);setOnce(f.at?.slice(0,16)??'')}
  const save=async(key:string|null,value:NodeTaskDefinition|null)=>{setBusy(true);setError('');try{const next=await changeNodeTask(n,s,key,value);setRows(next);edit(null)}catch(e){setError(e instanceof Error?e.message:String(e))}finally{setBusy(false)}}
  const submit=()=>{
    if(form.frequency==='once'&&!Number.isFinite(Date.parse(once+'Z'))){setError(t('Choose a UTC date and time.','Укажите дату и время по UTC.'));return}
    void save(id,{...form,at:form.frequency==='once'?new Date(once+'Z').toISOString():null,weekday:form.frequency==='weekly'?(form.weekday??1):null})
  }
  return <Card className="local-automation-settings-card"><SectionHeading title={t('Node tasks','Задачи узла')} description={t('Stored and executed on this node, even without the panel. Slots late by more than one minute are recorded, not replayed.','Узел выполняет сохранённые задачи без панели. Опоздание более чем на минуту фиксируется без повторного запуска.')} />
    {rows?.tasks.map(task=><div key={task.id} className="local-runtime-controls"><CalendarClock size={16}/><strong>{action(task.action)}</strong><span>{task.enabled?(task.next?new Date(task.next).toLocaleString():t('No next run','Нет следующего запуска')):t('Disabled','Выключена')}</span><Button disabled={busy||readOnly} onClick={()=>edit(task.id,task)}>{t('Edit','Изменить')}</Button><Button disabled={busy||readOnly} icon={Trash2} onClick={()=>{if(window.confirm(t('Delete this task? Its history will remain.','Удалить задачу? История сохранится.')))void save(task.id,null)}}>{t('Delete','Удалить')}</Button></div>)}
    <fieldset className="local-automation-form-grid" disabled={readOnly} style={{border:0,padding:0,margin:0,minWidth:0}}>
      <Field label={t('Action','Действие')}><select value={form.action} onChange={e=>setForm({...form,action:e.target.value as NodeTaskDefinition['action']})}>{(['start','stop','restart','backup'] as const).map(a=><option key={a} value={a}>{action(a)}</option>)}</select></Field>
      <Field label={t('Frequency','Частота')}><select value={form.frequency} onChange={e=>setForm({...form,frequency:e.target.value as NodeTaskDefinition['frequency']})}>{[['once',t('Once','Один раз')],['daily',t('Every day','Каждый день')],['weekly',t('Every week','Каждую неделю')]].map(([v,l])=><option key={v} value={v}>{l}</option>)}</select></Field>
      {form.frequency==='once'?<Field label={t('Date and time (UTC)','Дата и время (UTC)')}><input type="datetime-local" value={once} onChange={e=>setOnce(e.target.value)}/></Field>:<><Field label={t('Local time','Местное время')}><input type="time" value={form.localTime} onChange={e=>setForm({...form,localTime:e.target.value})}/></Field><Field label={t('Time zone','Часовой пояс')}><input value={form.timeZone} onChange={e=>setForm({...form,timeZone:e.target.value})}/></Field></>}
      {form.frequency==='weekly'&&<Field label={t('Day','День')}><select value={form.weekday??1} onChange={e=>setForm({...form,weekday:Number(e.target.value)})}>{Array.from({length:7},(_,i)=><option value={i} key={i}>{new Intl.DateTimeFormat(t('en','ru'),{weekday:'long',timeZone:'UTC'}).format(Date.UTC(2023,0,1+i))}</option>)}</select></Field>}
    </fieldset><label className="local-automation-toggle"><input type="checkbox" disabled={readOnly} checked={form.enabled} onChange={e=>setForm({...form,enabled:e.target.checked})}/>{t('Enabled','Включена')}</label>
    {error&&<p role="alert">{error}</p>}<div className="local-runtime-controls"><Button kind="primary" icon={id?Save:Plus} disabled={readOnly||busy||!rows} onClick={submit}>{id?t('Save task','Сохранить задачу'):t('Add task','Добавить задачу')}</Button>{id&&<Button onClick={()=>edit(null)}>{t('Cancel','Отмена')}</Button>}</div>
    {!!rows?.history.length&&<><h3>{t('Task history','История задач')}</h3>{rows.history.map(row=><p key={row.id}><strong>{action(row.action)}</strong> · {new Date(row.scheduled).toLocaleString()} · {result(row.result)} {row.code&&<code>{row.code}</code>}</p>)}</>}
  </Card>
}
