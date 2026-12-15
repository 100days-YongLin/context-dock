import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { hzpjOverview, overviewAction } from '../context-dock-plugin/src/hzpj-overview.mjs'
import { READ_ONLY_ACTIONS } from '../context-dock-plugin/src/dashboard-server.mjs'
import { mergeSelection } from '../context-dock-plugin/src/session-context.mjs'

const headers={host:'localhost:18960',origin:'http://localhost:18960'}
const req={headers,socket:{remoteAddress:'127.0.0.1',localPort:18960}}
const bot={botName:'HZPJ个人助手',apiUrl:'https://hzpj.sealoshzh.site',token:'mock-secret'}
const actor={accountType:'human',name:'测试',extra:bot.token}
const item={project:{id:'p1',name:'项目一'},wiNumber:'P-1',title:'任务',status:'进行中',extra:bot.token}

const projects=[item.project,{id:'p2',name:'无待办项目'}]

function mock(bots=[bot],data=[{actor},projects.map(p=>({...p,extra:bot.token})),[item]]) {
  const calls=[]
  const read=async path=>{
    calls.push(path)
    return JSON.stringify({bots})
  }
  const request=async (url,options)=>{
    const {id}=JSON.parse(options.body)
    calls.push({url,options})
    return Response.json({jsonrpc:'2.0',id,result:{content:[{type:'text',text:JSON.stringify(data[id-1])}]}})
  }
  return {calls,read,request}
}

test('local overview lists accessible projects and personal work with allowlisted fields',async()=>{
  assert.ok(READ_ONLY_ACTIONS.has(overviewAction))
  const m=mock([{...bot,botName:'其他',token:'other'},bot])
  assert.deepEqual(await hzpjOverview(req,m),{name:'测试',projects,items:[
    {projectId:'p1',projectName:'项目一',wiNumber:'P-1',title:'任务',status:'进行中'}
  ]})
  assert.equal(m.calls.shift(),join(homedir(),'.config','hzpj','orca-bridges.json'))
  assert.equal(m.calls.length,3)
  for (const [index,{url,options}] of m.calls.entries()) {
    assert.equal(url,bot.apiUrl+'/api/v1/mcp')
    assert.equal(options.redirect,'error')
    assert.equal(options.method,'POST')
    assert.equal(options.headers.Authorization,'Bearer '+bot.token)
    assert.deepEqual(JSON.parse(options.body),{jsonrpc:'2.0',id:index+1,method:'tools/call',
      params:{name:['hzpj_whoami','hzpj_list_projects','hzpj_list_my_work_items'][index],arguments:{}}})
  }
  assert.deepEqual(await hzpjOverview(req,mock([bot],[{actor},projects,[]])),{name:'测试',projects,items:[]})
})

test('project and work reads start together after identity verification',async()=>{
  const m=mock()
  const started=[]
  const request=async (url,options)=>{
    const {id}=JSON.parse(options.body)
    started.push(id)
    await new Promise(resolve=>setImmediate(resolve))
    if (id===1) assert.deepEqual(started,[1])
    else assert.deepEqual(started,[1,2,3])
    return m.request(url,options)
  }
  const result=await hzpjOverview(req,{...m,request})
  assert.deepEqual(result.projects,projects)
  assert.equal(result.items.length,1)
})

test('project failures fall back to distinct personal projects without leaking errors',async()=>{
  const work=[item,{...item,wiNumber:'P-2'}]
  for (const failure of [async()=>{throw Error(bot.token)},async()=>Response.json({error:bot.token},{status:403}),
    async()=>Response.json({jsonrpc:'2.0',id:2,result:{isError:true,content:bot.token}})]) {
    const m=mock([bot],[{actor},projects,work])
    const request=(url,options)=>JSON.parse(options.body).id===2 ? failure() : m.request(url,options)
    const result=await hzpjOverview(req,{...m,request})
    assert.deepEqual(result.projects,[item.project])
    assert.equal(result.items.length,2)
    assert.ok(!JSON.stringify(result).includes(bot.token))
  }
  const unsafe=mock([bot],[{actor},[{id:'x',name:bot.token}],work])
  assert.deepEqual((await hzpjOverview(req,unsafe)).projects,[item.project])
  assert.deepEqual((await hzpjOverview(req,mock([bot],[{actor},[],work]))).projects,[])
})

test('reject non-local, proxied and cross-origin access before reading anything',async()=>{
  const m=mock()
  for (const h of [{origin:undefined},{host:'bad.test:18960'},{origin:'http://localhost:9999'},
    {'x-forwarded-for':'127.0.0.1'},{forwarded:'for=localhost'}]) {
    await assert.rejects(hzpjOverview({...req,headers:{...headers,...h}},m),{statusCode:403})
  }
  await assert.rejects(hzpjOverview({...req,socket:{...req.socket,remoteAddress:'192.0.2.1'}},m),{statusCode:403})
  assert.deepEqual(m.calls,[])
})

test('reject mismatched or ambiguous config and non-human actors before listing work',async()=>{
  for (const bots of [[bot,bot],[{...bot,botName:bot.botName+' '}],[{...bot,apiUrl:bot.apiUrl+'/'}],[{...bot,token:' '}]]) {
    const m=mock(bots)
    await assert.rejects(hzpjOverview(req,m),/配置/)
    assert.equal(m.calls.length,1)
  }
  const m=mock([bot],[{actor:{...actor,accountType:'agent'}}])
  await assert.rejects(hzpjOverview(req,m),/人类账号/)
  assert.equal(m.calls.length,2)
})

test('never relay upstream errors, malformed config or echoed tokens',async()=>{
  const fail=async()=>{throw Error(bot.token)}
  for (const m of [{...mock(),read:fail},{...mock(),request:fail},
    {...mock(),request:async()=>Response.json({error:bot.token},{status:401})},
    {...mock(),request:async()=>Response.json({jsonrpc:'2.0',id:1,result:{isError:true,content:bot.token}})},
    mock([bot],[{actor},projects,[{...item,title:bot.token}]])]) {
    await assert.rejects(hzpjOverview(req,m),e=>e.message.includes('HZPJ') && !e.message.includes(bot.token))
  }
})

for (const base of ['context-dock-plugin/src','mindflow-hub']) {
  test(base+' HZPJ upstream is deduplicated by project, with reference-only context',async()=>{
    const {taskInputs,mutateResources,resolveNodeTeam,formatTeamRosterBlock}=await import('../'+base+'/team.mjs')
    const {contextHeader}=await import('../'+base+'/context.mjs')
    const task={id:'a'},page={id:'p',nodes:[task]}
    const change=(op,data)=>mutateResources(page,op,data,()=>String(page.nodes.length),()=>{})
    const data={resourceType:'hzpj',projectId:'p1',title:'项目一',connectToTaskId:'a',
      host:'remote',url:'bad',content:bot.token,items:[item],token:bot.token}
    assert.throws(()=>change('addResourceNode',{...data,projectId:'bad\nid'}),/标识/)
    change('addResourceNode',data)
    change('addResourceNode',data)
    change('addResourceNode',{resourceType:'hzpj',projectId:''})
    assert.equal(page.nodes.length,3)
    assert.equal(page.nodes[2].title,'全部我的任务')
    assert.equal(page.nodes[1].host,'local')
    const link={taskId:'a',resourceId:'1'}
    change('updateResourceNode',{...data,nodeId:'1',title:'新名称'})
    assert.doesNotMatch(JSON.stringify(page),/mock-secret|P-1|bad/)
    const inputs=taskInputs(page,task)
    assert.deepEqual(inputs,[{id:'1',title:'新名称',projectId:'p1',kind:'hzpj'}])
    const sections=[]
    mergeSelection(inputs,page,sections,[])
    const team=resolveNodeTeam({pages:[page]},{nodeId:'a'})
    for (const text of [contextHeader(inputs),formatTeamRosterBlock(team),sections[0].content]) {
      assert.match(text,/p1.*hzpj_personal.*只读/)
      assert.match(text,/不可写入或自动同步/)
      assert.doesNotMatch(text,/飞书|mock-secret|P-1|本地文件|hzpj_publish_artifact|hzpj_transition_work_item|hzpj_update_acceptance_item/)
    }
    change('unlinkResource',link)
    assert.deepEqual(taskInputs(page,task),[])
  })

  test(base+' HZPJ delivery requires verified identity, a single target and explicit authorization',async()=>{
    const {hzpjLine}=await import('../'+base+'/context.mjs')
    for (const projectId of ['p1','']) {
      const prompt=hzpjLine({projectId,title:'项目一'},true)
      assert.match(prompt,/hzpj_personal MCP.*hzpj_whoami.*本人.*human.*工具缺失.*明确说明.*禁止改用其他身份/)
      assert.match(prompt,projectId ? /限定在关联的 projectId 内/ : /hzpj_list_my_work_items.*具体项目/)
      assert.match(prompt,/唯一事项.*hzpj_get_work_item.*不得跨项目.*先询问用户/)
      assert.match(prompt,/用户明确要求完成并交付后.*hzpj_get_work_item_delivery.*hzpj_publish_artifact.*hzpj_update_acceptance_item.*真实证据/)
      assert.match(prompt,/验收流程.*hzpj_transition_work_item.*不得自动审批.*hzpj_get_work_item.*读回结果.*未核实不得宣称完成/)
      assert.doesNotMatch(prompt,/hzpj_submit_gate_approval|hzpj_report_handoff/)
    }
  })

  test(base+' HZPJ downstream drop, reuse, reverse and unlink preserve unrelated edges',async()=>{
    const {taskInputs,mutateResources,resolveNodeTeam,formatTeamRosterBlock}=await import('../'+base+'/team.mjs')
    const task={id:'a',orcaSessionId:'session'},other={id:'b',orcaSessionId:'other'}
    const page={id:'p',nodes:[task,other]},syncs=[]
    const change=(op,data)=>mutateResources(page,op,data,()=>String(page.nodes.length),
      (node,previous)=>syncs.push([node.id,previous.length,taskInputs(page,node).length]))
    const drop={resourceType:'hzpj',projectId:'p1',title:'项目一',connectToTaskId:'a',
      connectDirection:'downstream',offset:{x:312,y:-16},content:bot.token,items:[item]}
    change('addResourceNode',drop)
    const card=page.nodes[2]
    assert.equal(card.freePosition,true)
    assert.deepEqual(card.offset,drop.offset)
    assert.deepEqual(task.downstreamIds,[card.id])
    assert.deepEqual(taskInputs(page,task),[])
    const link={resourceId:card.id,taskId:'a',direction:'downstream'}
    change('linkResource',link)
    change('addResourceNode',{...drop,offset:{x:500,y:222}})
    assert.equal(page.nodes.length,3)
    assert.deepEqual(card.offset,drop.offset)
    assert.deepEqual(task.downstreamIds,[card.id])
    assert.deepEqual(syncs,[])
    const team=resolveNodeTeam({pages:[page]},{nodeId:'a'})
    assert.deepEqual(team.downstreams,[{id:card.id,resourceType:'hzpj',title:'项目一',projectId:'p1'}])
    const prompt=formatTeamRosterBlock(team)
    assert.match(prompt,/关联 HZPJ 项目，只有用户明确要求才可写入，建立连线不触发写入。.*p1.*项目一/)
    assert.doesNotMatch(prompt,/飞书|undefined|只读|mock-secret|P-1/)
    assert.doesNotMatch(JSON.stringify(page),/mock-secret|P-1/)
    change('linkResource',{...link,taskId:'b',direction:'upstream'})
    change('linkResource',{...link,direction:'upstream'})
    assert.deepEqual(task.downstreamIds,[])
    assert.deepEqual(task.upstreamIds,[card.id])
    change('addResourceNode',drop)
    assert.deepEqual(task.upstreamIds,[])
    assert.deepEqual(task.downstreamIds,[card.id])
    assert.deepEqual(other.upstreamIds,[card.id])
    assert.deepEqual(syncs,[['b',0,1],['a',0,1],['a',1,0]])
    change('unlinkResource',link)
    assert.deepEqual(task.downstreamIds,[])
    change('linkResource',link)
    assert.deepEqual(task.downstreamIds,[card.id])
    assert.equal(syncs.length,3)
    change('addResourceNode',{resourceType:'hzpj',projectId:''})
    assert.throws(()=>change('updateResourceNode',{nodeId:card.id,projectId:''}),/已有卡片/)
  })
}
