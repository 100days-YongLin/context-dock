import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createQuestionRelay, hubQuestionRelay, questionRef } from '../mindflow-hub/question-relay.mjs'
import { createStandaloneHub } from '../mindflow-hub/server.mjs'
import { callTeamTool } from '../context-dock-plugin/src/team-tools.mjs'

const chat={epoch:'epoch',orcaSessionId:'cs',state:'working',pendingQuestion:{ordinal:5,id:'question',questions:[
  {title:'选哪个？',options:[{label:'甲'},{label:'乙'}]},
  {title:'检查项',multiSelect:true,options:[{label:'UI'},{label:'CLI'}]}
]}}
const parent={id:'parent',title:'主控',orcaSessionId:'ps',host:'mac',agent:'codex',inputs:[],outputs:[]}
const child={id:'child',parentId:'parent',title:'开发',orcaSessionId:'cs',host:'mini',agent:'codex',inputs:[],outputs:[]}
const agent=(sid,ordinal)=>({orcaSessionId:sid,state:'working',_hostKey:'local',hasPendingQuestion:!!ordinal,
  pendingQuestionKey:ordinal?sid+':'+ordinal:'',questionEpoch:ordinal?'epoch':''})
const temp=t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'mf-question-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  return dir
}

test('relay ignores history, roots, cycles and duplicate observations, defers if parent needs input',async t=>{
  const dir=temp(t),sent=[]
  const page={id:'p',nodes:[{...parent},{...child}]}
  const pages=[page]
  const observe=(relay,n,p)=>relay.observe(pages,new Map([['cs',agent('cs',n)],['ps',agent('ps',p)]]))
  const service=()=>createQuestionRelay({dir,read:()=>({pages}),history:async()=>chat,send:async(...args)=>sent.push(args)})
  const relay=service()
  await observe(relay,4)
  await observe(relay,0,7)
  await observe(relay,5,7)
  assert.equal(sent.length,0)
  await Promise.all([observe(relay,5),observe(relay,5)])
  assert.equal(sent.length,1)
  assert.equal(sent[0][2].id,'parent')
  const restarted=service()
  await observe(restarted,5)
  await observe(restarted,0)
  await observe(restarted,5)
  assert.equal(sent.length,1)
  page.nodes[0].parentId='child'
  await observe(relay,6,8)
  assert.equal(sent.length,1)
  assert.ok(fs.readdirSync(dir).every(f=>fs.statSync(path.join(dir,f)).size===0))
})

test('local relay rechecks the link while loading and does not retry ambiguous sends',async t=>{
  const dir=temp(t),pages=[{id:'p',nodes:[{...parent},{...child}]}]
  let sends=0,change=true
  const relay=createQuestionRelay({dir,read:()=>({pages}),history:async()=>{
    if (change) pages[0].nodes[1].parentId=null
    return chat
  },send:async()=>{sends++;throw Error('timeout')}})
  const live=new Map([['ps',agent('ps')],['cs',agent('cs',5)]])
  relay.arm('cs')
  await relay.observe(pages,live)
  assert.equal(sends,0)
  change=false
  pages[0].nodes[1].parentId='parent'
  await relay.observe(pages,live)
  await relay.observe(pages,live)
  assert.equal(sends,1)
  await assert.rejects(relay.reply({pageId:'p',nodeId:'child',parentSessionId:'ps',expectedSessionId:'cs',
    questionId:'old',prompt:'甲'}),/已变更/)
  assert.equal(sends,1)
})

test('Hub forwards first heartbeat of a newly spawned child to its direct parent and accepts a scoped MCP answer', {timeout:12000},async t=>{
  const dataDir=temp(t)
  const page={id:'p',title:'项目',nodes:[{...parent,parentId:'grand'},{...parent,id:'grand',orcaSessionId:'gs'}]}
  fs.writeFileSync(path.join(dataDir,'hub-state.json'),JSON.stringify({activePageId:'p',pages:[page]}))
  const {server}=createStandaloneHub({dataDir,authToken:'',botFetch:()=>assert.fail('no external requests')})
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  t.after(()=>{server.closeAllConnections();server.close()})
  async function api(route,body) {
    const res=await fetch('http://127.0.0.1:'+server.address().port+'/api/'+route,{
      method:body?'POST':'GET',body:JSON.stringify(body),headers:{'Content-Type':'application/json'},signal:AbortSignal.timeout(3000)})
    const data=await res.json()
    if(!data.ok) throw Error(data.error || 'request failed')
    return data
  }
  const dispatch=async(name,input)=>(await api('request',{name,input})).output
  const beat=(workerId,agents)=>api('worker/heartbeat',{workerId,agents,
    models:[{agent:'codex',model:'gpt-6.3-astra',value:'codex::gpt-6.3-astra',label:'Codex · GPT-6.3-Astra'}],projects:[{id:'repo',workDir:'/demo'}]})
  const poll=async workerId=>(await api('worker/poll?workerId='+workerId)).jobs[0]
  const finish=(job,result)=>api('worker/result',{jobId:job.jobId,ok:true,result})
  await beat('mac',[agent('ps'),agent('gs')])
  await beat('mini',[])
  const launch=dispatch('mindflow.spawnSubagent',{pageId:'p',parentNodeId:'parent',parentSessionId:'ps',
    childNodeId:'node_child01',host:'mini',title:'开发',modelQuery:'astra6.3',workDir:'/demo',targetWorkDir:'/demo',prompt:'检查'})
  const job=await poll('mini')
  assert.equal(job.type,'runNode')
  await finish(job,{workerId:'mini',orcaSessionId:'cs'})
  await launch
  const pending=await beat('mini',[agent('cs',5)])
  const read=pending.jobs[0] || await poll('mini')
  assert.equal(read.type,'readChat')
  assert.equal(read.payload.orcaSessionId,'cs')
  await finish(read,chat)
  const notice=await poll('mac')
  assert.equal(notice.type,'runNode')
  assert.equal(notice.payload.node.orcaSessionId,'ps')
  assert.equal(notice.payload.steer,true)
  const text=notice.payload.node.prompt
  for(const literal of ['选哪个？','甲','乙','检查项','多选','UI','CLI','开发','node_child01','dispatch_to_child_agent',
    'request_user_input_async','已获授权','不可逆','不得','盲猜',questionRef('cs',chat)]) assert.ok(text.includes(literal),literal)
  await finish(notice,{workerId:'mac',orcaSessionId:'ps'})
  assert.deepEqual((await beat('mini',[agent('cs',5)])).jobs,[])
  const args={role:'node_child01',questionId:questionRef('cs',chat),prompt:'["乙","UI、CLI"]'}
  const reply=callTeamTool(dispatch,'dispatch_to_child_agent',args,{parentSessionId:'ps'})
  const verify=await poll('mini')
  assert.equal(verify.type,'readChat')
  await finish(verify,{...chat,state:'done'})
  const answer=await poll('mini')
  assert.equal(answer.payload.node.orcaSessionId,'cs')
  assert.equal(answer.payload.steer,true)
  assert.equal(answer.payload.questionId,args.questionId)
  assert.equal(answer.payload.node.prompt,'> 选哪个？\n\n乙\n\n> 检查项\n\nUI、CLI')
  await finish(answer,{workerId:'mini',orcaSessionId:'cs'})
  assert.equal((await reply).orcaSessionId,'cs')
})

test('retry only definite non-delivery; an ambiguous answer remains claimed',async t=>{
  const pages=[{id:'p',nodes:[parent,child]}],agents=new Map([['cs',agent('cs',5)]])
  const input={pageId:'p',nodeId:'child',parentSessionId:'ps',expectedSessionId:'cs',
    questionId:questionRef('cs',chat),prompt:'["甲","UI"]'}
  let sends=0
  const relay=createQuestionRelay({dir:temp(t),read:()=>({pages}),history:async()=>({...chat,state:'waiting'}),
    send:async(host,page,node,text,steer)=>{
      assert.equal(steer,true)
      if (++sends===1) throw Object.assign(Error('refused'),{notSent:true})
      throw Error('timeout')
    }})
  await assert.rejects(relay.reply(input,agents),/refused/)
  await assert.rejects(relay.reply(input,agents),/timeout/)
  await assert.rejects(relay.reply(input,agents),/已提交/)
  assert.equal(sends,2)
})

test('direct parent defers while busy, retries proven rejection after restart, and claims once across observers',async t=>{
  const dir=temp(t),pages=[{id:'p',nodes:[{...parent,runtime:'direct'},{...child}]}]
  let sends=0,reads=0
  const service=()=>createQuestionRelay({dir,read:()=>({pages}),history:async()=>{ reads++; return chat },
    send:async(host,page,node,text,steer)=>{
      sends++
      assert.equal(steer,false)
      if (sends===1) throw Object.assign(Error('busy'),{notSent:true,sessionBusy:true})
    }})
  const observe=(relay,state)=>relay.observe(pages,new Map([
    ['ps',{...agent('ps'),state}],['cs',agent('cs',5)]
  ]))
  const first=service()
  first.arm('cs')
  await observe(first,'working')
  assert.equal(reads,0)
  await observe(service(),'done')
  assert.equal(sends,1)
  await Promise.all([observe(service(),'done'),observe(service(),'done')])
  await observe(first,'done')
  assert.equal(sends,2)
  assert.ok(fs.readdirSync(dir).every(name=>!name.startsWith('pending-')))
})

test('a pending notification cannot follow a changed parent or an answered question',async t=>{
  const dir=temp(t),pages=[{id:'p',nodes:[{...parent,runtime:'direct'},{...child}]}]
  let sends=0
  const service=()=>createQuestionRelay({dir,read:()=>({pages}),history:async()=>chat,send:async()=>sends++})
  const first=service()
  first.arm('cs')
  await first.observe(pages,new Map([['ps',agent('ps')],['cs',agent('cs',5)]]))
  pages[0].nodes[0].orcaSessionId='other'
  await service().observe(pages,new Map([['other',{...agent('other'),state:'done'}],['cs',agent('cs',5)]]))
  pages[0].nodes[0].orcaSessionId='ps'
  await first.observe(pages,new Map([['ps',{...agent('ps'),state:'done'}],['cs',agent('cs')]]))
  assert.equal(sends,0)
})

test('Hub notices preserve the bound direct parent model and effort',async t=>{
  const sid='12345678-1234-8234-abcd-0123456789ab'
  const pages=[{id:'p',nodes:[{...parent,orcaSessionId:sid,runtime:'direct',model:'next',effort:'high'},{...child}]}]
  const jobs=[]
  const relay=hubQuestionRelay(temp(t),()=>({pages}),async(host,type,job)=>{
    if (type==='readChat') return chat
    jobs.push(job)
  })
  relay.arm('cs')
  await relay.observe(pages,new Map([[sid,{...agent(sid),state:'done'}],['cs',agent('cs',5)]]))
  assert.equal(jobs.length,1)
  const {node,questionRelay}=jobs[0]
  assert.equal(questionRelay,true)
  assert.equal(node.orcaSessionId,sid)
  assert.equal(node.runtime,'direct')
  assert.equal(node.model,'next')
  assert.equal(node.effort,'high')
})
