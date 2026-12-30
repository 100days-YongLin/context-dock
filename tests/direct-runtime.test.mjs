import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {execFile,spawn} from 'node:child_process'
import {promisify} from 'node:util'
import {once} from 'node:events'

const provider=`
import fs from 'node:fs'
export const directCapabilities=()=>({codex:true,antigravity:true})
export async function runProvider({agent,model,prompt,providerId,onSession,onEvent,onProgress,onQuestion,signal,command,onCommands,onModel,effort,vaultDir,browserPrompt}) {
  fs.appendFileSync('calls',JSON.stringify([agent,model,providerId])+'\\n')
  if (command && browserPrompt) throw Error('unexpected browser authorization')
  if (command) {
    if (prompt) throw Error('command received wrapped prompt')
    const emit=text=>onEvent({kind:'message',role:'assistant',text})
    await onCommands(['goal','help','status','goal','unsafe','/compact',null])
    if (command==='/help') return emit('native help')
    if (command==='/usage') throw Object.assign(Error('raw Bearer private'),{code:'DIRECT_COMMAND_UNSUPPORTED'})
    if (command==='/model') throw Error('sensitive model diagnostics')
    if (command==='/skills') { await onCommands([]); return }
    onSession(providerId || 'provider-private')
    if (command==='/goal advancing') {
      for (let i=0;i<12;i++) {
        await new Promise(resolve=>setTimeout(resolve,100))
        signal.throwIfAborted()
        if (i<4) emit('step')
        else if (i<8) onEvent({kind:'tool',name:'commandExecution',state:'completed'})
        else onProgress()
      }
      return emit('finished')
    }
    if (command==='/goal waiting' || command==='/goal stalled') {
      emit('started')
      const noise=setInterval(()=>{
        onEvent({kind:'tool',name:'commandExecution',state:'running'})
        emit(' ')
        if (command==='/goal waiting') { onProgress(); emit('background') }
      },40)
      try {
        if (command==='/goal waiting') await onQuestion({title:'Allow?',options:['No','Yes']})
        else await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}))
      } finally { clearInterval(noise) }
      return
    }
    if (command==='/goal running') {
      emit('started')
      onEvent({kind:'tool',state:'running',name:'goal'})
      await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}))
      await new Promise(resolve=>setTimeout(resolve,120))
      emit('late event')
      return
    }
    if (command==='/compact') return emit(await onQuestion({title:'Compact?',options:['Yes','No']}))
    return emit('native '+command)
  }
  if (prompt==='missing') return
  onSession(providerId || 'provider-private')
  if (model==='requested') await onModel('resolved-'+effort)
  if (prompt==='report') await onModel('engine-default')
  if (prompt==='wrapped') {
    onEvent({kind:'message',role:'assistant',text:'raw='+browserPrompt})
    onEvent({kind:'imageView',item:{type:'imageView',path:'view.png'}})
    onEvent({kind:'message',role:'assistant',text:'after'})
    return
  }
  if (prompt==='mismatch') throw Object.assign(Error('private-id'),{code:'DIRECT_MODEL_MISMATCH'})
  if (prompt==='fail') throw Error('sensitive diagnostic')
  if (prompt==='login') throw Object.assign(Error('private-id Bearer sensitive'),{code:'DIRECT_LOGIN_REQUIRED'})
  if (prompt==='legacy') throw Error('session/prompt 失败 (-32000)，请先在本机登录引擎')
  if (prompt==='untrusted') throw Error('private-id 登录失败 Bearer sensitive')
  if (prompt==='block') return new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(Error('aborted'))))
  if (prompt==='approve') {
    const answer=await onQuestion({title:'Continue?',options:['No','Yes']})
    onEvent({kind:'message',role:'assistant',text:answer})
    return
  }
  if (prompt==='long') for (let i=0;i<105;i++) onEvent({kind:'tool',state:'completed',name:'step',raw:'hidden'})
  for (const text of ['one','two']) onEvent({kind:'message',role:'assistant',text})
}`
function fixture(t,{rpc=false}={}) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'direct-runtime-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  for (const file of ['direct-runtime','direct-command','direct-store','mindflow-lock','direct-image-view','prompt-decoder'])
    fs.copyFileSync(new URL('../mindflow-hub/'+file+'.mjs',import.meta.url),path.join(dir,file+'.mjs'))
  fs.writeFileSync(path.join(dir,'direct-provider.mjs'),provider)
  fs.writeFileSync(path.join(dir,'images.mjs'),'export const saveIncomingImages=(_,options)=>[options]')
  const options={cwd:dir,env:{HOME:dir,PATH:'',MINDFLOW_DIRECT_TIMEOUT_MS:rpc?'30000':'10000'},timeout:rpc?65000:15000}
  const args=code=>['--input-type=module','-e',`
    import {directAgents,directSend,directHistory,directAnswer,directStop,isDirectSid,hasActiveDirectTasks} from './direct-runtime.mjs'
    import assert from 'node:assert/strict'
    import {setTimeout as delay} from 'node:timers/promises'
    const send=(prompt,opts={})=>directSend({node:{id:'n',runtime:'direct',agent:'codex',model:'default'},cwd:process.cwd(),prompt,...opts})
    const until=async(sid,state)=>{
      for(let i=0;i<${rpc?2000:300};i++) {
        const h=await directHistory(sid)
        if(h.state===state) return h
        await delay(15)
      }
      throw Error('missing state '+state)
    }
    ${code}`]
  const run=code=>promisify(execFile)(process.execPath,args(code),options)
  const start=code=>spawn(process.execPath,args(code),options)
  const calls=()=>fs.readFileSync(path.join(dir,'calls'),'utf8').trim().split('\n').map(line=>JSON.parse(line))
  return {dir,run,start,calls}
}

test('direct sessions persist, resume only the saved engine and deduplicate across processes',async t=>{
  const {run,dir,calls}=fixture(t)
  await run(`
    const {orcaSessionId:sid,state}=await send('long',{requestId:'first'})
    assert.ok(isDirectSid(sid))
    assert.equal(state,'working')
    const h=await until(sid,'done')
    assert.equal(h.commandsKnown,false)
    assert.deepEqual(h.commands,[])
    assert.equal(h.entries.length,100)
    assert.equal(h.entries.at(-1).text,'onetwo')
    const older=await directHistory(sid,h.cursor)
    assert.equal(older.entries.length,7)
    assert.equal(older.entries[0].text,'long')
    await assert.rejects(directHistory(sid,{...h.cursor,epoch:'other'}))
    assert.doesNotMatch(JSON.stringify([h,directAgents()]),/provider-private|hidden/)
  `)
  await run(`
    const [{orcaSessionId:sid}]=directAgents()
    assert.equal((await send('long',{requestId:'first'})).orcaSessionId,sid)
    await assert.rejects(send('different',{requestId:'first'}))
    await assert.rejects(send('test',{sid:'../../fake'}))
    await send('next',{sid,requestId:'second'})
    await until(sid,'done')
    await send('next',{sid,requestId:'second'})
  `)
  assert.deepEqual(calls(),[['codex','',null],['codex','','provider-private']])
  const root=path.join(dir,'.mindflow-direct-v1')
  assert.equal(fs.statSync(root).mode&0o777,0o700)
  for (const file of fs.readdirSync(root)) assert.equal(fs.statSync(path.join(root,file)).mode&0o777,0o600)
})

test('another process can answer only the exact approval and stop without launching again',async t=>{
  const {run,start,calls}=fixture(t)
  const owner=start(`
    assert.equal(hasActiveDirectTasks(),false)
    const accepted=send('approve',{requestId:'approve'})
    assert.equal(hasActiveDirectTasks(),true)
    const {orcaSessionId:sid}=await accepted
    await until(sid,'waiting')
    assert.equal(hasActiveDirectTasks(),true)
    console.log('ready')
    assert.equal((await until(sid,'done')).entries.at(-1).text,'No')
    assert.equal(hasActiveDirectTasks(),false)
    await send('block',{sid})
    await until(sid,'interrupted')
  `)
  const ended=once(owner,'exit')
  await once(owner.stdout,'data')
  await run(`
    // The replacement sees the live session but does not own its lease.
    assert.equal(hasActiveDirectTasks(),false)
    const [{orcaSessionId:sid,pendingQuestion:q}]=directAgents()
    assert.equal(hasActiveDirectTasks(),false)
    assert.equal((await send('approve',{requestId:'approve'})).orcaSessionId,sid)
    await assert.rejects(send('race',{sid}),{sessionBusy:true})
    await assert.rejects(directAnswer(sid,'old','Yes'))
    await assert.rejects(directAnswer(sid,q.id,'maybe'))
    await directAnswer(sid,q.id,'> Continue?\\n\\nNo')
    await assert.rejects(directAnswer(sid,q.id,'Yes'))
    for(let i=0;i<300 && (await directHistory(sid)).entries.at(-1).text!=='block';i++) await delay(15)
    await delay(100)
    await directStop(sid)
  `)
  assert.equal((await ended)[0],0)
  assert.equal(calls().length,2)
})

test('a dead executor leaves a failed turn, no replay, and a resumable provider binding',async t=>{
  const {run,calls}=fixture(t)
  await run(`
    const {orcaSessionId:sid}=await send('approve',{requestId:'lost'})
    await until(sid,'waiting')
    process.exit(0)
  `)
  await run(`
    const [a]=directAgents()
    assert.equal(a.state,'failed')
    assert.equal(a.hasPendingQuestion,false)
    assert.equal((await send('approve',{requestId:'lost'})).state,'failed')
    await send('continue',{sid:a.orcaSessionId})
    await until(a.orcaSessionId,'done')
  `)
  assert.equal(calls().length,2)
})

test('deadline, adapter failure and missing provider ID fail closed',async t=>{
  const {run}=fixture(t)
  await run(`
    process.env.MINDFLOW_DIRECT_TIMEOUT_MS='120'
    for (const prompt of ['block','fail','missing']) {
      const {orcaSessionId:sid}=await send(prompt)
      const h=await until(sid,'failed')
      assert.doesNotMatch(JSON.stringify(h),/sensitive diagnostic/)
      assert.ok(h.failureKey)
      if(prompt==='block') assert.match(h.lastError,/超时/)
      if(prompt==='missing') {
        await send('again',{sid})
        const next=await until(sid,'done')
        assert.deepEqual(next.entries.filter(e=>e.role==='user').map(e=>e.text),['missing','again'])
      }
    }
  `)
})

test('Antigravity pins cwd, honors caller cancellation, and never approves an expired question',async t=>{
  const {run,calls}=fixture(t)
  await run(`
    const controller=new AbortController()
    const node={id:'agy',agent:'antigravity',runtime:'direct',model:'test'}
    const {orcaSessionId:sid}=await send('approve',{node,signal:controller.signal})
    const {pendingQuestion:q}=await until(sid,'waiting')
    controller.abort()
    await until(sid,'interrupted')
    await assert.rejects(directAnswer(sid,q.id,'Yes'))
    await assert.rejects(send('again',{sid,node,cwd:'/'}))
    await assert.rejects(send('again',{sid}))
    await assert.rejects(send('again',{sid,node,signal:controller.signal}))
    assert.equal((await directStop(sid)).mode,'already_done')
  `)
  assert.deepEqual(calls(),[['antigravity','test',null]])
})

test('direct login errors survive restart as fixed hints without forwarding arbitrary diagnostics',async t=>{
  const {run,dir}=fixture(t)
  await run(`
    for (const prompt of ['login','legacy','untrusted']) {
      const {orcaSessionId:sid}=await send(prompt)
      const history=await until(sid,'failed')
      assert.doesNotMatch(JSON.stringify(history),/private-id|Bearer|sensitive/)
      if (prompt==='untrusted') {
        assert.equal(history.lastErrorCode,undefined)
        assert.doesNotMatch(history.lastError,/登录/)
      } else {
        assert.equal(history.lastErrorCode,'DIRECT_LOGIN_REQUIRED')
        assert.match(history.lastError,/请先在本机登录引擎/)
        assert.equal(history.entries.at(-1).text,history.lastError)
        assert.equal(history.entries.at(-1).code,history.lastErrorCode)
      }
    }
  `)
  const root=path.join(dir,'.mindflow-direct-v1')
  for (const file of fs.readdirSync(root)) assert.doesNotMatch(fs.readFileSync(path.join(root,file),'utf8'),/private-id|Bearer|sensitive/)
  await run(`
    const agents=directAgents()
    assert.doesNotMatch(JSON.stringify(agents),/private-id|Bearer|sensitive/)
    const auth=agents.filter(a=>a.lastErrorCode==='DIRECT_LOGIN_REQUIRED')
    assert.equal(auth.length,2)
    const sid=auth[0].orcaSessionId
    await send('next',{sid})
    const done=await until(sid,'done')
    assert.equal(done.lastErrorCode,undefined)
    assert.equal(done.lastError,undefined)
  `)
})

test('real RPC and runtime reduce CLI authentication failures to a safe login prompt',async t=>{
  const {dir,run}=fixture(t,{rpc:true})
  const hub=new URL('../mindflow-hub/',import.meta.url)
  for (const file of fs.readdirSync(hub).filter(name=>name.startsWith("direct-") && name.endsWith(".mjs")))
    fs.copyFileSync(new URL(file,hub),path.join(dir,file))
  fs.writeFileSync(path.join(dir,'mcp-server.mjs'),'throw Error("not expected")')
  const fake=`#!${process.execPath}
    require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
      const {id}=JSON.parse(line)
      console.log(JSON.stringify({jsonrpc:'2.0',id,error:{code:-32000,message:'Authentication required Bearer private-id'}}))
    })`
  for (const bin of ['codex','agy']) fs.writeFileSync(path.join(dir,bin),fake,{mode:0o700})
  await run(`
    process.env.PATH=process.cwd()
    for (const agent of ['codex','antigravity']) {
      const {orcaSessionId:sid}=await send('start',{node:{runtime:'direct',agent}})
      const history=await until(sid,'failed')
      assert.equal(history.lastErrorCode,'DIRECT_LOGIN_REQUIRED')
      assert.match(history.lastError,/登录/)
      assert.doesNotMatch(JSON.stringify([history,directAgents()]),/private-id|Bearer|Authentication required/)
    }
  `)
})

test('native commands preserve user input and capabilities across reload without parsing prompts',async t=>{
  const {run,calls}=fixture(t)
  await run(`
    const {orcaSessionId:sid}=await send('hidden wrapper',{command:'/help',requestId:'help'})
    const h=await until(sid,'done')
    assert.deepEqual(h.entries.map(e=>e.text),['/help','native help'])
    assert.deepEqual(h.commands,['goal','help','status'])
    assert.equal(h.commandsKnown,true)
    await send('different wrapper',{command:'/help',requestId:'help'})
    await assert.rejects(send('/help',{requestId:'help'}),/请求标识/)
    for (const command of ['/unsafe','/goalie','/model x','/status\\n/goal clear','/goal x\\n/status','/tmp/a'])
      await assert.rejects(send('wrapper',{sid,command}),/不支持/)
  `)
  await run(`
    const [{orcaSessionId:sid}]=directAgents()
    assert.deepEqual((await directHistory(sid)).commands,['goal','help','status'])
    for (const command of ['/goal hello world','/goal pause','/goal resume','/goal clear','/status']) {
      await send('hidden wrapper',{sid,command})
      const h=await until(sid,'done')
      assert.deepEqual(h.entries.slice(-2).map(e=>e.text),[command,'native '+command])
    }
    for (const prompt of ['/status','/tmp/a','context\\n/goal clear']) {
      await send(prompt,{sid})
      const h=await until(sid,'done')
      assert.deepEqual(h.entries.slice(-2).map(e=>e.text),[prompt,'onetwo'])
    }
    await send('wrapper',{sid,command:'/compact'})
    const {pendingQuestion:q}=await until(sid,'waiting')
    await assert.rejects(send('wrapper',{sid,command:'/status'}),{sessionBusy:true})
    await assert.rejects(directAnswer(sid,q.id,'/goal clear'))
    await directAnswer(sid,q.id,'No')
    assert.equal((await until(sid,'done')).entries.at(-1).text,'No')
  `)
  assert.deepEqual(calls().map(row=>row[2]),[null,null,...Array(8).fill('provider-private')])
})

test('unbound native failures are sanitized and only a new request starts the engine',async t=>{
  const {run,calls}=fixture(t)
  await run(`
    const node={id:'a',agent:'antigravity',runtime:'direct'}
    const opts={node,command:'/usage',requestId:'unsupported'}
    const {orcaSessionId:sid}=await send('wrapper',opts)
    const h=await until(sid,'failed')
    assert.equal(h.lastErrorCode,'DIRECT_COMMAND_UNSUPPORTED')
    assert.match(h.lastError,/不支持/)
    assert.equal((await send('wrapper',opts)).state,'failed')
    for (const command of ['/model','/skills']) {
      await send('wrapped',{node,sid,command})
      assert.equal((await until(sid,'failed')).lastErrorCode,'DIRECT_COMMAND_FAILED')
    }
    await send('explicit new turn',{node,sid})
    const recovered=await until(sid,'done')
    assert.equal(recovered.lastError,undefined)
    assert.equal(recovered.commandsKnown,true)
    assert.deepEqual(recovered.commands,[])
    assert.deepEqual(recovered.entries.filter(e=>e.role==='user').map(e=>e.text),['/usage','/model','/skills','explicit new turn'])
    assert.doesNotMatch(JSON.stringify(recovered),/wrapped|wrapper|sensitive|Bearer|private/)
  `)
  assert.equal(calls().length,4)
})

for (const pause of [true,false]) test('live goal '+(pause?'pause':'stop')+' cancels only the owner and requires explicit resume',async t=>{
  const {run,calls}=fixture(t)
  await run(`
    const {orcaSessionId:sid}=await send('wrapper',{command:'/goal running'})
    for(let i=0;i<100 && !(await directHistory(sid)).commandsKnown;i++) await delay(15)
    assert.equal((await directHistory(sid)).commandsKnown,true)
    const stop=${pause} ? await send('wrapper',{sid,command:'/goal pause',requestId:'pause'}) : await directStop(sid)
    assert.equal(stop.mode,'requested')
    assert.equal(hasActiveDirectTasks(),true)
    await assert.rejects(send('wrapper',{sid,command:'/goal resume'}),{sessionBusy:true})
    await until(sid,'interrupted')
    if (${pause}) await send('wrapper',{sid,command:'/goal pause',requestId:'pause'})
    await delay(250)
    assert.equal(hasActiveDirectTasks(),false)
    const stopped=await directHistory(sid)
    assert.equal(stopped.state,'interrupted')
    assert.ok(!stopped.lastError && !stopped.failureKey)
    assert.ok(!stopped.entries.some(e=>e.kind==='error'))
    assert.equal(stopped.entries.find(e=>e.name==='goal').state,'ended')
    assert.equal(stopped.entries.filter(e=>e.text==='/goal pause').length,${pause?1:0})
    assert.doesNotMatch(JSON.stringify(stopped),/late event/)
  `)
  assert.equal(calls().length,1)
  await run(`
    const [{orcaSessionId:sid}]=directAgents()
    await send('wrapper',{sid,command:'/goal resume'})
    const h=await until(sid,'done')
    assert.equal(h.entries.at(-1).text,'native /goal resume')
    await send('wrapper',{sid,command:'/goal resume'})
    await until(sid,'done')
  `)
  assert.deepEqual(calls().map(row=>row[2]),[null,'provider-private','provider-private'])
})

test('Antigravity accepts goal text only, even when a goal is running',async t=>{
  const {run,calls}=fixture(t)
  await run(`
    const node={id:'agy',runtime:'direct',agent:'antigravity'}
    const rejectControls=async sid=>{
      for (const command of ['/goal','/goal pause','/goal  resume','/goal clear','/goal\\tPAUSE']) {
        await assert.rejects(send('wrapper',{node,sid,command}),{code:'DIRECT_COMMAND_UNSUPPORTED'})
      }
    }
    await rejectControls()
    assert.equal(directAgents().length,0)
    const {orcaSessionId:sid}=await send('wrapper',{node,command:'/goal running'})
    for(let i=0;i<100 && !(await directHistory(sid)).commandsKnown;i++) await delay(15)
    assert.equal((await directHistory(sid)).commandsKnown,true)
    await rejectControls(sid)
    const live=await directHistory(sid)
    assert.equal(live.state,'working')
    assert.deepEqual(live.entries.filter(e=>e.role==='user').map(e=>e.text),['/goal running'])
    await directStop(sid)
    await until(sid,'interrupted')
    await rejectControls(sid)
    await send('wrapper',{node,sid,command:'/goal resume writing'})
    assert.equal((await until(sid,'done')).entries.at(-1).text,'native /goal resume writing')
  `)
  assert.equal(calls().length,2)
})

test('model reports persist separately from selection and busy changes wait for the next turn',async t=>{
  const {run,calls}=fixture(t)
  await run(`
    const node={id:'n',runtime:'direct',agent:'codex',model:'requested',effort:'high'}
    const {orcaSessionId:sid}=await send('approve',{node})
    const h=await until(sid,'waiting')
    assert.equal(h.actualModel,'resolved-high')
    await assert.rejects(send('report',{sid}),{sessionBusy:true,notSent:true})
    assert.equal((await directHistory(sid)).model,'requested')
    await directAnswer(sid,h.pendingQuestion.id,'No')
    await until(sid,'done')
  `)
  await run(`
    const [{orcaSessionId:sid}]=directAgents()
    assert.equal((await directHistory(sid)).actualModel,'resolved-high')
    await send('report',{sid})
    const next=await until(sid,'done')
    assert.equal(next.actualModel,'engine-default')
    assert.equal(next.model,'')
    await send('again',{sid})
    assert.equal((await until(sid,'done')).actualModel,'')
    await send('mismatch',{sid})
    const failed=await until(sid,'failed')
    assert.equal(failed.lastErrorCode,'DIRECT_MODEL_MISMATCH')
    assert.doesNotMatch(failed.lastError,/private-id/)
  `)
  assert.deepEqual(calls(),[['codex','requested',null],...Array(3).fill(['codex','','provider-private'])])
})

test('stop persisted before executor exit is interrupted without a failure card',async t=>{
  const {run}=fixture(t)
  await run(`
    const {orcaSessionId:sid}=await send('approve')
    await until(sid,'waiting')
    await directStop(sid)
    process.exit(0)
  `)
  await run(`
    const [a]=directAgents()
    assert.equal(a.state,'interrupted')
    assert.ok(!a.failureKey && !a.lastError)
    assert.ok(!(await directHistory(a.orcaSessionId)).entries.some(e=>e.kind==='error'))
  `)
})

test('browser input is explicit only and image views stay separate from adjacent assistant text',async t=>{
  const {run,dir}=fixture(t)
  fs.writeFileSync(path.join(dir,'view.png'),'fixture')
  await run(`
    const node={id:'n',agent:'codex',prompt:'old authorization'}
    const {orcaSessionId:sid}=await send('wrapped',{node})
    const h=await until(sid,'done')
    assert.equal(h.entries[1].text,'raw=')
    assert.equal(h.entries[2].imageUnavailable,true)
    await send('wrapped',{sid,browserPrompt:'explicit',vaultDir:process.cwd()})
    const {entries}=await until(sid,'done')
    assert.deepEqual(entries.slice(-3).map(e=>e.text),['raw=explicit','Viewed image','after'])
    assert.equal(entries.at(-2).images[0].attachmentDir,process.cwd()+'/attachments')
    await send('wrapped',{sid,command:'/help',browserPrompt:'explicit'})
    await until(sid,'done')
  `)
})

test('idle history ignores unrelated writers, isolates cached pages and rechecks files and recovery',async t=>{
  const {run}=fixture(t)
  await run(`
    import fs from 'node:fs'
    import path from 'node:path'
    import {graphTransaction} from './mindflow-lock.mjs'
    const sid='11111111-1111-8111-8111-111111111111'
    const dir=path.join(process.cwd(),'.mindflow-direct-v1'),file=path.join(dir,sid+'.json')
    const folder=path.join(process.cwd(),'attachments'),image=path.join(folder,'mindflow-paste-123-12345678.png')
    fs.mkdirSync(dir,{mode:0o700})
    fs.mkdirSync(folder,{mode:0o700})
    fs.writeFileSync(image,'fixture',{mode:0o600})
    const entries=Array.from({length:101},(_,i)=>({ordinal:i+1,kind:'message',role:'user',text:'row '+i}))
    entries[100].images=[{path:image}]
    const data={version:1,sid,epoch:'epoch',state:'done',cwd:process.cwd(),entries}
    function publish() {
      fs.writeFileSync(file+'.tmp',JSON.stringify(data),{mode:0o600})
      fs.renameSync(file+'.tmp',file)
    }
    publish()
    const read=()=>directHistory(sid,null,process.cwd())
    const first=await graphTransaction(dir,read)
    assert.equal(first.entries.length,100)
    assert.equal(first.entries.at(-1).images[0].unavailable,undefined)
    first.entries[0].text='mutated'
    fs.unlinkSync(image)
    const original=fs.readFileSync
    fs.readFileSync=(name,...args)=>{assert.notEqual(name,file);return original(name,...args)}
    const cached=await read()
    fs.readFileSync=original
    assert.equal(cached.entries[0].text,'row 1')
    assert.equal(cached.entries.at(-1).images[0].unavailable,true)
    assert.equal(cached.cwd,process.cwd())
    assert.equal(Object.hasOwn({...cached},'cwd'),false)
    assert.equal((await directHistory(sid,cached.cursor)).entries.length,1)
    await assert.rejects(directHistory(sid,{epoch:'other',before:2}),/历史位置/)
    entries[1].text='row 2'
    publish()
    assert.equal((await read()).entries[0].text,'row 2')
    data.state='working'
    data.active={token:'orphan'}
    publish()
    const failed=await read()
    assert.equal(failed.state,'failed')
    assert.match(failed.lastError,/未自动重发/)
    fs.unlinkSync(file)
    await assert.rejects(read(),/没有该直连会话/)
  `)
})

test('one Goal survives multiple idle windows and persists the renewed deadline without replay',async t=>{
  const {run,calls}=fixture(t)
  await run(`
    import fs from 'node:fs'
    process.env.MINDFLOW_DIRECT_TIMEOUT_MS='350'
    const opts={command:'/goal advancing',requestId:'one'}
    const {orcaSessionId:sid}=await send('wrapper',opts)
    const active=()=>JSON.parse(fs.readFileSync('.mindflow-direct-v1/'+sid+'.json')).active
    const first=active()
    await delay(600)
    assert.equal(active().token,first.token)
    assert.ok(active().deadline>first.deadline)
    const h=await until(sid,'done')
    assert.equal(h.entries.at(-1).text,'finished')
    await send('wrapper',{...opts,sid})
  `)
  assert.equal(calls().length,1)
})

test('running noise and activity during approval cannot keep a Goal alive',async t=>{
  const {run,calls}=fixture(t)
  await run(`
    process.env.MINDFLOW_DIRECT_TIMEOUT_MS='300'
    for (const command of ['/goal stalled','/goal waiting']) {
      const {orcaSessionId:sid}=await send('wrapper',{command})
      if (command.endsWith('waiting')) await until(sid,'waiting')
      const h=await until(sid,'failed')
      assert.match(h.lastError,/超时.*未自动重试/)
      assert.ok(!h.pendingQuestion)
      assert.equal(h.entries.filter(e=>e.kind==='error').length,1)
    }
  `)
  assert.equal(calls().length,2)
})

test('draining owner completes original work once while a replacement reads the same store',async t=>{
  const {run,start,calls}=fixture(t)
  const owner=start(`
    const {orcaSessionId:sid}=await send('approve',{requestId:'original'})
    const {orcaSessionId:other}=await send('block',{requestId:'other'})
    await until(sid,'waiting')
    await directStop(other)
    await until(other,'interrupted')
    assert.equal(hasActiveDirectTasks(),true)
    console.log('draining')
    const result=await until(sid,'done')
    assert.equal(result.entries.at(-1).text,'Yes')
    assert.equal(hasActiveDirectTasks(),false)
  `)
  const exit=once(owner,'exit')
  await once(owner.stdout,'data')
  await run(`
    const live=directAgents().find(a=>a.state==='waiting')
    assert.equal(hasActiveDirectTasks(),false)
    await assert.rejects(send('duplicate',{sid:live.orcaSessionId}),{sessionBusy:true})
    await directAnswer(live.orcaSessionId,live.pendingQuestion.id,'Yes')
    assert.equal(hasActiveDirectTasks(),false)
  `)
  assert.equal((await exit)[0],0)
  assert.equal(calls().length,2)
})

test('a Goal continues on its original executor through replacement startup without a resume',async t=>{
  const {run,start,calls}=fixture(t)
  const owner=start(`
    const {orcaSessionId:sid}=await send('wrapper',{command:'/goal advancing',requestId:'goal'})
    assert.equal(hasActiveDirectTasks(),true)
    console.log('ready')
    const result=await until(sid,'done')
    assert.equal(result.entries.at(-1).text,'finished')
    assert.equal(hasActiveDirectTasks(),false)
  `)
  const exit=once(owner,'exit')
  await once(owner.stdout,'data')
  await run(`
    const [live]=directAgents()
    assert.equal(live.state,'working')
    assert.equal(hasActiveDirectTasks(),false)
    const final=await until(live.orcaSessionId,'done')
    assert.equal(final.entries.filter(e=>e.role==='user').length,1)
    assert.equal(final.entries.at(-1).text,'finished')
  `)
  assert.equal((await exit)[0],0)
  assert.equal(calls().length,1)
})

test('a new Codex turn keeps earlier errors in history only and gets its own failure identity',async t=>{
  const {run,calls}=fixture(t)
  await run(`
    const {orcaSessionId:sid}=await send('fail')
    const first=await until(sid,'failed')
    assert.ok(first.failureKey)
    assert.equal(directAgents()[0].failureKey,first.failureKey)
    await send('block',{sid})
    await new Promise(resolve=>setImmediate(resolve))
    const current=await until(sid,'working')
    assert.equal(current.entries.filter(e=>e.kind==='error').length,1)
    for (const row of [current,directAgents()[0]]) {
      assert.equal(row.state,'working')
      assert.equal(row.lastError,undefined)
      assert.equal(row.lastErrorCode,undefined)
      assert.equal(row.failureKey,undefined)
    }
    await directStop(sid)
    await until(sid,'interrupted')
    await send('fail',{sid})
    const next=await until(sid,'failed')
    assert.equal(next.lastError,first.lastError)
    assert.notEqual(next.failureKey,first.failureKey)
    assert.equal(next.entries.filter(e=>e.kind==='error').length,2)
  `)
  assert.equal(calls().length,3)
})

test('completed history batches bounded older pages, isolates clones and invalidates on replacement',async t=>{
  const {run}=fixture(t)
  await run(`
    import fs from 'node:fs'
    const dir=process.env.HOME+'/.mindflow-direct-v1'
    fs.mkdirSync(dir,{mode:0o700})
    const sid='11111111-1111-8111-8111-111111111111',file=dir+'/'+sid+'.json'
    const entries=Array.from({length:33000},(_,i)=>({ordinal:i+1,kind:'tool',name:'step',state:'completed'}))
    const data={version:1,sid,agent:'codex',epoch:'one',state:'done',cwd:process.cwd(),entries}
    const publish=()=>{
      fs.writeFileSync(file+'.tmp',JSON.stringify(data),{mode:0o600})
      fs.renameSync(file+'.tmp',file)
    }
    publish()
    const original=fs.readFileSync
    let reads=0
    fs.readFileSync=(name,...args)=>{
      if (name===file) reads++
      return original(name,...args)
    }
    const read=cursor=>directHistory(sid,cursor,process.cwd(),{readOnly:true})
    const head=await read()
    let page=head
    for (let i=1;i<=3;i++) {
      page=await read(page.cursor)
      assert.equal(page.entries.length,100)
      assert.equal(page.entries.at(-1).ordinal,33000-i*100)
    }
    assert.equal(reads,1)
    page.entries[0].name='modified'
    assert.equal((await read({epoch:'one',before:32701})).entries[0].name,'step')
    assert.equal(reads,1)
    const next=await read(page.cursor)
    await read(next.cursor)
    await read()
    assert.equal(reads,2)
    await assert.rejects(read({epoch:'one',before:String(next.cursor.before)}),/历史位置/)
    await assert.rejects(read({...next.cursor,epoch:'stale'}),/历史位置/)
    entries[32800].name='edit'
    publish()
    assert.equal((await read(head.cursor)).entries[0].name,'edit')
    fs.chmodSync(file,0o644)
    await assert.rejects(read(head.cursor),/权限/)
    fs.chmodSync(file,0o600)
    data.epoch='two'
    publish()
    await assert.rejects(read(head.cursor),/历史位置/)
    // Two individually small pages together exceed the single cache budget.
    for (const i of [32800,32900]) entries[i].text='x'.repeat(300000)
    publish()
    const large=await read(), count=reads
    await read(large.cursor)
    await read()
    assert.equal(reads,count+1)
    data.state='working'
    data.active={token:'owner'}
    publish()
    const start=reads
    await read(large.cursor)
    await read(large.cursor)
    assert.equal(reads,start+2)
    assert.equal(JSON.parse(original(file,'utf8')).state,'working')
  `)
})
