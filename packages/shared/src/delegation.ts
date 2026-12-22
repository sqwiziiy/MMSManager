// Canonical operation IDs are independent of global roles, UI layout and protocol generation.
const groups = {
  general: [['server.view','View server','Просмотр сервера'],['statistics.view','View statistics and history','Статистика и история'],['server.rename','Rename server','Переименование']],
  process: [['process.start','Start','Запуск'],['process.stop','Stop','Остановка'],['process.restart','Restart','Перезапуск']],
  console: [['console.read','Read live console','Чтение консоли'],['console.send','Send a Minecraft command','Отправка Minecraft-команд'],['logs.view','View log sessions','Просмотр журналов'],['logs.download','Download logs','Скачивание журналов']],
  players: [['players.view','View players','Просмотр игроков'],['players.kick','Kick','Исключение игроков'],['players.ban','Ban','Блокировка игроков'],['players.unban','Unban','Разблокировка игроков'],['players.whitelist','Manage whitelist','Управление белым списком'],['players.op','Grant OP','Выдача OP'],['players.deop','Remove OP','Снятие OP']],
  files: [['files.view','Browse and read files','Просмотр файлов'],['files.edit','Edit files','Редактирование файлов'],['files.create','Create files and folders','Создание файлов и папок'],['files.upload','Upload files','Загрузка файлов'],['files.download','Download files','Скачивание файлов'],['files.delete','Delete files','Удаление файлов'],['files.rename','Rename and move files','Переименование и перемещение'],['files.fullScope','Allow files outside member shares','Доступ за пределами папок Member']],
  configuration: [['properties.view','View server properties','Просмотр свойств'],['properties.edit','Edit ordinary properties','Изменение обычных свойств'],['properties.advanced','Edit advanced properties','Изменение расширенных свойств']],
  extensions: [['extensions.view','View extensions','Просмотр модов и плагинов'],['extensions.upload','Install new JAR','Установка нового JAR'],['extensions.enable','Enable extension','Включение расширения'],['extensions.disable','Disable extension','Отключение расширения'],['extensions.replace','Replace extension','Замена расширения'],['extensions.delete','Remove extension','Удаление расширения']],
  software: [['software.view','View launch and software settings','Просмотр параметров запуска и ПО'],['java.select','Select verified Java','Выбор проверенной Java'],['ram.edit','Configure RAM','Настройка RAM'],['jvm.edit','Configure supported JVM parameters','Настройка разрешённых параметров JVM'],['software.update','Update server software','Обновление ядра и загрузчика']],
  worlds: [['worlds.view','View worlds','Просмотр миров'],['worlds.manage','Manage worlds','Управление мирами'],['worlds.trash','Move world to trash','Перемещение мира в корзину'],['worlds.restore','Restore world','Восстановление мира'],['worlds.purge','Permanently delete trashed world','Окончательное удаление мира']],
  backups: [['backups.view','View backups','Просмотр резервных копий'],['backups.create','Create backup','Создание резервной копии'],['backups.download','Download complete backup','Скачивание полной копии'],['backups.restore','Restore backup','Восстановление резервной копии'],['backups.delete','Delete backup','Удаление резервной копии']],
  automation: [['schedule.view','View schedule','Просмотр расписания'],['schedule.create','Create scheduled task','Создание задачи'],['schedule.edit','Edit scheduled task','Изменение задачи'],['schedule.delete','Delete scheduled task','Удаление задачи']],
  danger: [['registration.unregister','Unregister and retain data','Снятие с регистрации'],['registration.restore','Restore registration','Возврат регистрации'],['server.delete','Permanently delete server','Окончательное удаление сервера']],
} as const
export type OperationCategory = keyof typeof groups
export type OperationId = (typeof groups)[OperationCategory][number][0]
const trusted = new Set<OperationId>(['console.send','players.op','players.deop','files.fullScope','properties.advanced','extensions.upload','extensions.enable','extensions.replace','backups.download','backups.restore','backups.delete','worlds.purge','registration.unregister','registration.restore','server.delete'])
export const OPERATION_CATALOG = (Object.keys(groups) as OperationCategory[]).flatMap(category=>groups[category].map(([id,label,ru])=>({id,label,ru,category,risk:trusted.has(id)?'trusted' as const:'normal' as const})))
export const OPERATION_PROFILES = {
 Viewer:['server.view','statistics.view'],
 Operator:['server.view','statistics.view','process.start','process.stop','process.restart','console.read','logs.view'],
 Moderator:['server.view','players.view','players.kick','players.ban','players.unban','players.whitelist'],
 Developer:['server.view','files.view','files.edit','properties.view','properties.edit','extensions.view','software.view','console.read','logs.view'],
 'Server Manager':OPERATION_CATALOG.filter(p=>p.risk==='normal').map(p=>p.id), Custom:[],
} satisfies Record<string,OperationId[]>

// A read capability remains an explicit choice: clients should display prerequisites rather than
// silently granting access to the inventories returned by the corresponding mutation endpoint.
export const operationPrerequisites:Partial<Record<OperationId,readonly OperationId[]>> = {}
for (const {id} of OPERATION_CATALOG) {
  if(id.startsWith('players.')&&id!=='players.view')operationPrerequisites[id]=['players.view']
  if(id.startsWith('files.')&&id!=='files.view')operationPrerequisites[id]=['files.view']
  if(id.startsWith('extensions.')&&id!=='extensions.view')operationPrerequisites[id]=id==='extensions.replace'?['extensions.view','extensions.upload']:['extensions.view']
  if(id==='properties.edit')operationPrerequisites[id]=['properties.view']
  if(id==='properties.advanced')operationPrerequisites[id]=['properties.view','properties.edit']
  if(id.startsWith('worlds.')&&id!=='worlds.view')operationPrerequisites[id]=['worlds.view']
  if(id.startsWith('backups.')&&id!=='backups.view')operationPrerequisites[id]=['backups.view']
  if(id==='software.update'||id==='ram.edit'||id==='java.select'||id==='jvm.edit')operationPrerequisites[id]=['software.view']
}
