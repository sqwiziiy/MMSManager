import {expect,it} from 'vitest'
import {fileInventoryProfile,projectFileList} from './file-inventory-profile.js'

const v2='application/json; profile=mms-node-file-inventory-v2'
const v1='application/json; profile=mms-node-file-hints-v1'
const fixture={
  serverId:'ff0f7777-9999-4699-8999-fa677b67574f',path:'',breadcrumbs:[],truncated:false,trashCount:0,canCreate:false,canUpload:false,mutationReason:null,
  entries:[{name:'world',path:'world',nodeView:'worlds',kind:'folder',sizeBytes:null,modifiedAt:null,reason:null,contentState:'protected',canRead:false,canDownload:false,canEdit:false,canRename:false,canTrash:false}],
  protectedRoots:['world'],inventoryVersion:2,
}
it('negotiates admin inventory independently of old root hints and strips both from Member responses',()=>{
  const recent={rootHints:true,inventoryV2:true},old={rootHints:true,inventoryV2:false}
  expect(fileInventoryProfile('versions',false,v2,recent)).toBe('v2')
  expect(fileInventoryProfile('',false,v1,recent)).toBe('v1')
  expect(fileInventoryProfile('',false,v2,old)).toBe('v1')
  expect(fileInventoryProfile('versions',false,v2,old)).toBe('ordinary')
  expect(fileInventoryProfile('',false,v2)).toBe('ordinary')
  expect(fileInventoryProfile('',false,undefined,recent)).toBe('ordinary')
  for(const accept of [v2,v1,undefined]) {
    const profile=fileInventoryProfile('',true,accept,recent)
    expect(profile).toBe('ordinary')
    const result=projectFileList(fixture,profile)
    expect(result.entries).toEqual([]);expect(result).not.toHaveProperty('inventoryVersion');expect(result).not.toHaveProperty('protectedRoots')
  }
  expect(projectFileList(fixture,'v1')).toMatchObject({entries:[],protectedRoots:['world']})
  expect(projectFileList(fixture,'v2').entries).toHaveLength(1)
})
