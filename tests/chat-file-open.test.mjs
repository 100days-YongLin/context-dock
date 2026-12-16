import test from 'node:test'
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import {syncBuiltinESMExports} from 'node:module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

test('chat file actions stay on the owning Mac and never run a link as a command',async t=>{
  const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'chat-file-')))
  const original={...process.env}, bin=path.join(home,'mock-orca')
  Object.assign(process.env,{HOME:home,ORCA_CLI_COMMAND:bin,CONTEXT_DOCK_VAULT:home,
    CONTEXT_DOCK_DISABLE_ORCA_DB:'1',ORCA_USER_DATA_PATH:path.join(home,'profile')})
  const calls=[]
  let orcaFailed=false
  // Install the stub before importing the bridge, which promisifies execFile.
  const originalExec=childProcess.execFile
  const spawn=t.mock.method(childProcess.ChildProcess.prototype,'spawn',()=>{throw Error('unexpected process')})
  // A proxy for execFile would retain Node's original util.promisify.custom.
  childProcess.execFile=(cmd,args,...rest)=>{
    calls.push([cmd,...args])
    rest.at(-1)(cmd===bin && orcaFailed?Error('not supported'):null,'{}','')
  }
  syncBuiltinESMExports()
  t.after(()=>{
    childProcess.execFile=originalExec
    syncBuiltinESMExports()
    process.env=original
    fs.rmSync(home,{recursive:true,force:true})
  })
  const {promisify}=await import('node:util')
  const {execFile}=await import('node:child_process')
  assert.notEqual(execFile,originalExec)
  assert.equal(execFile[promisify.custom],undefined)
  assert.equal(await promisify(execFile)('probe',[]),'{}')
  assert.deepEqual(calls.pop(),['probe'])
  const {dispatchHubAction}=await import('../context-dock-plugin/src/action-router.mjs')
  const workDir=path.join(home,'中文 目录')
  fs.mkdirSync(workDir)
  fs.writeFileSync(bin,'stub')
  const filePath='chapter 1; $(demo).tex', abs=path.join(workDir,filePath)
  fs.writeFileSync(abs,'example')
  const write=(name,data)=>fs.writeFileSync(path.join(home,name),JSON.stringify(data))
  const node={id:'n',host:'local',orcaSessionId:'sid',workDir}
  const snap={pages:[{id:'p',nodes:[node]}]}
  write('mindflow.json',snap)
  const input={filePath:filePath+':4:2',fromChat:true,workDir:home,host:'local',pageId:'p',nodeId:'n',expectedSessionId:'sid'}
  const open=(data={},extra)=>dispatchHubAction('file.open',{...input,...data},extra)
  const read=data=>dispatchHubAction('file.readText',{...input,...data})
  assert.equal((await open({mode:'orca'})).mode,'orca-open')
  assert.deepEqual(calls.pop(),[bin,'file','open',abs,'--worktree','path:'+workDir,'--environment','local','--focus','--json'])
  await open({mode:'system'})
  assert.deepEqual(calls.pop(),['/usr/bin/open',abs])
  await open({mode:'finder'})
  assert.deepEqual(calls.pop(),['/usr/bin/open','-R',abs])
  orcaFailed=true
  const legacy=await dispatchHubAction('file.open',{filePath,workDir,fromChat:true})
  assert.equal(legacy.mode,'system-fallback')
  assert.equal(calls.shift()[0],bin)
  assert.deepEqual(calls.pop(),['/usr/bin/open',abs])
  assert.equal((await read({})).text,'example')
  const pdf=path.join(home,'doc.pdf')
  fs.writeFileSync(pdf,Buffer.from([0,1]))
  assert.deepEqual(await read({filePath:'~/doc.pdf',pathOnly:true}),{filePath:pdf})
  assert.deepEqual(await read({pathOnly:true}),{filePath:abs})
  await open({filePath:'~/doc.pdf',mode:'system'})
  assert.deepEqual(calls.pop(),['/usr/bin/open',pdf])

  for (const name of ['alias.command','job.sh','executable.pdf']) {
    const target=path.join(workDir,name)
    fs.writeFileSync(target,'fixture',{mode:name.endsWith('pdf')?0o700:0o600})
    assert.equal((await open({mode:'system',filePath:name})).mode,'finder')
    assert.deepEqual(calls.pop(),['/usr/bin/open','-R',target])
  }
  fs.writeFileSync(path.join(workDir,'bot-secrets.json'),'private')
  fs.symlinkSync(path.join(workDir,'bot-secrets.json'),path.join(workDir,'safe.pdf'))
  for (const mode of ['system','orca','finder']) await assert.rejects(open({filePath:'safe.pdf',mode}),/凭据/)
  await assert.rejects(read({filePath:'safe.pdf'}),/凭据/)
  await assert.rejects(read({filePath:'safe.pdf',pathOnly:true}),/凭据/)
  await assert.rejects(open({mode:'shell'}),/打开方式/)
  await assert.rejects(open({host:'other'}),/所属设备/)
  await assert.rejects(open({expectedSessionId:'stale'}),/切换/)
  await assert.rejects(open({},{localDashboard:false}),/本机/)
  node.launchedHost='other'
  write('mindflow.json',snap)
  await assert.rejects(open(),/所属设备/)
  await assert.rejects(read({}),/所属设备/)
  assert.deepEqual(calls,[])

  node.planId='plan'
  write('mindflow.json',snap)
  write('plans.json',{plans:[{id:'plan',steps:[{sid:'step',host:'local',dir:workDir},{sid:'remote',host:'other'}]}]})
  assert.deepEqual(await read({expectedSessionId:'step',pathOnly:true}),{filePath:abs})
  await assert.rejects(open({expectedSessionId:'remote'}),/所属设备/)
  delete node.planId
  write('remote-hub.json',{enabled:true,workerId:'mac',hubUrl:'https://hub.invalid'})
  t.mock.method(globalThis,'fetch',async()=>Response.json({ok:true,output:snap}))
  const refresh=()=>dispatchHubAction('mindflow.getSnapshot',{},{clientOnly:true})
  await assert.rejects(open({host:'mac'}),/切换/)
  node.sessionHost='other'
  await refresh()
  await assert.rejects(open({host:'mac'}),/所属设备/)
  await assert.rejects(read({host:'mac',pathOnly:true}),/所属设备/)
  assert.deepEqual(calls,[])
  node.sessionHost='mac'
  await refresh()
  await open({mode:'finder',host:'mac'})
  assert.deepEqual(calls,[['/usr/bin/open','-R',abs]])
  assert.equal(spawn.mock.callCount(),0)
})
