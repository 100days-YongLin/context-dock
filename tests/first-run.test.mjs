import test from 'node:test'
import assert from 'node:assert/strict'
import {spawn,execFileSync} from 'node:child_process'
import {once} from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {createInterface} from 'node:readline'

const source=fileURLToPath(new URL('../context-dock-plugin/src/',import.meta.url))
function sandbox(t) {
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'first run-'))
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}))
  const vault=path.join(home,'空白资料库')
  const env={HOME:home,PATH:'',NODE_TEST_CONTEXT:'fixture',TMPDIR:home,CONTEXT_DOCK_VAULT:vault,
    ORCA_CLI_COMMAND:path.join(home,'missing-orca'),ORCA_USER_DATA_PATH:path.join(home,'orca-data'),
    CONTEXT_DOCK_DISABLE_ORCA_DB:'1',PORT:'0'}
  return {env,cwd:home}
}

test('fresh MCP stdio and local dashboard work without Orca or user settings',{timeout:15000},async t=>{
  const options=sandbox(t)
  const packets=[
    {id:1,method:'initialize',params:{protocolVersion:'2024-11-05',capabilities:{},clientInfo:{name:'smoke',version:'1'}}},
    {method:'notifications/initialized'},
    {id:2,method:'tools/list'},
    {id:3,method:'tools/call',params:{name:'get_active_context',arguments:{cwd:options.cwd}}}
  ]
  const input=packets.map(p=>JSON.stringify({jsonrpc:'2.0',...p})).join('\n')+'\n'
  const out=execFileSync(process.execPath,[path.join(source,'mcp-server.mjs')],{...options,input,encoding:'utf8',timeout:6000})
  const replies=out.trim().split('\n').map(line=>JSON.parse(line)).sort((a,b)=>a.id-b.id)
  assert.deepEqual(replies.map(r=>r.id),[1,2,3])
  assert.equal(replies[0].result.serverInfo.name,'context_dock')
  assert.ok(replies[1].result.tools.some(tool=>tool.name==='get_active_context'))
  assert.match(replies[2].result.content[0].text,/0 项 Markdown 规范 \+ 0 项文件/)
  const child=spawn(process.execPath,[path.join(source,'dashboard-server.mjs')],{...options,stdio:['ignore','pipe','inherit']})
  t.after(async()=>{if (child.exitCode===null && child.signalCode===null) {const done=once(child,'exit');child.kill();await done}})
  const lines=createInterface({input:child.stdout})
  const [ready]=await once(lines,'line',{signal:AbortSignal.timeout(5000)})
  const url=ready.match(/http:\/\/127\.0\.0\.1:\d+$/)?.[0]
  assert.ok(url)
  const get=(suffix,init)=>fetch(url+suffix,{signal:AbortSignal.timeout(3500),redirect:'error',...init})
  assert.equal((await (await get('/api/health')).json()).service,'context-dock-local')
  assert.match((await get('/')).headers.get('content-type'),/text\/html/)
  async function snapshot(name) {
    const response=await get('/api/request',{method:'POST',headers:{'Content-Type':'application/json',Origin:url},body:JSON.stringify({name})})
    const {ok,output,error}=await response.json()
    assert.equal(ok,true,error)
    return output
  }
  const vault=await snapshot('vault.getSnapshot')
  assert.equal(vault.feishuRootFolder,null)
  assert.deepEqual(vault.selectedItems,[])
  const graph=await snapshot('mindflow.getSnapshot')
  assert.equal(graph.hubConfig.enabled,false)
  assert.equal(graph.pages.length,1)
  const [page]=graph.pages
  assert.equal(page.workDir,'')
  assert.equal(page.nodes.length,1)
  assert.equal(page.nodes[0].orcaSessionId,'')
  assert.deepEqual(page.nodes[0].inputs,[])
  assert.deepEqual(page.nodes[0].outputs,[])
})

test('preserve existing page selections, empty graphs, rules and configured Feishu roots',async t=>{
  const {cwd}=sandbox(t)
  const {readMindflowRaw}=await import('../context-dock-plugin/src/mindflow-core.mjs')
  const {ensureVault,readVaultState}=await import('../context-dock-plugin/src/vault-core.mjs')
  const {createStandaloneHub}=await import('../mindflow-hub/server.mjs')
  const {buildSnapshot}=createStandaloneHub({dataDir:cwd,authToken:'fixture'})
  assert.equal(buildSnapshot().feishuRootFolder,null)
  const feishuRootFolder={type:'wiki',spaceId:'example',url:'https://example.feishu.cn/wiki/demo'}
  const state={activePageId:'p',selectedNodeId:'n',pages:[{id:'p',nodes:[{id:'n',orcaSessionId:'existing'}]}]}
  fs.writeFileSync(path.join(cwd,'hub-state.json'),JSON.stringify({...state,feishuRootFolder}))
  assert.deepEqual(buildSnapshot().feishuRootFolder,feishuRootFolder)
  const file=path.join(cwd,'mindflow.json')
  for (const saved of [state,{pages:[],customGroups:[{id:'g'}]}]) {
    fs.writeFileSync(file,JSON.stringify(saved))
    assert.deepEqual(readMindflowRaw(cwd),saved)
  }
  const selectedKeys=['md::_global::rule.md']
  fs.writeFileSync(path.join(cwd,'vault.json'),JSON.stringify({feishuRootFolder,selectedKeys}))
  const rule=path.join(cwd,'_global/context/rule.md')
  fs.writeFileSync(rule,'user preference')
  ensureVault(cwd)
  assert.equal(fs.readFileSync(rule,'utf8'),'user preference')
  assert.deepEqual(readVaultState(cwd).selectedKeys,selectedKeys)
  assert.deepEqual(readVaultState(cwd).feishuRootFolder,feishuRootFolder)
})
