import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import http from 'node:http'
import {createMobileGateway} from '../context-dock-plugin/src/mobile-gateway.mjs'
import {mobileFiles} from '../context-dock-plugin/src/mobile-files.mjs'
import {launchChromium} from '../scripts/check-mindflow-dialogs.mjs'

function fixture(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'phone-'))
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}))
  const vault=path.join(root,'vault'),workDir=path.join(root,'project')
  const owner='structured-agent-session-sid'
  const run=path.join(vault,'sessions',owner,'outputs','run')
  fs.mkdirSync(run,{recursive:true})
  fs.mkdirSync(workDir)
  const node={id:'task',orcaSessionId:'sid',sessionHost:'local',liveState:'failed',lastError:'quota hidden-secret'}
  const page={id:'page',workDir,nodes:[node]}
  const scope={vault,token:'hidden-secret'}
  const file=path.join(workDir,'报告.pdf')
  fs.writeFileSync(file,Buffer.from([1,0,255]))
  function archive(paths,registered=paths) {
    node.outputs=paths.map(filePath=>({id:'out::session/'+owner+'::run::'+filePath,filePath}))
    fs.writeFileSync(path.join(run,'run.json'),JSON.stringify({nodeId:'session/'+owner,id:'run',status:'completed',
      files:registered.map(path=>({path}))}))
  }
  archive([file])
  return {root,scope,page,node,file,archive}
}

test('only archived, current-session regular files on this worker are eligible',async t=>{
  const {root,scope,page,node,file,archive}=fixture(t)
  const list=async()=> (await mobileFiles(page,node,scope,{hash:'phone'})).files
  assert.equal((await list()).length,1)
  const dir=page.workDir
  for (const p of [path.join(root,'outside.txt'),path.join(dir,'.private.txt'),path.join(dir,'result.md'),
    path.join(dir,'brief.md'),path.join(dir,'large.zip'),path.join(dir,'unlisted.txt')]) fs.writeFileSync(p,'sample')
  fs.truncateSync(path.join(dir,'large.zip'),17*1024*1024)
  fs.symlinkSync(file,path.join(dir,'alias.pdf'))
  fs.symlinkSync(root,path.join(dir,'escape'))
  fs.linkSync(file,path.join(dir,'another.pdf'))
  const paths=[...fs.readdirSync(dir).map(n=>path.join(dir,n)),path.join(root,'outside.txt'),path.join(dir,'escape','outside.txt')]
  archive(paths,paths.filter(p=>!p.endsWith('unlisted.txt')))
  assert.deepEqual(await list(),[])
  fs.unlinkSync(path.join(dir,'another.pdf'))
  archive([file])
  node.inputs=[{filePath:file}]
  assert.deepEqual(await list(),[])
  node.inputs=[]
  node.orcaSessionId='other'
  assert.deepEqual(await list(),[])
  node.orcaSessionId='sid'
  Object.assign(scope,{enabled:true,workerId:'worker'})
  assert.deepEqual(await list(),[])
  node.sessionHost='worker'
  assert.equal((await list()).length,1)
})

test('gateway rechecks each binary claim, device, binding, version and revocation',async t=>{
  const {scope,page,file,node}=fixture(t)
  const start={op:'start',pageId:page.id,trustedLan:true}
  const gateway=createMobileGateway({scope:()=>scope,addresses:()=>[{address:'192.168.1.2'}],
    tls:()=>null,listen:s=>s.listen(0,'127.0.0.1'),dispatch:async name=>{
      if (name==='mindflow.getSnapshot') return {pages:[page]}
      assert.equal(name,'mindflow.readChat')
      return {orcaSessionId:'sid',entries:[{role:'assistant',text:'[下载](/untrusted.txt)'}]}
    }})
  t.after(gateway.stop)
  const {manage}=gateway
  const url=new URL((await manage(start)).url)
  function post(route,body,cookie='') {
    return new Promise((resolve,reject)=>{
      const req=http.request({hostname:'127.0.0.1',port:url.port,path:route,method:'POST',agent:false,
        headers:{host:url.host,origin:url.origin,cookie,'content-type':'application/json'}},res=>{
        const chunks=[]
        res.on('data',b=>chunks.push(b))
        res.on('end',()=>{
          const bytes=Buffer.concat(chunks)
          resolve({status:res.statusCode,headers:res.headers,bytes,cookie:res.headers['set-cookie']?.at(-1).split(';')[0],
            json:res.headers['content-type'].startsWith('application/json')?JSON.parse(bytes):null})
        })
      })
      req.on('error',reject)
      req.end(JSON.stringify(body))
    })
  }
  async function pair(ticket) {
    const claim=await post('/pair',{op:'claim',ticket})
    const id=claim.json.id
    await manage({op:'approve',id})
    return {id,cookie:(await post('/pair',{op:'poll',id},claim.cookie)).cookie}
  }
  const first=await pair(url.hash.slice(1))
  const second=await pair(new URL((await manage(start)).url).hash.slice(1))
  const api=(name,input,cookie=first.cookie)=>post('/api/request',{name:'mindflow.'+name,input},cookie)
  const target={pageId:page.id,nodeId:node.id,expectedSessionId:'sid'}
  const snap=await api('getSnapshot',{})
  assert.match(snap.bytes.toString(),/额度/)
  assert.doesNotMatch(snap.bytes.toString(),/hidden-secret/)
  const chat=await api('readChat',target)
  assert.ok(!chat.bytes.includes(page.workDir))
  const [{id:fileId}]=chat.json.output.files
  const claim=(extra={},cookie)=>api('claimDelivery',{...target,fileId,...extra},cookie)
  const ok=await claim()
  assert.equal(ok.status,200)
  assert.deepEqual(ok.bytes,fs.readFileSync(file))
  assert.equal(ok.headers['cache-control'],'no-store')
  assert.match(ok.headers['content-disposition'],/^attachment;/)
  for (const bad of [{pageId:'other'},{nodeId:'other'},{expectedSessionId:''},{filePath:file},{fileId:file}])
    assert.ok((await claim(bad)).status>=400)
  assert.equal((await claim({},second.cookie)).status,409)
  const outputs=node.outputs
  node.outputs=[]
  assert.equal((await claim()).status,409)
  node.outputs=outputs
  fs.writeFileSync(file,'replaced')
  assert.equal((await claim()).status,409)
  await manage({op:'revoke',id:first.id})
  assert.equal((await claim()).status,401)
})

test('phone shows safe web links, saves binary output and explains blocked reads',{
  skip:process.env.MINDFLOW_DIALOG_TESTS!=='1'
},async t=>{
  const browser=await launchChromium()
  t.after(()=>browser.close())
  const html=fs.readFileSync(new URL('../context-dock-plugin/src/mobile.html',import.meta.url),'utf8')
  for (const width of [375,412]) {
    const p=await browser.newPage({viewport:{width,height:740},isMobile:true,hasTouch:true,colorScheme:width===375?'light':'dark'})
    p.setDefaultTimeout(5000)
    const node={id:'task',title:'离线编辑验收',orcaSessionId:'sid',liveState:'done'}
    await p.route('**/*',r=>{
      const req=r.request()
      if (req.resourceType()==='document') return r.fulfill({contentType:'text/html',body:html})
      if (!req.url().endsWith('/api/request')) return r.abort()
      const {name}=req.postDataJSON()
      if (name==='mindflow.claimDelivery' && req.postDataJSON().input.fileId==='hub.mock')
        return r.fulfill({status:409,json:{ok:false}})
      if (name==='mindflow.claimDelivery') return r.fulfill({contentType:'application/octet-stream',body:Buffer.from([1,0,255])})
      if (name==='mindflow.readChat' && node.liveState!=='done') return r.fulfill({status:502,json:{ok:false}})
      const output=name==='mindflow.getSnapshot'?{pages:[{id:'page',title:'StarNote',nodes:[node]}]}:
        {state:'done',entries:[{role:'assistant',text:'已完成验收。[在线查看](https://example.org/report)\nhttp://example.org/。\nfile:///tmp/a javascript:alert(1) https://u:p@example.org <img src=x>'}],
          files:[{name:'验收报告.pdf',id:'opaque',size:3},{name:'发布包.zip',id:'hub.mock',source:'hub'}]}
      return r.fulfill({json:{ok:true,output,remainingMs:300000}})
    })
    await p.goto('http://phone.invalid/')
    await p.locator('#list button').click()
    await p.locator('.delivery').first().waitFor()
    assert.deepEqual(await p.locator('article a').evaluateAll(as=>as.map(a=>[a.href,a.target,a.rel])),
      ['https://example.org/report','http://example.org/'].map(url=>[url,'_blank','noopener noreferrer']))
    assert.equal(await p.locator('article a').first().innerText(),'在线查看 · example.org')
    assert.equal(await p.locator('article img').count(),0)
    const [download]=await Promise.all([p.waitForEvent('download'),p.locator('.delivery').first().click()])
    assert.equal(download.suggestedFilename(),'验收报告.pdf')
    assert.deepEqual(fs.readFileSync(await download.path()),Buffer.from([1,0,255]))
    if (process.env.MF_MOBILE_SHOTS) await p.screenshot({path:path.join(process.env.MF_MOBILE_SHOTS,'delivery-'+width+'.png')})
    await p.getByRole('button',{name:'领取 发布包.zip · 本轮交付'}).click()
    await p.locator('#notice').filter({hasText:'原设备领取'}).waitFor()
    for (const [state,reason] of [['waiting','等待确认'],['failed','检查引擎']]) {
      node.liveState=state
      await p.locator('#refresh').click()
      await p.locator('#reason').filter({hasText:reason}).waitFor()
      assert.equal(await p.locator('.delivery').count(),0)
      assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
    }
    await p.close()
  }
})

test('mobile listings stop at the remote hint or local overflow without widening claim eligibility',async t=>{
  const {scope,page,node,archive}=fixture(t)
  const paths=Array.from({length:41},(_,i)=>path.join(page.workDir,i+'.pdf'))
  for (const file of paths) fs.writeFileSync(file,'fixture')
  archive(paths)
  const outputs=node.outputs
  const device={hash:'fixture'}
  const list=want=>mobileFiles(page,node,scope,device,want)
  const ignored=[{filePath:'brief.md'},{filePath:'file.exe'}]
  const unexpected={get filePath(){throw Error('unnecessary scan')}}
  node.sessionHost='elsewhere'
  node.outputs=ignored
  assert.deepEqual(await list(),{files:[]})
  node.outputs=[...ignored,outputs[0],unexpected]
  assert.match((await list()).fileHint,/其他设备/)
  node.sessionHost='local'
  node.outputs=[outputs[40]]
  const excluded=(await list()).files[0].id
  node.outputs=[...ignored,...outputs,unexpected]
  const result=await list()
  assert.equal(result.files.length,40)
  assert.ok(result.fileHint)
  assert.equal((await list(excluded)).buffer,undefined)
  assert.equal((await list(result.files[39].id)).buffer.toString(),'fixture')
})
