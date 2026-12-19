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
export async function runProvider({agent,model,prompt,providerId,onSession,onEvent,onQuestion,signal}) {
  fs.appendFileSync('calls',JSON.stringify([agent,model,providerId])+'\\n')
  if (prompt==='missing') return
  onSession(providerId || 'provider-private')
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
function fixture(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'direct-runtime-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  for (const file of ['direct-runtime','direct-store','mindflow-lock'])
    fs.copyFileSync(new URL('../mindflow-hub/'+file+'.mjs',import.meta.url),path.join(dir,file+'.mjs'))
  fs.writeFileSync(path.join(dir,'direct-provider.mjs'),provider)
  const options={cwd:dir,env:{HOME:dir,PATH:'',MINDFLOW_DIRECT_TIMEOUT_MS:'10000'},timeout:15000}
  const args=code=>['--input-type=module','-e',`
    import {directAgents,directSend,directHistory,directAnswer,directStop,isDirectSid} from './direct-runtime.mjs'
    import assert from 'node:assert/strict'
    import {setTimeout as delay} from 'node:timers/promises'
    const send=(prompt,opts={})=>directSend({node:{id:'n',runtime:'direct',agent:'codex',model:'default'},cwd:process.cwd(),prompt,...opts})
    const until=async(sid,state)=>{
      for(let i=0;i<300;i++) {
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
    const {orcaSessionId:sid}=await send('approve',{requestId:'approve'})
    await until(sid,'waiting')
    console.log('ready')
    assert.equal((await until(sid,'done')).entries.at(-1).text,'No')
    await send('block',{sid})
    await until(sid,'interrupted')
  `)
  const ended=once(owner,'exit')
  await once(owner.stdout,'data')
  await run(`
    const [{orcaSessionId:sid,pendingQuestion:q}]=directAgents()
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
      if(prompt==='missing') await assert.rejects(send('again',{sid}))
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
  const {dir,run}=fixture(t)
  for (const file of ['direct-provider','direct-rpc','direct-agy','direct-codex'])
    fs.copyFileSync(new URL('../mindflow-hub/'+file+'.mjs',import.meta.url),path.join(dir,file+'.mjs'))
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
