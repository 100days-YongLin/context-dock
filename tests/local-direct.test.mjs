import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {pathToFileURL} from 'node:url'
import {execFileSync} from 'node:child_process'
import {setTimeout as delay} from 'node:timers/promises'

// Exercise the real local scheduler, session store, MCP stdio and locks. Only
// the CLI transport is replaced, in a temporary copy with an isolated HOME.
test('standalone local dual-engine graph, approvals, MCP identity and legacy sessions',async t=>{
  const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'mf-local-direct-')))
  const saved={...process.env}
  t.after(()=>{
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
    Object.assign(process.env,saved)
    fs.rmSync(home,{recursive:true,force:true})
  })
  const src=path.join(home,'src'),root=path.join(home,'vault'),cwd=path.join(home,'unregistered project')
  for (const dir of [src,root,cwd]) fs.mkdirSync(dir)
  const plugin=new URL('../context-dock-plugin/src/',import.meta.url)
  for (const name of fs.readdirSync(plugin).filter(f=>f.endsWith('.mjs')))
    fs.copyFileSync(new URL(name,plugin),path.join(src,name))
  fs.writeFileSync(path.join(src,'direct-provider.mjs'),`
    import fs from 'node:fs'
    export const directCapabilities=()=>({codex:true,antigravity:true})
    export async function runProvider({cwd,prompt,agent,providerId,model,onSession,onQuestion,onEvent,signal}) {
      fs.appendFileSync(cwd+'/calls',JSON.stringify([agent,providerId,model])+'\\n')
      onSession(providerId || 'private-id')
      if (prompt==='hold') return new Promise(resolve=>signal.addEventListener('abort',resolve))
      const text=prompt==='approve'?await onQuestion({title:'Continue?',options:['No','Yes']}):'ok'
      onEvent({kind:'message',role:'assistant',text})
    }`)
  Object.assign(process.env,{HOME:home,PATH:'/usr/bin:/bin',CONTEXT_DOCK_VAULT:root,ORCA_CLI_COMMAND:path.join(home,'missing'),
    CONTEXT_DOCK_DISABLE_ORCA_DB:'1',MINDFLOW_DIRECT_TIMEOUT_MS:'5000'})
  assert.equal(os.homedir(),home)
  const core=await import(pathToFileURL(path.join(src,'mindflow-core.mjs')))
  const mutate=(op,payload)=>core.mutateMindflowGraph(root,{op,payload})
  const legacy={id:'old',host:'local',agent:'codex',orcaSessionId:'old-session',title:'legacy',outputs:[],inputs:[]}
  fs.writeFileSync(path.join(root,'mindflow.json'),JSON.stringify({activePageId:'old',pages:[{id:'old',nodes:[legacy]}]}))
  const initial=await mutate('addPage',{workDir:cwd})
  assert.deepEqual(initial.catalog.hosts[0].directEngines,{codex:true,antigravity:true})
  const page=initial.pages.at(-1)
  assert.equal(page.nodes[0].runtime,'direct')
  const ids={pageId:page.id,nodeId:page.nodes[0].id}
  const run=(promptOverride,opts)=>core.runOrSteerMindflowNode(root,{...ids,promptOverride,...opts})
  const chat=()=>core.readMindflowNodeChat(root,ids)
  async function wait(state) {
    for (let i=0;i<150;i++) {
      const data=await chat()
      if (data.state===state) return data
      await delay(15)
    }
    assert.fail('Missing '+state)
  }
  const bad=await mutate('addNode',{pageId:page.id,runtime:'direct',agent:'antigravity',workDir:path.join(home,'missing')})
  const nodeId=bad.pages.at(-1).nodes.at(-1).id
  await assert.rejects(core.runOrSteerMindflowNode(root,{pageId:page.id,nodeId,promptOverride:'invalid'}),/目录不可用/)
  await mutate('deleteNode',{pageId:page.id,nodeId})
  const first=await run('start')
  const sid=first.pages.at(-1).nodes[0].orcaSessionId
  assert.match(sid,/^[a-f0-9]{8}-[a-f0-9]{4}-8/)
  assert.equal((await wait('done')).entries.at(-1).text,'ok')
  await run('approve',{requestId:'approval-turn'})
  const pending=(await wait('waiting')).pendingQuestion
  const answer={answerQuestion:true,expectedSessionId:sid,questionId:pending.id}
  await assert.rejects(run('Yes',{...answer,questionId:'old'}),/刷新/)
  assert.equal((await run('No',answer)).answerDelivery,'confirmed')
  assert.equal((await wait('done')).entries.at(-1).text,'No')
  await run('approve',{requestId:'approval-turn'})
  assert.equal((await chat()).state,'done')
  await assert.rejects(mutate('updateNode',{...ids,runtime:'orca'}),/新建/)
  await run('hold')
  await delay(30)
  await assert.rejects(run('duplicate'),/待发|忙|派发/)
  await core.stopMindflowNode(root,{...ids,expectedSessionId:sid})
  await wait('interrupted')
  const mcp=(name,args)=>JSON.parse(execFileSync(process.execPath,[path.join(src,'mcp-server.mjs')],{
    cwd,env:{HOME:home,PATH:process.env.PATH,CONTEXT_DOCK_VAULT:root,ORCA_CLI_COMMAND:process.env.ORCA_CLI_COMMAND,CONTEXT_DOCK_DISABLE_ORCA_DB:'1',CONTEXT_DOCK_SESSION_ID:sid,ORCA_AGENT_SESSION_ID:'11111111-1111-4111-8111-111111111111'},
    input:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})+'\n',
    encoding:'utf8',timeout:12000
  }))
  assert.ok(mcp('get_active_context',{cwd}).result.content[0].text.includes('structured-agent-session-'+sid))
  assert.ok(mcp('record_task_output',{title:'demo',summary:'done'}).result)
  const spawned=mcp('spawn_subagent_task',{title:'child',prompt:'continue',model:'antigravity'})
  assert.ok(spawned.result,spawned.error?.message)
  const snapshot=await core.getMindflowSnapshot(root)
  const [parent,child]=snapshot.pages.at(-1).nodes
  assert.equal(parent.outputs.at(-1).title,'demo')
  assert.equal(child.parentId,parent.id)
  assert.equal(child.runtime,'direct')
  assert.equal(child.agent,'antigravity')
  assert.equal(child.liveState,'done')
  assert.doesNotMatch(JSON.stringify(snapshot),/private-id/)
  assert.deepEqual(core.readMindflowRaw(root).pages[0].nodes[0],legacy)
  assert.deepEqual(fs.readFileSync(path.join(cwd,'calls'),'utf8').trim().split('\n').map(s=>JSON.parse(s)),[
    ['codex',null,''],['codex','private-id',''],['codex','private-id',''],['antigravity',null,'']
  ])
})
