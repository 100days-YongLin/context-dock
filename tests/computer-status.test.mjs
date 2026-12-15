import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {execFileSync} from 'node:child_process'
import {computerAction,computerStatus} from '../context-dock-plugin/src/computer-status.mjs'
import {ensureDashboardServer,stopDashboardServer,READ_ONLY_ACTIONS} from '../context-dock-plugin/src/dashboard-server.mjs'
import {dispatchHubAction} from '../context-dock-plugin/src/action-router.mjs'

const socket={remoteAddress:'127.0.0.1',localPort:18960}
const headers={host:'localhost:18960',origin:'http://localhost:18960'}
const req={socket,headers}
const supports={actions:{click:true},observation:{screenshot:true}}
const mock=permissions=>async()=>({stdout:JSON.stringify({ok:true,result:{supports,permissions}})})

test('computer status rejects remote, proxied and mismatched requests before probing',async()=>{
  let calls=0
  const run=async()=>{calls++}
  for (const extra of [{origin:undefined},{origin:'http://localhost:3000'},{host:'example.test:18960'},
    {'x-forwarded-for':'127.0.0.1'},{forwarded:'for=localhost'},{'sec-fetch-site':'cross-site'}]) {
    await assert.rejects(computerStatus({socket,headers:{...headers,...extra}},run),{statusCode:403})
  }
  await assert.rejects(computerStatus({headers,socket:{...socket,remoteAddress:'192.0.2.1'}},run),{statusCode:403})
  assert.equal(calls,0)
})

test('computer status distinguishes supported actions, unknown access and explicit denial',async()=>{
  const status=await computerStatus(req,mock())
  assert.deepEqual(status,{ready:true,accessibility:'unknown',screenshots:'unknown',reason:status.reason})
  assert.match(status.reason,/运行时确认/)
  assert.match(status.reason,/未检查浏览器/)
  const blocked=await computerStatus(req,mock([{id:'accessibility',status:'denied'},{id:'screenshots',status:'granted'}]))
  assert.equal(blocked.ready,false)
  assert.equal(blocked.accessibility,'denied')
  assert.equal(blocked.screenshots,'granted')
  assert.equal((await computerStatus(req,mock({screenshots:'restricted'}))).ready,false)
  assert.equal((await computerStatus(req,mock({accessibility:'granted',screenshots:'granted'}))).ready,true)
})

test('timeout and invalid responses are unavailable and never echo CLI details',async()=>{
  const timeout=await computerStatus(req,async(_args,opts)=>{
    assert.equal(opts.timeout,5000)
    throw Object.assign(Error('sensitive'),{killed:true})
  })
  assert.equal(timeout.ready,false)
  assert.match(timeout.reason,/超时/)
  for (const stdout of ['sensitive','{"ok":false,"error":"sensitive"}','{"ok":true,"result":{}}']) {
    const result=await computerStatus(req,async()=>({stdout}))
    assert.equal(result.ready,false)
    assert.doesNotMatch(result.reason,/sensitive/)
  }
})

test('local Dashboard with a remote Hub runs only the fixed passive command and ignores caller args',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'mf-status-'))
  const original={...process.env}
  t.after(()=>{
    stopDashboardServer()
    process.env=original
    fs.rmSync(dir,{recursive:true,force:true})
  })
  const bin=path.join(dir,'orca')
  Object.assign(process.env,{CONTEXT_DOCK_VAULT:dir,ORCA_CLI_COMMAND:bin,ORCA_ENVIRONMENT:'remote',
    ORCA_PAIRING_CODE:'secret',MINDFLOW_HOST:'remote',CODEX_THREAD_ID:'fake'})
  fs.writeFileSync(path.join(dir,'remote-hub.json'),JSON.stringify({enabled:true,hubUrl:'http://127.0.0.1:1'}))
  fs.writeFileSync(bin,`#!/bin/sh
[ "$*" = "computer capabilities --environment local --json" ] || exit 1
[ -z "$ORCA_ENVIRONMENT$ORCA_PAIRING_CODE$MINDFLOW_HOST$CODEX_THREAD_ID" ] || exit 2
echo '{"ok":true,"result":{"supports":{"actions":{"click":true}}}}'
`,{mode:0o700})
  execFileSync(bin,['computer','capabilities','--environment','local','--json'],{timeout:30000,env:{}})
  assert.ok(READ_ONLY_ACTIONS.has(computerAction))
  await assert.rejects(dispatchHubAction(computerAction,{}),/Unsupported/)
  const {url}=await ensureDashboardServer({preferredPort:0,onMountChange(){}})
  const response=await fetch(url+'/api/request',{method:'POST',headers:{origin:url,'content-type':'application/json'},
    body:JSON.stringify({name:computerAction,input:{op:'permissions',args:['--id','screenshots'],environment:'remote'}})})
  assert.equal(response.headers.get('cache-control'),'no-store')
  const data=await response.json()
  assert.equal(data.output?.ready,true,JSON.stringify(data))
  assert.equal(data.output.accessibility,'unknown')
})
