import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {execFileSync,spawn} from 'node:child_process'
import {once} from 'node:events'
import {indexOrca} from '../context-dock-plugin/src/orca-index.mjs'

const stub=`#!/usr/bin/env node
const fs=require('node:fs'),assert=require('node:assert/strict')
const args=process.argv.slice(2),home=process.env.HOME,dir=process.cwd()
const get=k=>args[args.indexOf(k)+1],cmd=args.slice(0,2).join(' ')
const send=result=>console.log(JSON.stringify({ok:true,result}))
if(args[0]==='--version') process.exit(0)
assert.deepEqual(args.slice(-3),['--environment','local','--json'])
const worktreeId='folder:job',orcaSessionId='fake-session',hostId='local'
if(cmd==='agent installed') send({agents:[{id:'codex',name:'Codex'}]})
else if(cmd==='agent models') send({agent:'codex',models:[{id:'fake',label:'Test'}]})
else if(cmd==='agent show') {
  assert.equal(args[2],'orca_session_id:'+orcaSessionId)
  const state=fs.readFileSync(home+'/state','utf8')
  send({orcaSessionId,places:[{orcaSessionId,worktreeId,hostId,state}]})
} else {
  assert(dir.includes('/.mindflow-custom-'))
  if(cmd==='repo add'){
    assert.equal(get('--kind'),'folder')
    assert.equal(get('--path'),dir)
    fs.writeFileSync(home+'/registered',dir)
    send({repo:{path:dir}})
  } else {
    assert.equal(get('--worktree'),'path:'+dir)
    if(cmd==='worktree show'){
      if(!fs.existsSync(home+'/registered')){
        console.log(JSON.stringify({ok:false,error:{code:'selector_not_found'}}))
        process.exit(1)
      }
      send({worktree:{id:worktreeId,hostId,path:fs.readFileSync(home+'/registered','utf8')}})
    } else {
      assert.equal(cmd,'agent launch')
      assert.equal(get('--agent'),'codex')
      assert.equal(get('--model'),'fake')
      assert.equal(get('--surface'),'chat')
      assert(!args.includes('--focus'))
      assert(get('--prompt').includes('等待用户'))
      fs.appendFileSync(home+'/launch','1')
      fs.writeFileSync('mindflow-ui/sample.js','changed')
      send({worktreeId,outcome:{kind:'structured',sessionId:orcaSessionId}})
    }
  }
}
`

const agy=`#!/usr/bin/env node
const fs=require('node:fs')
if(process.argv[2]==='models') {
  console.log('local-high\\tLocal (High)')
  process.exit(0)
}
const send=data=>console.log(JSON.stringify({jsonrpc:'2.0',...data}))
let turn
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
  const {id,method,params,result}=JSON.parse(line)
  if(method==='initialize') send({id,result:{agentCapabilities:{}}})
  if(method==='session/new') {
    if(!process.cwd().includes('/.mindflow-custom-') || params.cwd!==process.cwd()) process.exit(1)
    send({id,result:{sessionId:'private-provider',configOptions:[
      {id:'model',category:'model',currentValue:'local'},
      {id:'thought_level',currentValue:'high'}]}})
  }
  if(method==='session/prompt') {
    if(!params.prompt[0].text.includes('等待用户')) process.exit(1)
    turn=id
    send({method:'session/request_permission',id:'approval',params:{sessionId:'private-provider',
      toolCall:{title:'修改示例'},options:[{kind:'allow_once',optionId:'yes'},{kind:'reject_once',optionId:'no'}]}})
  }
  if(id==='approval' && result.outcome.optionId==='yes') {
    fs.writeFileSync('mindflow-ui/sample.js','direct')
    send({id:turn,result:{stopReason:'end_turn'}})
  }
})
`

function clientFixture(t,stop) {
  const tmp=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'client test ')))
  const home=path.join(tmp,'home'),bin=path.join(home,'bin')
  fs.mkdirSync(bin,{recursive:true})
  const env={HOME:home,PATH:bin,TMPDIR:tmp,NODE_TEST_CONTEXT:'fixture',MINDFLOW_TEST_CODEX:'1',
    CONTEXT_DOCK_VAULT:home+'/vault',ORCA_USER_DATA_PATH:home+'/profile',
    ORCA_CLI_COMMAND:home+'/orca',CODEX_BIN:home+'/codex',GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1'}
  t.after(async()=>{
    await stop?.()
    fs.rmSync(tmp,{recursive:true,force:true})
  })
  // Node may be installed alongside real engines. Expose only the tools this fixture needs.
  fs.symlinkSync(process.execPath,path.join(bin,'node'))
  fs.symlinkSync('/usr/bin/git',path.join(bin,'git'))
  fs.writeFileSync(env.ORCA_CLI_COMMAND,stub,{mode:0o700})
  fs.writeFileSync(env.CODEX_BIN,`#!/bin/sh
if [ "$*" != "login status" ]; then
  echo unexpected >> "$HOME/unexpected-cli"
  exit 1
fi
echo "Logged in" >&2
`,{mode:0o700})
  return {home,bin,env}
}

test('Dashboard child sees only fixture tools and keeps catalog discovery disabled',t=>{
  const {env}=clientFixture(t)
  execFileSync(process.execPath,['--input-type=module','-e',`
    import assert from 'node:assert/strict'
    import fs from 'node:fs'
    const {HOME,PATH,CODEX_BIN,NODE_TEST_CONTEXT,MINDFLOW_TEST_DIRECT_CATALOG}=process.env
    assert.equal(NODE_TEST_CONTEXT,'fixture')
    assert.equal(MINDFLOW_TEST_DIRECT_CATALOG,undefined)
    assert.equal(PATH,HOME+'/bin')
    assert.deepEqual(fs.readdirSync(PATH).sort(),['git','node'])
    assert.equal(fs.realpathSync(CODEX_BIN),HOME+'/codex')
  `],{env,timeout:5000})
})

test('本机 HTTP 定制从独立 Git 工作区验证、应用、撤回，不改变普通任务',async t=>{
  let child
  const {home,bin,env}=clientFixture(t,async()=>{
    if(child && child.exitCode===null && !child.signalCode){child.kill();await once(child,'exit')}
  })
  const repo=path.join(home,'install'),src='context-dock-plugin/src/'
  fs.writeFileSync(home+'/state','waiting')
  for(const dir of [src,'mindflow-ui','scripts','tests']) fs.mkdirSync(path.join(repo,dir),{recursive:true})
  const original=new URL('../'+src,import.meta.url)
  for(const file of fs.readdirSync(original).filter(n=>n.endsWith('.mjs'))) {
    fs.copyFileSync(new URL(file,original),path.join(repo,src,file))
  }
  const sample=path.join(repo,'mindflow-ui/sample.js')
  fs.writeFileSync(sample,'original')
  fs.writeFileSync(repo+'/scripts/build-mindflow.mjs','if (!process.env.CONTEXT_DOCK_VAULT) throw Error()')
  fs.writeFileSync(repo+'/tests/sample.test.mjs','if (!process.env.ORCA_USER_DATA_PATH) throw Error()')
  const git=(...args)=>execFileSync('git',['-c','user.name=Test','-c','user.email=test@localhost',...args],
    {cwd:repo,env,encoding:'utf8'}).trim()
  git('init','-q','-b','personal')
  git('add','.')
  git('commit','-qm','base')
  const before=git('rev-parse','HEAD')
  async function startServer(){
    child=spawn(process.execPath,['--input-type=module','-e',`
      import {ensureDashboardServer} from './${src}dashboard-server.mjs'
      import {dispatchHubAction} from './${src}action-router.mjs'
      import assert from 'node:assert/strict'
      assert.equal(process.env.NODE_TEST_CONTEXT,'fixture')
      assert.equal(process.env.PATH,process.env.HOME+'/bin')
      assert.equal(process.env.MINDFLOW_TEST_DIRECT_CATALOG,process.env.CODEX_BIN ? undefined : '1')
      await assert.rejects(dispatchHubAction('mindflow.client',{op:'prepare'}),/Unsupported/)
      process.send((await ensureDashboardServer({preferredPort:0,onMountChange(){}})).url)
    `],{cwd:repo,env,stdio:['ignore','ignore','inherit','ipc']})
    return Promise.race([once(child,'message').then(([url])=>url),once(child,'exit').then(()=>{throw Error('Dashboard 已退出')})])
  }
  let url=await startServer()
  const request=async(input,headers={})=>{
    const r=await fetch(url+'/api/request',{method:'POST',headers:{origin:url,'content-type':'application/json',...headers},
      body:JSON.stringify({name:'mindflow.client',input})})
    const data=await r.json()
    assert(!JSON.stringify(data).includes(home))
    if(!data.ok) throw Error(data.error)
    assert.equal(r.headers.get('cache-control'),'no-store')
    return data.output
  }
  const scope={pageId:'page-1',nodeId:'node-1'},bind={op:'bind',...scope,x:30,y:40}
  for(const headers of [{origin:''},{origin:'http://localhost:1'},{forwarded:'for=localhost'},{'sec-fetch-site':'cross-site'}])
    await assert.rejects(request(bind,headers),/仅限本机/)
  for(const input of [{op:'prepare'},{...bind,workDir:repo},{...bind,nodeId:'../file'},{op:'update',version:'--help'}])
    await assert.rejects(request(input),/参数无效/)
  assert.deepEqual(await request(bind),{...scope,x:30,y:40})
  const hub=env.CONTEXT_DOCK_VAULT+'/remote-hub.json'
  fs.writeFileSync(hub,JSON.stringify({enabled:true,hubUrl:'http://127.0.0.1:1'}))
  assert.deepEqual((await request({op:'status'})).bindings,[])
  assert.deepEqual(await request({...bind,x:50}),{...scope,x:50,y:40})
  fs.unlinkSync(hub)
  const start={op:'start',...scope,agent:'codex',model:'fake',prompt:'改示例文件'}
  await assert.rejects(request({...start,model:'--help'}),/模型不可用/)
  const {id,sessionId}=await request(start)
  assert.equal(sessionId,'fake-session')
  child.kill()
  await once(child,'exit')
  url=await startServer()
  const status=await request({op:'status'})
  assert.equal(status.agents[0].login,'signed-in')
  assert.equal(status.canApply,true)
  assert.equal(status.canUpdate,false)
  assert.equal(status.canUndo,false)
  assert.deepEqual(status.bindings,[{...scope,x:30,y:40,id,sessionId,state:'working'}])
  await assert.rejects(request(start),/尚未完成/)
  await assert.rejects(request({op:'apply',id}),/尚未完成/)
  await assert.rejects(request({op:'diff',id,...scope,nodeId:'other'}),/绑定已变化/)
  fs.writeFileSync(home+'/state','unrecognized')
  assert.equal((await request({op:'status'})).bindings[0].state,'unknown')
  await assert.rejects(request({op:'apply',id}),/无法确认/)
  fs.writeFileSync(home+'/state','done')
  assert.equal((await request({op:'status'})).bindings[0].state,'done')
  assert.deepEqual((await request({op:'diff',id,...scope})).files,['mindflow-ui/sample.js'])
  assert.equal(fs.readFileSync(sample,'utf8'),'original')
  const verified=await request({op:'verify',id})
  assert.equal(verified.passed,true,verified.summary)
  await request({op:'apply',id})
  assert.equal(fs.readFileSync(sample,'utf8'),'changed')
  assert.equal((await request({op:'status'})).canUndo,true)
  await request({op:'undo'})
  assert.equal(git('rev-parse','HEAD'),before)
  assert.equal(fs.readFileSync(sample,'utf8'),'original')
  await assert.rejects(request(start),/工作区/)
  assert.equal(fs.readFileSync(home+'/launch','utf8'),'1')
  assert.equal((await request({op:'status'})).bindings[0].state,'failed')
  await request({op:'unbind',...scope})
  assert.deepEqual((await request({op:'status'})).bindings,[])
  // Remove the Orca fixture and exercise the real ACP adapter in a local worktree.
  child.kill()
  await once(child,'close')
  fs.unlinkSync(env.ORCA_CLI_COMMAND)
  assert.equal(fs.existsSync(home+'/unexpected-cli'),false)
  fs.unlinkSync(env.CODEX_BIN)
  delete env.CODEX_BIN
  delete env.MINDFLOW_TEST_CODEX
  env.MINDFLOW_TEST_DIRECT_CATALOG='1'
  fs.writeFileSync(path.join(bin,'agy'),agy,{mode:0o700})
  url=await startServer()
  async function waitFor(check) {
    for (let i=0;i<50;i++) {
      const state=await request({op:'status'})
      assert.ok(!JSON.stringify(state).includes('private-provider'))
      if (check(state)) return state
      await new Promise(resolve=>setTimeout(resolve,40))
    }
    assert.fail('未收到直连定制状态')
  }
  await request(bind)
  const ready=await waitFor(s=>s.directStatus.antigravity==='ready')
  assert.equal(ready.directStatus.codex,'missing')
  const direct={...start,runtime:'direct',agent:'antigravity',model:'local',effort:'high'}
  await assert.rejects(request({...direct,effort:'invalid'}),/思考强度/)
  const started=await request(direct)
  assert.match(started.sessionId,/^.{14}8/)
  const pending=await waitFor(s=>s.bindings[0].question)
  const {question}=pending.bindings[0]
  const answer={op:'answer',...scope,id:started.id,questionId:question.id,index:1}
  await assert.rejects(request({...answer,questionId:'stale'}),/已变化/)
  await request(answer)
  await waitFor(s=>s.bindings[0].state==='done')
  assert.equal(fs.readFileSync(sample,'utf8'),'original')
  assert.equal(fs.existsSync(home+'/.mindflow-direct-v1'),false)
  child.kill()
  await once(child,'close')
  url=await startServer()
  const recovered=await waitFor(s=>s.directStatus.antigravity==='ready')
  assert.equal(recovered.bindings[0].state,'done')
  assert.equal((await request({op:'verify',id:started.id})).passed,true)
  await request({op:'apply',id:started.id})
  assert.equal(fs.readFileSync(sample,'utf8'),'direct')
  await request({op:'undo'})
  assert.equal(git('rev-parse','HEAD'),before)
  const again=await request(direct)
  await waitFor(s=>s.bindings[0].question)
  await request({op:'stop',id:again.id})
  await waitFor(s=>s.bindings[0].state==='failed')
  await assert.rejects(request({op:'apply',id:again.id}),/无法确认/)

})

test('Orca 索引过滤客户端工作树及其会话，避免进入 Hub',async()=>{
  const dir='/tmp/.mindflow-custom-abc/job'
  const data=await indexOrca([{id:'public',workDir:'/tmp/normal'},{id:'folder:test',workDir:dir}],
    [{orcaSessionId:'private',worktreeId:'folder:test'},{orcaSessionId:'private2',worktreeId:'id::'+dir},
     {orcaSessionId:'normal',worktreeId:'public'}],[],new Map())
  assert.deepEqual(data.projects.map(p=>p.id),['public'])
  assert.deepEqual(data.agents.map(a=>a.orcaSessionId),['normal'])
})
