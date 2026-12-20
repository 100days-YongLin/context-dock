import test from 'node:test'
import assert from 'node:assert/strict'
import {execFile} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {once} from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {fileURLToPath} from 'node:url'
import {promisify} from 'node:util'

// The only CLI in PATH is this protocol fixture. Start exactly the MCP command
// provided by the real adapter, without inheriting any Worker environment.
async function fakeProvider() {
  const {spawn}=require('node:child_process')
  const {createInterface}=require('node:readline')
  const send=data=>console.log(JSON.stringify({jsonrpc:'2.0',...data}))
  let config
  for await(const line of createInterface({input:process.stdin})) {
    const {method,id,params}=JSON.parse(line)
    if (process.env.MINDFLOW_TOKEN || process.env.MINDFLOW_MCP_SOCKET || line.includes('fixture-secret-')) process.exit(1)
    if (method==='initialize') send({id,result:{agentCapabilities:{loadSession:true}}})
    if (method==='thread/start' || method==='thread/resume') {
      config=params.config.mcp_servers.context_dock
      send({id,result:{thread:{id:'fixture'}}})
    }
    if (method==='session/new' || method==='session/load') {
      const server=params.mcpServers.find(m=>m.name==='context_dock')
      config={...server,env:Object.fromEntries(server.env.map(({name,value})=>[name,value]))}
      send({id,result:{sessionId:'fixture'}})
    }
    if (method!=='turn/start' && method!=='session/prompt') continue
    if (config.env.CONTEXT_DOCK_VAULT!==process.cwd()+'/worker-vault') process.exit(5)
    if (!config.env.MINDFLOW_MCP_SOCKET || config.args.length!==1) process.exit(6)
    const {statSync}=require('node:fs')
    const dir=require('node:path').dirname(config.env.MINDFLOW_MCP_SOCKET)
    if ((statSync(dir).mode & 0o077)!==0) process.exit(7)
    const mcp=spawn(config.command,config.args,{env:config.env,stdio:['pipe','pipe','ignore']})
    const lines=createInterface({input:mcp.stdout})[Symbol.asyncIterator]()
    let seq=0
    async function call(name,args={}) {
      mcp.stdin.write(JSON.stringify({jsonrpc:'2.0',id:++seq,method:'tools/call',params:{name,arguments:args}})+'\n')
      const {value}=await lines.next()
      if (!value || value.includes('fixture-secret-')) process.exit(1)
      return JSON.parse(value).result?.content[0]?.text || ''
    }
    const list=await call('list_child_agents')
    if (!list.includes('reviewer')) process.exit(2)
    const sent=await call('dispatch_to_child_agent',{role:'reviewer',prompt:'review',targetWorkDir:'/test/target'})
    if (!sent.includes('reviewer')) process.exit(3)
    const read=await call('read_child_agent',{role:'reviewer'})
    if (!read.includes('remote-response')) process.exit(4)
    mcp.stdin.end()
    send({id,result:method==='session/prompt'?{stopReason:'end_turn'}:{turn:{id:'turn',status:'completed'}}})
  }
}

async function exercise() {
  const {createStandaloneHub}=await import('../mindflow-hub/server.mjs')
  const {startMindflowWorkerConnector}=await import('../mindflow-hub/worker-agent.mjs')
  const root=process.env.HOME,vaultDir=path.join(root,'worker-vault')
  fs.mkdirSync(vaultDir)
  const agent=process.argv[3]
  const bin=agent==='codex'?'codex':'agy'
  fs.writeFileSync(path.join(root,bin),'#!'+process.execPath+'\n('+fakeProvider.toString()+')()',{mode:0o700})
  const token=process.env.MINDFLOW_TOKEN='fixture-secret-'+randomUUID()
  const nodes=[{id:'parent',host:'source'},{id:'reviewer',parentId:'parent',host:'target'}]
    .map(n=>({...n,title:n.id,agent:n.id==='parent'?agent:'codex',runtime:'direct',model:'default',inputs:[],outputs:[]}))
  fs.writeFileSync(path.join(root,'hub-state.json'),JSON.stringify({activePageId:'p',
    pages:[{id:'p',title:'fixture',projectHost:'source',workDir:root,nodes}]}))
  const {server}=createStandaloneHub({dataDir:root,authToken:token})
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const hubUrl='http://127.0.0.1:'+server.address().port
  const source=startMindflowWorkerConnector({hubUrl,token,workerId:'source',vaultDir})
  const call=async(route,body)=>{
    const res=await fetch(hubUrl+'/api/'+route,{method:'POST',headers:{authorization:'Bearer '+token},
      body:JSON.stringify(body),signal:AbortSignal.timeout(5000)})
    const data=await res.json()
    assert.equal(data.ok,true)
    return data
  }
  const beat=()=>call('worker/heartbeat',{workerId:'target',projects:[],agents:[],
    capabilities:{orcaAvailable:false,directEngines:{codex:true}}})
  const target={pageId:'p',nodeId:'parent'}
  const sid='11111111-1111-8111-a111-111111111111'
  try {
    await source.triggerHeartbeat()
    await beat()
    for (const conflict of [false,true]) {
      const config=path.join(vaultDir,'remote-hub.json')
      const other=JSON.stringify({enabled:true,hubUrl:'http://127.0.0.1:1'})
      if (conflict) fs.writeFileSync(config,other)
      await call('request',{name:'mindflow.runNode',input:{...target,promptOverride:'start'}})
      const jobs=[]
      let state
      for(let i=0;i<120;i++) {
        for (const job of (await beat()).jobs) {
          jobs.push(job.type)
          assert.ok(!JSON.stringify(job).includes(token))
          if (job.type==='direct:runNode') assert.equal(job.payload.workDir,'/test/target')
          else assert.equal(job.payload.orcaSessionId,sid)
          await call('worker/result',{workerId:'target',jobId:job.jobId,result:{workerId:'target',
            orcaSessionId:sid,delivery:'confirmed',execWorkDir:'/test/target',state:'done',
            entries:[{role:'assistant',text:'remote-response'}]}})
        }
        const {output}=await call('request',{name:'mindflow.readChat',input:target})
        assert.ok(!JSON.stringify(output).includes(token))
        state=output.state
        if (state!=='working') break
        await delay(35)
      }
      assert.deepEqual(jobs,['direct:runNode','direct:readChat'])
      assert.equal(state,'done')
      if (conflict) assert.equal(fs.readFileSync(config,'utf8'),other)
      else assert.equal(fs.existsSync(config),false)
      assert.ok(fs.existsSync(path.join(vaultDir,'sessions')))
      assert.equal(fs.existsSync(path.join(process.env.CONTEXT_DOCK_VAULT,'remote-hub.json')),false)
      for (const file of fs.readdirSync(root,{recursive:true})) {
        const item=path.join(root,file)
        if (fs.statSync(item,{throwIfNoEntry:false})?.isFile()) assert.ok(!fs.readFileSync(item).includes(token))
      }
      assert.equal(fs.readdirSync(os.tmpdir()).some(name=>name.startsWith('mf-mcp-')),false)
    }
  } finally {source.stop();server.closeAllConnections();server.close()}
}

if (process.argv[2]==='fixture') await exercise()
else for (const agent of ['codex','antigravity']) test(agent+' standalone Worker MCP uses its own Hub and vault for delegation and history',async t=>{
  const dir=fs.realpathSync(fs.mkdtempSync(path.join(process.platform==='darwin'?'/tmp':os.tmpdir(),'worker-mcp-')))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  const home=path.join(dir,'home')
  fs.mkdirSync(home)
  await promisify(execFile)(process.execPath,[fileURLToPath(import.meta.url),'fixture',agent],{cwd:home,timeout:25000,
    env:{HOME:home,TMPDIR:dir,PATH:home,ORCA_CLI_COMMAND:path.join(home,'missing'),ORCA_USER_DATA_PATH:home,
      MINDFLOW_TEST_CODEX:agent==='codex'?'1':'0',
      CONTEXT_DOCK_VAULT:path.join(home,'other'),CONTEXT_DOCK_DISABLE_ORCA_DB:'1',NODE_TEST_CONTEXT:'fixture'}})
})
