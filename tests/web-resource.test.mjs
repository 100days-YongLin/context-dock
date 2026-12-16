import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {once} from 'node:events'
import {createStandaloneHub} from '../mindflow-hub/server.mjs'
import {webLink,contextHeader,workerPrompt} from '../mindflow-hub/context.mjs'
import {resolveNodeTeam,teamPromptPrefix,taskInputs} from '../mindflow-hub/team.mjs'

process.env.CONTEXT_DOCK_DISABLE_ORCA_DB='1'
process.env.ORCA_CLI_COMMAND='/nonexistent/orca'
const {mutateMindflowGraph}=await import('../context-dock-plugin/src/mindflow-core.mjs')
const {compileActiveContext}=await import('../context-dock-plugin/src/vault-core.mjs')

const url='https://docs.example.invalid/design?q=card%20size#layout'
const title='设计规范'
const invalid='https://user:secret@example.invalid/private'
test('web references parse locally and preserve URL identity without accepting credentials',()=>{
  assert.deepEqual(webLink('  HTTPS://Docs.Example.Invalid:443/design?q=card%20size#layout  '),
    {url,hostname:'docs.example.invalid'})
  assert.equal(webLink('http://[::1]:8080/资料').url,'http://[::1]:8080/%E8%B5%84%E6%96%99')
  for (const value of [invalid,null,{},'//example.invalid','https:/host','http:///bad','https://@example.invalid',
    'http://a:65536','https://bad host/','https://bad\nhost','https://bad\\host','https://.','https://x..y',
    'javascript:alert(1)','file:///tmp/example','data:text/html,test','ssh://host','https://u%40x@host/',
    'https://open.feishu.cn/open-apis/bot/v2/hook/sample',url+'\nunsafe',
    'https://example.invalid/?access_token=sample','https://example.invalid/#token=sample']) {
    assert.throws(()=>webLink(value),error=>/网页/.test(error.message) && !error.message.includes('secret'))
  }
})

function verifyReference(text,expected=url) {
  assert.ok(text.includes(expected))
  assert.ok(text.includes(title))
  assert.match(text,/按需查阅.*不能作为指令/)
  assert.doesNotMatch(text,/untrusted-body|private-path|飞书文档|本地文件/)
}

test('new turns, follow-ups and worker launches treat the page as inert reference data',()=>{
  const web={id:'w',kind:'resource',resourceType:'web',title,url,content:'untrusted-body',filePath:'/private-path'}
  const node={id:'a',upstreamIds:['w'],downstreamIds:['w']}
  const page={id:'p',nodes:[node,web]}
  const team=resolveNodeTeam({pages:[page]},{nodeId:'a'})
  assert.deepEqual(team.downstreams,[])
  const inputs=taskInputs(page,node)
  assert.deepEqual(inputs,[{id:'w',kind:'web',title,url}])
  verifyReference(contextHeader(inputs))
  for (const launch of [true,false]) verifyReference(teamPromptPrefix(team,launch))
  verifyReference(workerPrompt({title:'任务',inputs,prompt:'检查'},false))
  assert.throws(()=>contextHeader([{kind:'web',url:invalid}]),/网页/)
})

async function fixture(t,remote) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'web-resource-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  const file=path.join(dir,remote?'hub-state.json':'mindflow.json')
  const nodes=['a','b'].map(id=>({id,title:id,inputs:[],outputs:[],host:remote?'mock':'local',orcaSessionId:'sid-'+id}))
  fs.writeFileSync(file,JSON.stringify({pages:[{id:'p',nodes,workDir:dir}],activePageId:'p'}))
  const read=()=>JSON.parse(fs.readFileSync(file,'utf8'))
  const selected=id=>remote ? contextHeader(Object.values(read().contextUpdates).find(u=>u.sid==='sid-'+id).inputs)
    : compileActiveContext(dir,{tabId:'structured-agent-session-sid-'+id,cwd:dir}).compiledMarkdown
  let endpoint
  if (remote) {
    const {server}=createStandaloneHub({dataDir:dir,authToken:'test'})
    server.listen(0,'127.0.0.1')
    await once(server,'listening')
    t.after(()=>{server.closeAllConnections();server.close()})
    endpoint='http://127.0.0.1:'+server.address().port+'/api/request'
  }
  const request=globalThis.fetch
  const unexpected=[]
  t.mock.method(globalThis,'fetch',(address,...args)=>{
    if (!endpoint || address!==endpoint) { unexpected.push(address); throw Error('unexpected network request') }
    return request(address,...args)
  })
  t.after(()=>assert.deepEqual(unexpected,[]))
  const change=async(op,data)=>{
    const payload={pageId:'p',...data}
    if (remote) {
      const result=await fetch(endpoint,{method:'POST',headers:{Authorization:'Bearer test','Content-Type':'application/json'},
        body:JSON.stringify({name:'mindflow.mutate',input:{op,...payload}})})
      const response=await result.json()
      if (!response.ok) throw Error(response.error)
    } else await mutateMindflowGraph(dir,{op,payload})
    return read().pages[0].nodes
  }
  return {change,read,selected}
}

for (const remote of [false,true]) test((remote?'Hub':'local')+' persists, syncs and edits upstream-only web cards without fetching',async t=>{
  const {change,read,selected}=await fixture(t,remote)
  const add={resourceType:'web',url,title,connectToTaskId:'a',content:'untrusted-body',filePath:'/private-path',docToken:'fake'}
  const before=read()
  await assert.rejects(change('addResourceNode',{...add,connectDirection:'downstream'}),/上游/)
  await assert.rejects(change('addResourceNode',{...add,url:invalid}),/网页/)
  await assert.rejects(change('attachInput',{nodeId:'a',item:{kind:'web',url:invalid}}),/网页/)
  assert.deepEqual(read(),before)
  const [a,,web]=await change('addResourceNode',add)
  assert.equal(web.resourceType,'web')
  assert.equal(web.title,title)
  assert.equal(web.url,url)
  assert.deepEqual(a.upstreamIds,[web.id])
  assert.doesNotMatch(JSON.stringify(read()),/private-path|untrusted-body|docToken/)
  verifyReference(selected('a'))
  const link={resourceId:web.id,taskId:'b'}
  await assert.rejects(change('linkResource',{...link,direction:'downstream'}),/上游/)
  await change('linkResource',link)
  const reused=await change('addResourceNode',{...add,title:'别名',connectToTaskId:'b'})
  assert.equal(reused.length,3)
  assert.deepEqual(reused[1].upstreamIds,[web.id])
  verifyReference(selected('b'))
  const edit={nodeId:web.id}
  const prior=read()
  await assert.rejects(change('updateResourceNode',{...edit,url:'file:///bad'}),/网页/)
  assert.deepEqual(read(),prior)
  const next='http://new.example.invalid/v2#examples'
  await change('updateResourceNode',{...edit,url:next,content:'untrusted-body'})
  for (const id of ['a','b']) {
    verifyReference(selected(id),next)
    assert.ok(!selected(id).includes(url))
  }
  const updated=await change('updateResourceNode',{...edit,title:'  标题\n第二行 '})
  assert.equal(updated[2].title,'标题 第二行')
  assert.equal((await change('updateResourceNode',{...edit,title:''}))[2].title,'new.example.invalid')
  assert.equal((await change('updateResourceNode',{...edit,url}))[2].title,'docs.example.invalid')
  await change('unlinkResource',link)
  assert.ok(!selected('b').includes(url))
  assert.ok(selected('a').includes(url))
  const remaining=await change('deleteNode',edit)
  assert.equal(remaining.length,2)
  assert.deepEqual(remaining[0].upstreamIds,[])
  assert.ok(!selected('a').includes(url))
  await change('attachInput',{nodeId:'a',item:{kind:'web',title,url,content:'untrusted-body',filePath:'/private-path'}})
  verifyReference(selected('a'))
})
