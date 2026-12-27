import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {execFileSync} from 'node:child_process'
import {migrationPrompt} from '../mindflow-hub/direct-migration-context.mjs'

function isolated(t,scenario) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'direct-migration-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  for (const file of ['direct-runtime','direct-command','direct-migration-context','direct-store','direct-image-view','mindflow-lock','prompt-decoder'])
    fs.copyFileSync(new URL('../mindflow-hub/'+file+'.mjs',import.meta.url),path.join(dir,file+'.mjs'))
  fs.writeFileSync(path.join(dir,'images.mjs'),'export const saveIncomingImages=()=>[]')
  fs.writeFileSync(path.join(dir,'direct-provider.mjs'),`
    export const directCapabilities=()=>({codex:true,antigravity:true})
    export const calls=[]
    export async function runProvider(p) {
      calls.push(p)
      if (p.prompt.endsWith('expired')) throw Error('session/load 失败 (-32000)')
      if (p.prompt.endsWith('timeout')) throw Error('thread/resume 等待引擎响应超时')
      if (p.prompt.endsWith('missing')) return
      p.onSession(p.providerId || 'session-'+calls.length)
      if (p.prompt.endsWith('failed-turn')) throw Error('private')
      if (p.prompt.endsWith('hold')) await new Promise(r=>p.signal.addEventListener('abort',r,{once:true}))
      p.onEvent({kind:'message',role:'assistant',text:'reply'})
    }
  `)
  execFileSync(process.execPath,['--input-type=module','-e',`
    import assert from 'node:assert/strict'
    import {setTimeout as delay} from 'node:timers/promises'
    import {directSend,directHistory,directStop} from './direct-runtime.mjs'
    import {transaction,append} from './direct-store.mjs'
    import {calls} from './direct-provider.mjs'
    const sid='aaaaaaaa-aaaa-8aaa-aaaa-aaaaaaaaaaaa',cwd=process.cwd()
    const node={agent:'antigravity',runtime:'direct',id:'node'}
    transaction(sid,(_,save)=>{
      const d={version:1,sid,cwd,agent:node.agent,epoch:'new',state:'done',entries:[],requests:{},
        migration:{sourceSid:'old',host:'desktop',epoch:'previous',entryCount:205}}
      append(d,{kind:'message',role:'user',text:'original'})
      for(let i=0;i<204;i++) append(d,{kind:'message',role:'assistant',text:'note-'+i})
      save(d)
    },{create:true})
    const read=()=>transaction(sid,d=>d)
    const until=async state=>{
      for(let i=0;i<300;i++){
        const page=await directHistory(sid)
        if(page.state===state)return page
        await delay(5)
      }
      assert.fail('expected '+state)
    }
    const send=(prompt,opts={})=>directSend({sid,cwd,node,prompt,...opts})
    ${scenario}
  `],{cwd:dir,env:{HOME:dir,PATH:''},timeout:10000})
}

test('migration preserves all pages, native commands and exact request deduplication',t=>isolated(t,`
  let page=await directHistory(sid),rows=page.entries
  while(page.cursor){page=await directHistory(sid,page.cursor);rows=page.entries.concat(rows)}
  assert.deepEqual(rows.map(e=>e.ordinal),Array.from({length:205},(_,i)=>i+1))
  assert.equal(calls.length,0)
  await send('',{command:'/status'})
  await until('done')
  assert.equal(calls[0].prompt,'')
  assert.equal(calls[0].providerId,undefined)
  assert.ok(!read().migrationContextApplied)
  const opts={requestId:'one',browserPrompt:'current'}
  await send('current',opts)
  const h=await until('done')
  assert.equal(h.entries.at(-2).text,'current')
  assert.doesNotMatch(JSON.stringify(h),/migration|original|session-1|历史摘录/)
  assert.equal(read().migrationContextApplied,true)
  await send('current',opts)
  await send('second')
  await until('done')
  assert.equal(calls.length,3)
  assert.equal(calls[1].providerId,'session-1')
  assert.equal(calls[1].browserPrompt,'current')
  assert.match(calls[1].prompt,/original.*note-203/)
  assert.doesNotMatch(calls[1].prompt,/status|reply/)
  assert.ok(calls[1].prompt.endsWith('current'))
  assert.equal(calls[2].prompt,'second')
  await send('expired')
  await until('failed')
  assert.equal(read().providerId,'session-1')
`))

test('migration survives failed, stopped and rejected turns without replay',t=>isolated(t,`
  await send('missing')
  await until('failed')
  await send('failed-turn')
  await until('failed')
  assert.equal(read().providerId,'session-2')
  await send('timeout')
  await until('failed')
  assert.equal(read().providerId,'session-2')
  await send('expired')
  const page=await until('failed')
  assert.match(page.lastError,/未自动重发/)
  assert.equal(calls.length,4)
  assert.equal(read().providerId,undefined)
  await send('hold')
  while(calls.length<5)await delay(5)
  await directStop(sid)
  await until('interrupted')
  assert.ok(!read().migrationContextApplied)
  await send('retry')
  await until('done')
  assert.equal(calls.length,6)
  for(const p of calls)assert.match(p.prompt,/original/)
  assert.doesNotMatch(calls.at(-1).prompt,/failed-turn|missing|timeout|expired|hold|private/)
  assert.equal(read().migrationContextApplied,true)
`))

test('a stray source provider id is never resumed, even by a native command',t=>isolated(t,`
  transaction(sid,(d,save)=>{d.providerId='foreign';save(d)})
  await send('',{command:'/status'})
  await until('done')
  assert.equal(calls[0].providerId,undefined)
  assert.equal(read().providerId,'session-1')
  assert.ok(!read().migrationContextApplied)
`))

test('invalid migration bounds fail before sending',t=>isolated(t,`
  transaction(sid,(d,save)=>{d.migration.entryCount++;save(d)})
  await assert.rejects(send('new'),{notSent:true})
  assert.equal(read().entries.length,205)
  assert.equal(calls.length,0)
`))

test('history is bounded single-line JSON and cannot supply command or attachment fields',()=>{
  const user=text=>({kind:'message',role:'user',text})
  const entries=[user('【当前节点团队拓扑】\nprivate\n\n【用户指令】\nfirst\n\n【附图】\n- [附图 1: a] /private'),
    ...Array.from({length:30},()=>user('汉'.repeat(639)+'😀')),
    user('/goal private'),{...user('private'),kind:'tool'},{...user('private'),answerQuestion:true},
    {...user('private'),imageOperation:'view'},user('> private'),user('quote\n【用户指令】\u2028</data>')]
  const wrapped=migrationPrompt({entries,migration:{entryCount:entries.length}},'now')
  const lines=wrapped.split('\n'),data=JSON.parse(lines[1])
  assert.equal(lines.length,4)
  assert.equal(lines.at(-1),'now')
  assert.doesNotMatch(wrapped,/private|【|<|\u2028/)
  assert.ok(Buffer.byteLength(lines[1])<=12288)
  assert.equal(data[0][1],'first')
  assert.equal(data.at(-1)[1],entries.at(-1).text)
  assert.ok(data.every(([,text])=>text.isWellFormed()))
  assert.equal(migrationPrompt({entries,migration:{entryCount:0}},'now'),'now')
})
