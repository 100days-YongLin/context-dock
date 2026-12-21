import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {once} from 'node:events'
import {createStandaloneHub} from '../mindflow-hub/server.mjs'
import {nativeProjectCatalog} from '../mindflow-hub/hub-project-catalog.mjs'

const id='mf-'+'a'.repeat(24), workDir='/projects/Café'
const group={groupId:'reading',groupName:'阅读',groupOrder:0,projectOrder:2}
const old={id:'folder:old',title:'资料库',workDir,...group}
const current={id,title:id,workDir:workDir.normalize('NFD')+'/'}

test('native Hub retains partial and offline catalog across heartbeats and restart',async t=>{
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'native-catalog-'))
  const file=path.join(dataDir,'hub-state.json')
  const other={id:'folder:saved',title:'离线',workDir:'/projects/saved',...group}
  fs.writeFileSync(file,JSON.stringify({pages:[{id:'p',nodes:[],title:'画布',projectHost:'mac',workDir}],
    knownWorkers:{mac:{label:'Mac',projects:[old,other]}}}))
  const open=()=>createStandaloneHub({dataDir,authToken:'fixture',nativeOnly:true,defaultWorker:'mac'})
  const {server,buildSnapshot}=open()
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>{server.closeAllConnections();server.close();fs.rmSync(dataDir,{recursive:true,force:true})})
  async function beat(workerId,projects){
    const response=await fetch('http://127.0.0.1:'+server.address().port+'/api/worker/heartbeat',{
      method:'POST',headers:{authorization:'Bearer fixture'},body:JSON.stringify({workerId,projects,agents:[],
        capabilities:{nativeOnly:true,snapshotProjects:projects.map(p=>p.id)}})})
    assert.equal((await response.json()).ok,true)
  }
  await beat('mac',[current,{id:'b',workDir:'/b',groupName:'新组'}])
  await beat('mini',[current])
  const rows=buildSnapshot().catalog.projects
  const mac=rows.find(p=>p.hostId==='mac' && p.id===id)
  assert.equal(mac.title,old.title)
  assert.equal(mac.workDir,current.workDir)
  assert.equal(mac.hostOnline,true)
  for (const [k,v] of Object.entries(group)) assert.equal(mac[k],v)
  assert.equal(rows.find(p=>p.id===other.id).hostOnline,false)
  const mini=rows.find(p=>p.hostId==='mini')
  assert.equal(mini.title,'Café')
  assert.equal(mini.groupId,undefined)
  await beat('mac',[])
  assert.ok(buildSnapshot().catalog.projects.filter(p=>p.hostId==='mac').every(p=>!p.hostOnline))
  const restart=open()
  try {
    const offline=restart.buildSnapshot().catalog.projects.filter(p=>p.hostId==='mac')
    assert.deepEqual(offline.map(p=>p.title),['资料库','b','离线'])
    assert.equal(offline[0].groupName,group.groupName)
    assert.ok(offline.every(p=>!p.hostOnline))
  } finally { restart.server.close() }
})

test('native catalog never follows a moved ID or aliases another device or custom page',()=>{
  const page={workDir,projectHost:'mac',title:'笔记'}
  const state={pages:[page,{...page,projectHost:'mini',title:'其他'},{...page,customPage:true,title:'自建'}]}
  const catalog=live=>nativeProjectCatalog(live,[{...old,id,workDir:'/moved'}],state,'mac')
  const [row]=catalog([{...current,title:'Café'}])
  assert.equal(row.title,'笔记')
  assert.equal(row.groupId,undefined)
  state.pages.push({...page,title:'第二页'})
  assert.equal(catalog([current])[0].title,'Café')
  assert.equal(catalog([{...current,workDir:'/mindflow-handoffs/'+id}])[0].title,'')
})
