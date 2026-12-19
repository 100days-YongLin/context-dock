import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {readOrcaHistory} from '../mindflow-hub/history.mjs'
import {createMessageQueue} from '../mindflow-hub/queue.mjs'
import {correlation} from '../mindflow-hub/direct-delivery-proof.mjs'
import {hubDispatch,recheckSessions,recordDispatchError,sendVerified,verifyDelivery} from '../mindflow-hub/delivery.mjs'

function graph(sid,host='local') {
  const nodes=['one','two'].map(id=>({id,host,orcaSessionId:sid}))
  const state={pages:[{id:'p',nodes}]}
  const live={orcaSessionId:sid,state:'done',...(host==='local'?{_hostKey:host}:{_workerId:host})}
  const options={read:()=>state,save:fn=>fn(state),agents:new Map([[sid,live]])}
  return {state,nodes,live,options}
}

const sqlTest={skip:!fs.existsSync('/usr/bin/sqlite3')}
function dbFixture(t,sid) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'receipt-proof-'))
  const env=process.env
  process.env={...env,HOME:dir,ORCA_USER_DATA_PATH:dir,CONTEXT_DOCK_DISABLE_ORCA_DB:'0',ORCA_PLUGIN_CHECK:''}
  t.after(()=>{process.env=env;fs.rmSync(dir,{recursive:true,force:true})})
  const sql=(query,name='agent-session-domain.db')=>execFileSync('/usr/bin/sqlite3',[path.join(dir,name),query])
  sql(`CREATE TABLE agent_session_command_receipts(operation_id,session_id,status,result_json);
    CREATE TABLE journal_chat_state(session_id,epoch);
    CREATE TABLE journal_submission_attempts(session_id,epoch,message_id,current,submitted_sequence,dispatch_state);
    CREATE TABLE journal_queue_cards(session_id,epoch,message_id,state);
    CREATE TABLE journal_items(session_id,epoch,ordinal,sequence,kind,payload_json);
    INSERT INTO journal_chat_state VALUES('${sid}','epoch');
    INSERT INTO agent_session_command_receipts VALUES
      ('op','${sid}','accepted','{"kind":"queued-draft","messageId":"original"}'),
      ('other','${sid}','accepted','{"kind":"queued-draft","messageId":"later"}');
    INSERT INTO journal_queue_cards VALUES('${sid}','epoch','original','waiting'),('${sid}','epoch','later','dispatched');`)
  return sql
}

for (const lost of [false,true]) test('recover '+(lost?'lost mutation reply':'queued draft')+' only from original journal proof, after restart',sqlTest,async t=>{
  const sid=lost?'lost':'queued'
  const {state,options}=graph(sid)
  const sql=dbFixture(t,sid)
  const requestId='12345678-1234-4321-a234-123456789abc'
  const receipt={status:'accepted',receipt:{requestId,orcaSessionId:sid,delivery:'admitted_queued',
    chat:{sessionId:sid,epoch:'epoch',operationId:'op'}}}
  let calls=0,now=Date.now()
  t.mock.method(Date,'now',()=>now+=30000)
  const run=async args=>{
    if (args[1]==='read') return {entries:[]}
    calls++
    if (lost) throw Object.assign(Error('secret'),{code:'operation_unknown',orchestrationRequestId:requestId})
    return receipt
  }
  let proof
  await assert.rejects(sendVerified(run,['agent','send','orca_session_id:'+sid,'secret']),e=>{
    recordDispatchError(options.save,sid,e)
    proof=e.deliveryProof
    return !!proof
  })
  const restored=JSON.parse(JSON.stringify(state))
  const nodes=restored.pages[0].nodes
  assert.ok(nodes.every(n=>n.sessionBlocked && n.recovery.state==='checking'))
  assert.doesNotMatch(JSON.stringify(nodes),/operationId|requestId|epoch|secret|proofId/)
  assert.doesNotMatch(JSON.stringify(restored),/secret/)
  const check=()=>verifyDelivery({orcaSessionId:sid,proof})
  if (lost) {
    assert.equal((await check()).delivery,'unknown')
    sql(`CREATE TABLE mutation_receipts(request_id,method,state,receipt);
      INSERT INTO mutation_receipts VALUES('${requestId}','agent.send','completed','${JSON.stringify(receipt)}');`,'orchestration.db')
  }
  assert.equal((await check()).delivery,'queued')
  assert.equal((await verifyDelivery({orcaSessionId:'wrong',proof})).delivery,'unknown')
  sql("UPDATE journal_queue_cards SET state='dispatched' WHERE message_id='original'")
  sql("UPDATE journal_queue_cards SET state='waiting' WHERE message_id='later'")
  assert.equal((await check()).delivery,'queued')
  sql("UPDATE journal_queue_cards SET state='withdrawn' WHERE message_id='later'")
  const recheck=()=>recheckSessions({...options,read:()=>restored,save:fn=>fn(restored)})
  await Promise.all([recheck(),recheck()])
  await recheck()
  assert.equal(calls,1)
  for (const node of nodes) {
    assert.equal(node.queueRevision,2)
    assert.ok(!node.sessionBlocked && !node.queuePaused && !node.recovery)
  }
})

async function hub(sid,setup=()=>{}) {
  const fixture=graph(sid,'mac')
  const {nodes,options}=fixture
  setup(nodes)
  const proof=correlation(sid,{sessionId:sid,epoch:'e',operationId:'op'})
  const send=hubDispatch({...options,changed(){},dispatch:async()=>{
    throw Object.assign(Error('Orca 投递结果未知'),{deliveryProof:{...proof,text:'secret'}})
  }})
  await assert.rejects(send('mac','runNode',{node:nodes[0]}),/未知/)
  assert.doesNotMatch(JSON.stringify(fixture.state),/secret/)
  return fixture
}
const confirmed=(host,{orcaSessionId,proof})=>({workerId:host,orcaSessionId,proofId:proof.id,delivery:'confirmed'})

test('Hub only clears matching evidence and never retries ambiguous or explicitly returned runs',async()=>{
  for (const [key,override] of Object.entries({
    host:{workerId:'wrong'},session:{orcaSessionId:'other'},wrong:{proofId:'wrong'},
    queued:{delivery:'queued'},unknown:{delivery:'unknown'},returned:{delivery:'returned'},ok:{}
  })) {
    const {nodes,options}=await hub('case-'+key)
    let probes=0
    const check=()=>recheckSessions({...options,probe:async(...args)=>{
      probes++
      return {...confirmed(...args),...override}
    }})
    await Promise.all([check(),check()])
    assert.equal(probes,1)
    for (const n of nodes) {
      assert.equal(!!n.sessionBlocked,key!=='ok')
      assert.equal(n.recovery?.state,key==='ok'?undefined:'failed')
      if (key==='returned') assert.equal(n.sessionBlockCause,'returned')
    }
  }
})

test('manual pause, queued copy, changed binding or stop during the read always wins',async()=>{
  for (const kind of ['manual','copy','stop','edit','bind','pending']) {
    const {nodes,options,live}=await hub(kind,([n])=>{
      if (kind==='manual') n.queuePaused=true
      if (kind==='copy') n.messageQueue=[{id:'q_duplicate',text:'old'}]
    })
    if (kind==='pending') live.hasPendingQueue=true
    const queue=createMessageQueue({...options,send:()=>assert.fail('must not resend')})
    let calls=0
    await recheckSessions({...options,probe:async(...args)=>{
      calls++
      if (kind==='stop') queue.setPaused({pageId:'p',nodeId:'one'},true)
      if (kind==='edit') await queue.mutate({op:'enqueue',pageId:'p',nodeId:'two',text:'copy'})
      if (kind==='bind') nodes[1].orcaSessionId='other'
      return confirmed(...args)
    }})
    assert.equal(calls,['manual','copy','pending'].includes(kind)?0:1)
    assert.ok(nodes.every(n=>n.sessionBlocked && n.queuePaused))
  }
})

test('network retries require explicit non-delivery and are bounded',async()=>{
  for (const [notSent,code,total] of [[true,'ECONNRESET',3],[false,'ECONNRESET',1],[true,'refused',1]]) {
    let count=0
    const run=async args=>{
      if (args[1]==='read') return {entries:[]}
      count++
      throw Object.assign(Error('network'),{code,notSent})
    }
    await assert.rejects(sendVerified(run,['agent','send','orca_session_id:x','hello','--environment','fake']))
    assert.equal(count,total)
  }
})

test('CLI terminal roleless error overrides done but an older failure never overrides a later answer',async()=>{
  const entries=[{role:'user',text:'question'},{kind:'error',ordinal:7,text:'failure Bearer sensitive'}]
  const read=()=>readOrcaHistory(async()=>({entries,state:'done'}),'sid',null,'fixture')
  const failed=await read()
  assert.equal(failed.state,'failed')
  assert.equal(failed.failureKey,(await read()).failureKey)
  assert.doesNotMatch(JSON.stringify(failed),/sensitive/)
  assert.equal(failed.journal.errorEntry.ordinal,7)
  entries.push({role:'assistant',text:'new'})
  assert.equal((await read()).state,'done')
})

test('Codex signed out during explicit model/list gives login guidance before any turn',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'model-login-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  fs.writeFileSync(path.join(dir,'codex'),`#!${process.execPath}
    require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
      const {id,method}=JSON.parse(line)
      if (id==null) return
      require('node:fs').appendFileSync('methods',method+'\\n')
      const out=method==='initialize'?{result:{}}:{error:{code:-32000,message:'Authentication required Bearer private'}}
      console.log(JSON.stringify({jsonrpc:'2.0',id,...out}))
    })`,{mode:0o700})
  const runtime=new URL('../mindflow-hub/direct-runtime.mjs',import.meta.url).href
  execFileSync(process.execPath,['--input-type=module','-e',`
    import {directSend,directHistory} from '${runtime}'
    import assert from 'node:assert/strict'
    import {setTimeout as delay} from 'node:timers/promises'
    const {orcaSessionId:sid}=await directSend({node:{id:'n',agent:'codex',runtime:'direct',model:'explicit'},prompt:'test',cwd:process.cwd()})
    let h
    do { await delay(30);h=await directHistory(sid) } while (h.state==='working')
    assert.equal(h.state,'failed')
    assert.equal(h.lastErrorCode,'DIRECT_LOGIN_REQUIRED')
    assert.match(h.lastError,/登录/)
    assert.doesNotMatch(JSON.stringify(h),/Bearer|private/)
  `],{cwd:dir,env:{HOME:dir,PATH:dir},timeout:35000})
  assert.equal(fs.readFileSync(path.join(dir,'methods'),'utf8'),'initialize\nmodel/list\n')
})
