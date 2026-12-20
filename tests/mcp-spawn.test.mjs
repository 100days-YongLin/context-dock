import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {fileURLToPath} from 'node:url'

const mcp=fileURLToPath(new URL('../context-dock-plugin/src/mcp-server.mjs',import.meta.url))

// Exercise stdio through the real router. Neither transport leaves the sandbox.
function fixture(t,mode) {
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'mcp-spawn-'))
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}))
  const file=name=>path.join(home,name)
  const env={HOME:home,PATH:'',NODE_TEST_CONTEXT:'fixture',TMPDIR:home,ORCA_CLI_COMMAND:file('orca'),
    CONTEXT_DOCK_VAULT:home,CONTEXT_DOCK_DISABLE_ORCA_DB:'1',ORCA_USER_DATA_PATH:file('profile'),MODE:mode}
  const page={id:'page',workDir:home,nodes:[{id:'root',title:'示例任务',host:'local',inputs:[],outputs:[]}]}
  fs.writeFileSync(file('mindflow.json'),JSON.stringify({pages:[page],activePageId:'page'}))
  fs.writeFileSync(file('vault.json'),JSON.stringify({updatedAt:1,selectedKeys:[]}))
  fs.writeFileSync(file('orca'),`#!/bin/sh
if [ "$1 $2" = "agent launch" ]; then
  echo local >> "$HOME/launches"
  echo '{"orcaSessionId":"local-child"}'
else
  echo '{}'
fi
`,{mode:0o700})
  if (mode!=='local') fs.writeFileSync(file('remote-hub.json'),JSON.stringify({
    enabled:true,hubUrl:'https://fixture.invalid',workerId:'fixture'
  }))
  fs.writeFileSync(file('transport.mjs'),`
    import fs from 'node:fs'
    globalThis.fetch=async (url,options)=>{
      const {name,input}=JSON.parse(options.body)
      if(url!=='https://fixture.invalid/api/request' || name!=='mindflow.spawnSubagent' || input.parentNodeId!=='root')
        throw Error('Unexpected request')
      fs.appendFileSync('launches','remote\\n')
      if(process.env.MODE==='missing') return Response.json({ok:true})
      if(process.env.MODE==='readonly') {
        const rename=fs.renameSync
        fs.renameSync=(from,to)=> {
          if(to.endsWith('/vault.json')) throw Error('read-only fixture')
          return rename(from,to)
        }
      }
      return Response.json({ok:true,output:{ok:true,childNodeId:'branch',parentNodeId:'root',agent:'codex',
        model:'demo',modelLabel:'Demo',host:'fixture',orcaSessionId:'remote-child',snapshot:{pages:[]}}})
    }
  `)
  const call={jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'spawn_subagent_task',
    arguments:{parentNodeId:'root',cwd:home,title:'隔离示例',prompt:'仅供测试'}}}
  const reply=JSON.parse(execFileSync(process.execPath,['--import','./transport.mjs',mcp],{
    cwd:home,env,input:JSON.stringify(call)+'\n',encoding:'utf8',timeout:15000,stdio:'pipe'
  }))
  return {reply,file,read:name=>JSON.parse(fs.readFileSync(file(name),'utf8'))}
}

for (const mode of ['local','remote','readonly','missing']) test('MCP spawn receipt — '+mode,t=>{
  const {reply,file,read}=fixture(t,mode)
  const route=mode==='local'?'local':'remote'
  assert.equal(fs.readFileSync(file('launches'),'utf8'),route+'\n')
  const nodes=read('mindflow.json').pages[0].nodes
  if (route==='local') {
    assert.equal(nodes.length,2)
    assert.equal(nodes[1].parentId,'root')
    assert.equal(nodes[1].orcaSessionId,'local-child')
  } else assert.equal(nodes.length,1)
  if (mode==='missing') {
    assert.match(reply.error?.message || '',/未确认|未知/)
    return
  }
  assert.equal(reply.error,undefined)
  const text=reply.result.content[0].text
  assert.ok(text.includes(route+'-child'))
  assert.ok(text.includes(route==='local'?nodes[1].id:'branch'))
  if (mode==='readonly') assert.equal(read('vault.json').updatedAt,1)
  else assert.ok(read('vault.json').updatedAt>1)
})
