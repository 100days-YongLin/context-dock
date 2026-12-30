import test from 'node:test'
import assert from 'node:assert/strict'
import {fingerprint,idleReload,watchUpdate} from '../context-dock-plugin/src/dashboard-update.mjs'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

test('upgrade waits through running, approval and a new turn, then reloads once',()=>{
  let active=true, exits=0
  const reload=idleReload({busy:()=>active,current:()=>false,verified:()=>true,exit:()=>exits++})
  const ticks=n=>{for(let i=0;i<n;i++) reload.tick()}
  reload.request()
  ticks(100)
  active=false
  ticks(2)
  active=true
  ticks(4)
  active=false
  ticks(2)
  assert.equal(exits,0)
  ticks(10)
  assert.equal(exits,1)
})

test('unchanged code, a replaced service or a newly busy owner cannot exit',()=>{
  for (const mode of ['same','foreign','busy']) {
    let active=false
    const reload=idleReload({busy:()=>active,current:()=>mode==='same',
      verified:()=>{active=mode==='busy';return mode!=='foreign'},exit:()=>assert.fail(mode)})
    reload.request()
    for(let i=0;i<6;i++) reload.tick()
  }
})

test('only backend changes require launchd turnover',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'mf-update-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  const write=(file,data)=>fs.writeFileSync(path.join(dir,file),data)
  write('test.mjs','1')
  const original=fingerprint(dir)
  write('editor.html','changed')
  assert.equal(fingerprint(dir),original)
  write('test.mjs','2')
  assert.notEqual(fingerprint(dir),original)
})

test('managed Dashboard consumes an installer ticket and waits for every owner',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'mf-owner-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  const state={task:true,client:false,worker:false}
  let exits=0
  const updater=watchUpdate({dir,home:dir,busy:()=>Object.values(state).some(Boolean),
    verified:()=>true,exit:()=>exits++})
  const marker=path.join(dir,'Library/Caches','mindflow-reload-'+updater.ticket)
  fs.mkdirSync(marker,{recursive:true})
  fs.writeFileSync(path.join(dir,'changed.mjs'),'')
  const wait=()=>{for(let i=0;i<5;i++) updater.poll()}
  wait()
  assert.equal(fs.existsSync(marker),false)
  state.task=false;state.worker=true
  wait()
  state.worker=false;state.client=true
  wait()
  state.client=false;updater.begin()
  wait()
  assert.equal(exits,0)
  updater.end()
  wait()
  assert.equal(exits,1)
})
