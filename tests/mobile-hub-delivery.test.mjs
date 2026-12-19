import test from 'node:test'
import assert from 'node:assert/strict'
import {mobileAction} from '../context-dock-plugin/src/mobile-actions.mjs'
import {createMobileGateway} from '../context-dock-plugin/src/mobile-gateway.mjs'
import http from 'node:http'

const target={pageId:'p',nodeId:'task',expectedSessionId:'sid'}
const read='mindflow.readChat',claim='mindflow.claimDelivery',download='mindflow.downloadTaskFile'
function fixture() {
  const node={id:'task',sessionHost:'worker-b',orcaSessionId:'sid',liveState:'done'}
  const page={id:'p',workDir:'/demo',nodes:[node,{...node,id:'other'}]}
  const reply={role:'assistant',ordinal:4,text:'已交付 [报告](./reports/report%20test.pdf)'}
  const chat={orcaSessionId:'sid',epoch:'epoch',state:'done',entries:[{role:'user',ordinal:1,text:'请生成报告'},reply]}
  const scope={enabled:true,workerId:'worker-a',token:'fixture-token'}
  const downloads=[]
  const f={node,page,reply,chat,scope,downloads,result:{base64:'AQD/'}}
  f.dispatch=async(name,input)=>{
    if (name==='mindflow.getSnapshot') return structuredClone({pages:[page]})
    if (name===read) return structuredClone(chat)
    assert.equal(name,download)
    downloads.push(input)
    await f.onDownload?.()
    return f.result
  }
  f.api=(name,input=target,hash='phone')=>mobileAction({name,input},'p',f.dispatch,{hash},scope)
  f.list=async()=> (await f.api(read)).files
  return f
}

test('Hub uses the verified final message, never the phone as a path or route source',async()=>{
  const f=fixture()
  const [file]=await f.list()
  assert.deepEqual(Object.keys(file).sort(),['id','name','source'])
  assert.equal(file.name,'report test.pdf')
  const input={...target,fileId:file.id}
  for (const forged of [{pageId:'other'},{nodeId:'other'},{expectedSessionId:'other'},{filePath:'/demo/readme.txt'},
    {host:'worker-a'},{sessionHost:'local'},{workDir:'/'},{cursor:{}},{url:'https://example.invalid'},{fileId:'../test.pdf'}])
    await assert.rejects(f.api(claim,{...input,...forged}))
  await assert.rejects(f.api(claim,input,'another-phone'))
  await assert.rejects(f.api(download,target))
  assert.equal(f.downloads.length,0)
  assert.deepEqual(await f.api(claim,input),{name:file.name,buffer:Buffer.from([1,0,255])})
  assert.deepEqual(f.downloads,[{...target,host:'worker-b',workDir:'/demo',filePath:'./reports/report test.pdf',
    cursor:{epoch:'epoch',before:5}}])
})

test('Hub suppresses links to networks, inputs, hidden files, code and unrelated turns',async()=>{
  const f=fixture()
  f.node.inputs=[{filePath:'/demo/input.pdf'}]
  f.chat.entries[0].files=[{path:'a.txt'}]
  f.reply.text=[
    'https://example.invalid/a.pdf','http://127.0.0.1/private.pdf','//example.invalid/a.pdf','file://host/test.pdf',
    'http%3A%2F%2Flocalhost/test.pdf','..%2foutside.pdf','./%2e%2e/outside.pdf','/demo-other/demo.pdf','./.env.txt',
    'node_modules/a.txt','/demo/input.pdf','./a.txt','./brief.md','./result.md','./report.pdf?url=x.pdf'
  ].map(s=>'已交付 [下载]('+s+')').join('\n')+'\n参考 [来源](x.pdf)\n> 下载 [报告](a.pdf)\n~~~\n下载 [报告](x.pdf)\n~~~'
  assert.deepEqual(await f.list(),[])
  f.reply.files=[{path:'/demo/good.pdf'}]
  assert.deepEqual((await f.list()).map(f=>f.name),['good.pdf'])
  f.chat.entries.push({role:'user',ordinal:5,text:'下载 [新报告](x.pdf)'})
  assert.deepEqual(await f.list(),[])
  f.chat.entries.push({role:'assistant',ordinal:6,text:'已交付 [文件](x.pdf)'})
  assert.deepEqual(await f.list(),[])
  f.chat.entries.at(-1).text='已交付 [文件](clean.pdf)'
  f.chat.pendingQuestion={id:'q',questions:[]}
  assert.deepEqual(await f.list(),[])
  f.chat.pendingQuestion=null
  f.node.liveState='working'
  assert.deepEqual(await f.list(),[])
})

test('reject owner, turn, scope and reply changes, invalid bytes and unavailable workers',async()=>{
  for (const change of [f=>f.node.sessionHost='worker-a',f=>f.node.orcaSessionId='new',f=>f.page.workDir='/other',
    f=>f.reply.ordinal++,f=>f.chat.epoch='new',f=>f.reply.text='撤回',f=>f.node.sessionBlocked=true,
    f=>f.page.nodes.splice(0,1),f=>{throw Error('secret worker path')}]) {
    const f=fixture(),[file]=await f.list()
    f.onDownload=()=>change(f)
    await assert.rejects(f.api(claim,{...target,fileId:file.id}),/原设备领取/)
    assert.equal(f.downloads.length,1)
  }
  for (const result of [null,{}, {base64:'YWJj',workerId:'worker-c'}, {base64:'YWJj',orcaSessionId:'wrong'}, {base64:'!'}, {base64:'YWJj',truncated:true},
    {base64:Buffer.from('fixture-token').toString('base64')},{base64:'A'.repeat(24*1024*1024)}]) {
    const f=fixture(),[file]=await f.list()
    f.result=result
    await assert.rejects(f.api(claim,{...target,fileId:file.id}),/原设备领取/)
  }
})

for (const phase of ['worker','transfer']) test('revoke interrupts Hub download during '+phase,{timeout:5000},async t=>{
  const f=fixture(),start={op:'start',pageId:'p',trustedLan:true}
  let server
  const gateway=createMobileGateway({dispatch:f.dispatch,scope:()=>f.scope,addresses:()=>[{address:'192.168.1.2'}],
    tls:()=>null,listen:s=>{server=s;s.listen(0,'127.0.0.1')}})
  t.after(gateway.stop)
  const {manage}=gateway
  const url=new URL((await manage(start)).url)
  function post(body,cookie='') {
    return new Promise((resolve,reject)=>{
      const req=http.request({hostname:'127.0.0.1',port:url.port,path:body.op?'/pair':'/api/request',method:'POST',agent:false,
        headers:{host:url.host,origin:url.origin,cookie,'content-type':'application/json'}},res=>{
        const chunks=[]
        res.on('data',b=>chunks.push(b))
        res.on('aborted',()=>resolve({aborted:true,bytes:Buffer.concat(chunks)}))
        if (phase==='transfer' && body.name===claim) res.once('data',()=>manage({op:'revoke',id}))
        res.on('end',()=>resolve({status:res.statusCode,bytes:Buffer.concat(chunks),
          cookie:res.headers['set-cookie']?.at(-1).split(';')[0]}))
      })
      req.on('error',reject)
      req.end(JSON.stringify(body))
    })
  }
  const ticket=await post({op:'claim',ticket:url.hash.slice(1)})
  const {id}=JSON.parse(ticket.bytes)
  await manage({op:'approve',id})
  const {cookie}=await post({op:'poll',id},ticket.cookie)
  const {output}=JSON.parse((await post({name:read,input:target},cookie)).bytes)
  await manage(start)
  if (phase==='worker') f.onDownload=()=>manage({op:'revoke',id})
  else server.on('request',(_req,res)=>{
    // Hold the last two bytes until revocation, simulating a slow phone.
    const end=res.end.bind(res)
    res.end=body=>Buffer.isBuffer(body)?res.write(body.subarray(0,1)):end(body)
  })
  const response=await post({name:claim,input:{...target,fileId:output.files[0].id}},cookie)
  assert.equal(f.downloads.length,1)
  if (phase==='transfer') {
    assert.equal(response.aborted,true)
    assert.equal(response.bytes.length,1)
  } else assert.equal(response.status,401)
  assert.equal(response.bytes.includes(Buffer.from([1,0,255])),false)
})
