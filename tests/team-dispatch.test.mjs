import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { once } from 'node:events'
import { spawn,execFileSync } from 'node:child_process'
import { createInterface } from 'node:readline'
import { createStandaloneHub } from '../mindflow-hub/server.mjs'
import { resolveNodeDuty, resolveNodeTeam, matchChildByRole, formatTeamRosterBlock } from '../mindflow-hub/team.mjs'
import { workerPrompt } from '../mindflow-hub/context.mjs'
import { providerSessionId } from '../context-dock-plugin/src/team-tools.mjs'

function fixture(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'mindflow-team-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  return dir
}

test('team selection stays within one page, one root and one generation',()=>{
  const page={id:'p',workDir:'/repo',nodes:[
    {id:'main',title:'主控',orcaSessionId:'s'},
    {id:'a',title:'Review工程师',parentId:'main',note:'质量检查',orcaSessionId:'review',liveState:'waiting',
      messageQueue:[{}],outputs:Array(8).fill({title:'报告',summary:'x'.repeat(220)}),lastAssistantMessage:'x'.repeat(350)},
    {id:'b',title:'设计',parentId:'main'},
    {id:'nested',title:'Review',parentId:'a'}
  ]}
  const snapshot={pages:[page]}
  const team=resolveNodeTeam(snapshot,{parentSessionId:'orca_session_id:s'})
  assert.equal(team.children.length,2)
  const [a,b]=team.children
  assert.equal(a.outputs.length,5)
  assert.equal(a.outputs[0].summary.length,200)
  assert.equal(a.latestSummary.length,320)
  assert.equal(a.queuedCount,1)
  assert.equal(b.state,'idle')
  assert.equal(b.orcaSessionId,'')
  assert.equal(resolveNodeTeam(snapshot,{nodeId:'a',parentSessionId:'s'}).parent.id,'main')
  assert.equal(resolveNodeTeam(snapshot,{pageId:'other',nodeId:'a'}),null)
  assert.equal(resolveNodeTeam(snapshot,{workDir:'/repo/'}).selfNode.id,'main')
  assert.equal(resolveNodeTeam(snapshot,{parentSessionId:'wrong',workDir:'/repo'}),null)
  for (const q of ['Review工程师','review工程师','Review','质量','a','orca_session_id:review','请Review工程师处理']) {
    assert.equal(matchChildByRole(team.children,q),a)
  }
  assert.match(formatTeamRosterBlock(team),/待首次启动/)
  assert.equal(formatTeamRosterBlock({children:[]}), '')
  const more=[...team.children,{roleName:'Review设计',nodeId:'c'}]
  assert.equal(matchChildByRole(more,'设计'),b)
  for (const q of ['','Review','未知']) assert.throws(()=>matchChildByRole(more,q),/Review工程师（测试审校）、设计、Review设计/)
  snapshot.pages.push({...page,id:'other'})
  assert.equal(resolveNodeTeam(snapshot,{workDir:'/repo'}),null)
  assert.equal(resolveNodeTeam(snapshot,{nodeId:'a',pageId:'p'}).selfNode.id,'a')
})

test('Antigravity lookup matches only unique native IDs', {skip:!fs.existsSync('/usr/bin/sqlite3')},async t=>{
  const dir=fixture(t)
  const record=id=>JSON.stringify({providerHandleChain:[{handle:{nativeId:id}}],conversationName:'foreign'})
  execFileSync('/usr/bin/sqlite3',[path.join(dir,'agent-session-domain.db'),`CREATE TABLE agent_session_records(session_id,record_json);
    INSERT INTO agent_session_records VALUES ('sid','${record('native')}'),('a','${record('shared')}'),('b','${record('shared')}');`])
  const lookup=conversationId=>providerSessionId({ORCA_USER_DATA_PATH:dir,ANTIGRAVITY_SOURCE_METADATA:JSON.stringify({conversationId})})
  assert.equal(await lookup('native'),'sid')
  assert.equal(await lookup('foreign'),'')
  assert.equal(await lookup('shared'),'')
})

test('MCP over stdio and Hub: refresh roster, launch a remote role, enqueue, steer and read', {timeout:15000},async t=>{
  const dir=fixture(t)
  const {server,buildSnapshot}=createStandaloneHub({dataDir:dir,authToken:'test'})
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>{server.closeAllConnections();server.close()})
  const hubUrl='http://127.0.0.1:'+server.address().port
  const pageId='p',nodeId='root',sid='12345678-1234-1234-1234-123456789012'
  const nodes=[{id:nodeId,title:'Design',host:'mbp',inputs:[],outputs:[]},
    {id:'child',parentId:nodeId,title:'Review工程师',host:'mini',model:'test',agent:'codex',inputs:[],outputs:[]}]
  fs.writeFileSync(path.join(dir,'hub-state.json'),JSON.stringify({activePageId:pageId,pages:[{id:pageId,nodes,projectHost:'mbp',workDir:'/mbp/repo'}]}))
  fs.writeFileSync(path.join(dir,'remote-hub.json'),JSON.stringify({hubUrl,enabled:true,token:'test'}))
  async function api(route,body) {
    const res=await fetch(hubUrl+'/api/'+route,{method:body?'POST':'GET',body:JSON.stringify(body),
      headers:{Authorization:'Bearer test','Content-Type':'application/json'},signal:AbortSignal.timeout(4500)})
    const data=await res.json()
    assert.notEqual(data.ok,false,data.error)
    return data
  }
  for (const workerId of ['mbp','mini']) await api('worker/heartbeat',{workerId,projects:[{workDir:'/'+workerId+'/repo',title:'repo'}]})
  const request=(name,input)=>api('request',{name,input})
  async function job(workerId,orcaSessionId,extra={}) {
    const {jobs:[job]}=await api('worker/poll?workerId='+workerId)
    assert.ok(job)
    await api('worker/result',{jobId:job.jobId,result:{workerId,orcaSessionId,...extra}})
    return job
  }
  const send=()=>request('mindflow.runNode',{pageId,nodeId,promptOverride:'开始'})
  const first=send()
  const launch=await job('mbp',sid)
  assert.match(workerPrompt(launch.payload.node,false),/【当前节点团队拓扑】[\s\S]*Review工程师[\s\S]*【当前节点任务：Design】/)
  await first
  await request('mindflow.mutate',{pageId,nodeId:'child',op:'updateNode',note:'最新备注'})
  const next=send()
  assert.match((await job('mbp',sid,{delivery:'confirmed'})).payload.node.prompt,/最新备注[\s\S]*【当前节点指令】\n开始$/)
  await next
  assert.equal(buildSnapshot().pages[0].nodes[0].prompt,'开始')

  const child=spawn(process.execPath,['context-dock-plugin/src/mcp-server.mjs'],{env:{
    HOME:dir,PATH:'',NODE_TEST_CONTEXT:'fixture',CONTEXT_DOCK_VAULT:dir,CONTEXT_DOCK_TAB_ID:'structured-agent-session-'+sid,
    CONTEXT_DOCK_DISABLE_ORCA_DB:'1',ORCA_CLI_COMMAND:'/nonexistent/orca'
  },stdio:['pipe','pipe','inherit']})
  t.after(()=>child.kill())
  const lines=createInterface({input:child.stdout})[Symbol.asyncIterator]()
  let id=0
  async function call(name,args={}) {
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:++id,method:'tools/call',params:{name,arguments:args}})+'\n')
    const {value}=await lines.next()
    const response=JSON.parse(value)
    assert.ok(response.result,JSON.stringify(response.error))
    const text=response.result.content[0].text
    return name==='get_active_context'?text:JSON.parse(text)
  }
  assert.match(await call('get_active_context',{cwd:dir}),/## MindFlow 当前节点团队拓扑[\s\S]*Review工程师/)
  assert.equal((await call('list_child_agents')).children[0].state,'idle')
  const role='测试审校'
  assert.match((await call('read_child_agent',{role})).message,/未启动/)
  const delegate=(prompt,steer=false)=>call('dispatch_to_child_agent',{role,prompt,steer,targetWorkDir:'/mini/repo'})
  const initial=delegate('检查')
  const remote=await job('mini','review-sid')
  assert.equal(remote.payload.workDir,'/mini/repo')
  assert.match(remote.payload.node.prompt,/来自上级主控「Design」[\s\S]*按角色「Review工程师」委派】\n检查/)
  assert.match(workerPrompt(remote.payload.node,false),/上级主控节点：「Design」/)
  const bound=await initial
  assert.equal(bound.orcaSessionId,'review-sid')
  assert.equal(bound.host,'mini')
  assert.equal(bound.model,'test')
  assert.match((await delegate('稍后')).message,/待发队列/)
  assert.equal((await call('list_child_agents')).children[0].queuedCount,1)
  const urgent=delegate('优先',true)
  assert.equal((await job('mini','review-sid',{delivery:'confirmed'})).payload.steer,true)
  await urgent
  const reading=call('read_child_agent',{role,limit:2})
  const history=await job('mini','review-sid',{entries:[
    {role:'assistant',text:'旧消息'},{role:'user',text:workerPrompt(remote.payload.node,false)},
    {kind:'tool',text:'hidden'},{role:'assistant',text:'检查完毕'}]})
  assert.equal(history.type,'readChat')
  const {entries}=await reading
  assert.equal(entries.length,2)
  assert.equal(entries[0].text,remote.payload.node.prompt)
  assert.equal(entries[1].text,'检查完毕')
  const failure={orcaSessionId:'review-sid',state:'failed',lastError:'连接失败',failureKey:'epoch:55'}
  await api('worker/heartbeat',{workerId:'mini',agents:[failure]})
  const task=(await call('list_child_agents')).children[0]
  assert.equal(task.state,'failed')
  assert.equal(task.lastError,'连接失败')
  const failedRead=call('read_child_agent',{role})
  await job('mini','review-sid',{...failure,entries:[{kind:'error',text:'连接失败',detail:'超时',durationMs:100}]})
  const result=await failedRead
  assert.equal(result.entries[0].kind,'error')
  assert.equal(result.lastError,'连接失败')
  assert.equal(buildSnapshot().catalog.hosts.length,2)
})

test('local mode injects team on launch and follow-up but stores only user text',async t=>{
  const dir=fixture(t)
  const cli=path.join(dir,'orca-fixture')
  const log=path.join(dir,'prompt')
  fs.writeFileSync(cli,`#!/bin/sh
if [ "$1 $2" = "agent launch" ]; then
  while [ "$1" != "--prompt" ] && [ "$#" -gt 0 ]; do shift; done
  printf '%s' "$2" > "${log}"
elif [ "$1 $2" = "agent send" ]; then
  printf '%s' "$4" > "${log}"
  echo '{"delivery":"confirmed"}'
  exit 0
fi
echo '{"ok":true,"result":{"orcaSessionId":"local-sid"}}'
`,{mode:0o755})
  const file=path.join(dir,'mindflow.json')
  fs.writeFileSync(file,JSON.stringify({activePageId:'p',pages:[{id:'p',workDir:dir,nodes:[
    {id:'self',title:'主控',agent:'codex',host:'local',inputs:[]},
    {id:'child',title:'CodingAgent',parentId:'self'}
  ]}]}))
  const original=process.env
  process.env={...original,ORCA_CLI_COMMAND:cli,CONTEXT_DOCK_DISABLE_ORCA_DB:'1',CONTEXT_DOCK_VAULT:dir}
  t.after(()=>{process.env=original})
  const {runOrSteerMindflowNode}=await import('../context-dock-plugin/src/mindflow-core.mjs')
  for (const promptOverride of ['启动','继续']) {
    await runOrSteerMindflowNode(dir,{pageId:'p',nodeId:'self',promptOverride})
    const sent=fs.readFileSync(log,'utf8')
    assert.equal(sent.split('【MindFlow 交付约定】').length,2)
    assert.match(sent,/【当前节点团队拓扑】[\s\S]*CodingAgent/)
    assert.match(sent,promptOverride==='启动'?/【当前节点任务：主控】\n启动/:/【当前节点指令】\n继续$/)
    assert.equal(JSON.parse(fs.readFileSync(file)).pages[0].nodes[0].prompt,promptOverride)
  }
})

test('role resolution ignores placeholders, walks selected descendants and merges only heartbeat cards',async()=>{
  const {fallbackParent,bindLaunchedSession,syncLiveModel}=await import('../mindflow-hub/team.mjs')
  const root={id:'root',orcaSessionId:'s'}
  const blank={id:'blank'}
  const role={id:'child',parentId:'root',model:'astra',launchedModel:''}
  const page={id:'p',workDir:'/same',nodes:[blank,root,role],selectedNodeId:'child'}
  const snapshot={pages:[page]}
  const current=()=>resolveNodeTeam(snapshot,{workDir:'/same'})?.selfNode
  assert.equal(current(),root)
  assert.equal(fallbackParent(page,new Map()),root)
  assert.equal(syncLiveModel(role,'other'),false)
  assert.equal(syncLiveModel(role,'astra'),true)
  assert.equal(role.launchedModel,'astra')
  page.nodes.push({id:'temp',autoDiscovered:true,orcaSessionId:'new',outputs:[{id:'out'}],lastAssistantMessage:'ready'},
    {id:'grandchild',parentId:'temp'})
  bindLaunchedSession(snapshot,page,role,'new')
  assert.equal(page.nodes.at(-1).parentId,role.id)
  assert.equal(role.outputs[0].id,'out')
  assert.equal(role.lastAssistantMessage,'ready')
  assert.equal(page.nodes.filter(n=>n.orcaSessionId==='new').length,1)
  page.nodes=[root,blank]
  assert.equal(current(),root)
  blank.orcaSessionId='another'
  assert.equal(current(),undefined)
  blank.liveState='working'
  assert.equal(current(),blank)
  assert.equal(fallbackParent(page,new Map()),blank)
})

test('canvas references are visible on launch and follow-up but never appear as agents or in chat bubbles',async()=>{
  const {teamPromptPrefix,taskInputs}=await import('../mindflow-hub/team.mjs')
  const {workerPrompt}=await import('../mindflow-hub/context.mjs')
  const {unpackPrompt}=await import('../context-dock-plugin/src/prompt-decoder.mjs')
  const task={id:'t',title:'写作',upstreamIds:['src','f'],downstreamIds:['dest']}
  const page={id:'p',nodes:[task,
    {kind:'resource',id:'src',parentId:'t',title:'需求',url:'https://a.feishu.cn/docx/x',docToken:'x',content:'a'.repeat(1300)+'结尾'},
    {kind:'resource',id:'f',title:'样本',filePath:'/tmp/sample.md'},
    {kind:'resource',id:'dest',title:'定稿',url:'https://a.feishu.cn/wiki/y',docToken:'y'}]}
  const team=resolveNodeTeam({pages:[page]},{nodeId:'t'})
  assert.equal(team.children.length,0)
  assert.equal(team.upstreams.length,2)
  assert.equal(team.downstreams.length,1)
  assert.equal(resolveNodeTeam({pages:[page]},{nodeId:'src'}),null)
  const prompt='写出到下游的飞书文档里'
  const launch=workerPrompt({...task,prompt,inputs:taskInputs(page,task),teamRoster:teamPromptPrefix(team,true)})
  assert.match(launch,/结尾/)
  const follow=teamPromptPrefix(team,false)+prompt
  assert.doesNotMatch(follow,/结尾/)
  for (const raw of [launch,follow]) {
    assert.ok(raw.includes('/tmp/sample.md') && raw.includes('wiki/y') && raw.includes('token(y)') && raw.includes('docx/x'))
    assert.equal(unpackPrompt(raw),prompt)
  }
})

test('duties are inferred only for children and ambiguous duties require an explicit role',()=>{
  for (const [title,duty] of [['CodingAgent2','代码'],['绘图师、UI工程师','绘图'],['UI工程师','UI设计'],['Research','调研检索'],['文案','写作'],['助手','']]) {
    assert.equal(resolveNodeDuty({title,parentId:'p'}),duty)
    assert.equal(resolveNodeDuty({title}),'')
  }
  const page={id:'p',nodes:[{id:'main'},...['CodingAgent','CodingAgent2','绘图师'].map((title,i)=>({title,parentId:'main',id:'c'+i}))]}
  const team=resolveNodeTeam({pages:[page]},{nodeId:'main'})
  assert.equal(matchChildByRole(team.children,'绘图').nodeId,'c2')
  assert.throws(()=>matchChildByRole(team.children,'代码'),/CodingAgent（代码）.*CodingAgent2（代码）/)
  assert.equal(matchChildByRole(team.children,'CodingAgent2').nodeId,'c1')
  assert.match(formatTeamRosterBlock(team),/角色: CodingAgent\] 职责\(代码\)[\s\S]*【职责分工与强制委派原则】[\s\S]*必须调用 context_dock MCP 的 dispatch_to_child_agent.*严禁自行消化/)
  page.nodes[1].duty='  复核  '
  assert.equal(resolveNodeDuty(page.nodes[1]),'复核')
})

test('worker still loads the session index when optional vault import throws',async t=>{
  const dir=fixture(t)
  fs.writeFileSync(path.join(dir,'vault-core.mjs'),"throw Error('vault unavailable')")
  fs.writeFileSync(path.join(dir,'orca-index.mjs'),"export const indexOrca=()=>42")
  fs.writeFileSync(path.join(dir,'feishu-sync.mjs'),"export const loaded=true")
  const {tryLoadColocatedVaultHelpers}=await import('../mindflow-hub/worker-agent.mjs')
  const helpers=await tryLoadColocatedVaultHelpers(dir)
  assert.equal(helpers.vault,null)
  assert.equal(helpers.indexOrca(),42)
  assert.equal(helpers.feishu.loaded,true)
})
