import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {spawnSync} from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {digest} from '../mindflow-hub/direct-orca-archive.mjs'
import {directHistory,isDirectSid} from '../mindflow-hub/direct-runtime.mjs'

const read=file=>JSON.parse(fs.readFileSync(file,'utf8'))
const write=(file,data)=>fs.writeFileSync(file,JSON.stringify(data))
function fixture(t) {
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'offline-import-'))
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}))
  const root=path.join(home,'archive'),store=path.join(home,'.mindflow-direct-v1')
  const plan=path.join(home,'plan'),host='sample-device',sourceSid=randomUUID(),epoch=randomUUID()
  const item={pageId:'page',nodeId:'node',host,sourceSid,agent:'codex',model:'default',effort:'high',cwd:home}
  const bytes='GIF89a',name=digest(bytes)+'.gif',original='/fake/photo.gif'
  const dir=path.join(root,sourceSid),attachment=path.join(dir,'attachments',name)
  fs.mkdirSync(path.dirname(attachment),{recursive:true,mode:0o700})
  fs.writeFileSync(attachment,bytes)
  const session={epoch,busy:false,count:101,missing:0,files:[name],pages:{}}
  const manifest={version:1,source:'orca',profile:'fixture',createdAt:new Date().toISOString(),host,sessions:{[sourceSid]:session}}
  function page(key,entries,cursor=null) {
    const raw=JSON.stringify({orcaSessionId:sourceSid,epoch,entries,cursor})
    session.pages[key]=digest(raw)
    fs.writeFileSync(path.join(dir,key+'.json'),raw)
  }
  page('latest',Array.from({length:100},(_,i)=>({ordinal:10+i,kind:'message',role:'assistant',text:'answer-'+i})),{epoch,before:10})
  page('10',[{ordinal:2,kind:'message',role:'user',text:'private-message\n- [附图 1: photo] '+original,
    images:[{path:original}],archiveAttachments:[{original,file:name}]}])
  function seal() {
    write(path.join(root,'manifest.json'),manifest)
    fs.writeFileSync(path.join(root,'SHA256'),digest(JSON.stringify(manifest)))
  }
  seal()
  function run(items=[item],{apply=true,out=path.join(home,randomUUID()),device=host,ok=true}={}) {
    write(plan,{version:1,items})
    const r=spawnSync(process.execPath,['scripts/import-orca-direct.mjs','--archive',root,'--plan',plan,
      '--host',device,'--out',out,...(apply?['--apply']:[])],{encoding:'utf8',env:{HOME:home}})
    assert.equal(r.status,ok?0:1,r.stderr)
    for (const secret of [sourceSid,home,'private-message','answer-','secret-token',name,host])
      assert.ok(!(r.stdout+r.stderr).includes(secret))
    const rows=r.stdout.trim().split('\n').filter(Boolean).map(line=>JSON.parse(line))
    return {out,statuses:rows.slice(0,-1).map(row=>row.status),receipt:apply && ok?read(out):null}
  }
  return {home,root,store,item,session,seal,run,epoch,name,attachment,dir}
}

test('preview has no writes, apply preserves paginated direct history and detached attachments',async t=>{
  const {home,root,store,item,run,epoch,name}=fixture(t)
  const preview=run(undefined,{apply:false})
  assert.deepEqual(preview.statuses,['ready'])
  assert.ok(!fs.existsSync(store) && !fs.existsSync(preview.out))
  const empty={...item,nodeId:'empty',sourceSid:''}
  const {out,receipt}=run([{...item,providerId:'secret-token',messages:['private-message']},empty])
  const sid=receipt.items[0].sid
  assert.ok(isDirectSid(sid) && sid!==item.sourceSid)
  assert.deepEqual(receipt,{version:1,items:[{...item,sid},{...empty,sid:''}]})
  assert.equal(fs.statSync(out).mode & 0o077,0)
  const record=read(path.join(store,sid+'.json'))
  assert.deepEqual(record.migration,{host:item.host,sourceSid:item.sourceSid,epoch,entryCount:101,files:[name]})
  assert.equal(record.model,item.model)
  assert.equal(record.effort,item.effort)
  assert.deepEqual(record.requests,{})
  assert.ok(!record.providerId && !record.active && !record.pendingQuestion && record.epoch!==epoch)
  fs.renameSync(root,root+'-offline')
  const old=process.env.HOME
  process.env.HOME=home
  t.after(()=>{if (old===undefined) delete process.env.HOME;else process.env.HOME=old})
  const latest=await directHistory(sid)
  assert.equal(latest.state,'done')
  assert.equal(latest.entries.at(-1).ordinal,101)
  assert.equal(latest.entries.at(-1).text,'answer-99')
  const first=(await directHistory(sid,latest.cursor)).entries[0]
  assert.equal(first.ordinal,1)
  const target=path.join(store,sid,'attachments',name)
  assert.equal(first.images[0].path,target)
  assert.equal(first.archiveAttachments[0].path,target)
  assert.ok(first.text.endsWith(target))
  assert.equal(fs.readFileSync(target,'utf8'),'GIF89a')
})

test('repeat import keeps newer direct turns and never recovers an active executor or replaces output',t=>{
  const {run,store,item}=fixture(t)
  const {receipt,out}=run()
  const file=path.join(store,receipt.items[0].sid+'.json')
  const record=read(file)
  record.entries.push({ordinal:102,kind:'message',role:'user',text:'new'})
  record.providerId='new-engine'
  write(file,record)
  assert.deepEqual(run().receipt,receipt)
  assert.deepEqual(run(undefined,{out}).statuses,['reused'])
  assert.deepEqual(read(file),record)
  run([],{out,ok:false})
  assert.deepEqual(read(out),receipt)
  assert.deepEqual(run([{...item,agent:'antigravity'}]).statuses,['conflict'])
  record.active={start:102}
  write(file,record)
  assert.deepEqual(run().statuses,['busy'])
  assert.deepEqual(read(file),record)
  fs.writeFileSync(file,'broken')
  assert.deepEqual(run().receipt.items,[])
  assert.equal(fs.readFileSync(file,'utf8'),'broken')
})

test('rejects foreign, ambiguous, missing and busy sources without producing bindings',t=>{
  const {run,store,item,session,seal}=fixture(t)
  run(undefined,{device:'another',ok:false})
  const batch=run([{...item,host:'another'},{...item,nodeId:'miss',sourceSid:randomUUID()},
    {...item,sourceSid:'../invalid'},item,{...item,nodeId:'alias'}])
  assert.deepEqual(batch.statuses,['wrong-host','missing','invalid','duplicate','duplicate'])
  assert.deepEqual(batch.receipt,{version:1,items:[]})
  session.busy=true
  seal()
  assert.deepEqual(run().statuses,['busy'])
  session.busy=false
  session.missing=1
  seal()
  assert.deepEqual(run().statuses,['missing-attachment'])
  assert.ok(!fs.existsSync(store))
})

test('verifies older pages, attachment bytes and links before publishing a session',t=>{
  const {run,attachment,dir,store}=fixture(t)
  const page=path.join(dir,'10.json'),raw=fs.readFileSync(page)
  fs.writeFileSync(page,'{}')
  assert.deepEqual(run().receipt.items,[])
  fs.writeFileSync(page,raw)
  fs.writeFileSync(attachment,'damaged')
  assert.deepEqual(run().receipt.items,[])
  fs.renameSync(attachment,attachment+'.bak')
  fs.writeFileSync(attachment+'.bak','GIF89a')
  fs.symlinkSync(attachment+'.bak',attachment)
  assert.deepEqual(run().receipt.items,[])
  assert.ok(!fs.existsSync(store))
})
