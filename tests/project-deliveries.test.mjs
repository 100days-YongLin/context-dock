import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import vm from 'node:vm'
import {launchChromium,sampleSnapshot} from '../scripts/check-mindflow-dialogs.mjs'

const read=path=>readFileSync(new URL('../'+path,import.meta.url),'utf8')
test('task identity, normalized archive paths, unsafe inputs and current precedence',()=>{
  const ctx=vm.createContext({URL})
  vm.runInContext(read('mindflow-hub/context.mjs').split('export function workerPrompt')[0].replaceAll('export function ','function '),ctx)
  for (const name of ['vendor/markdown-it','messages','deliverables']) vm.runInContext(read('mindflow-ui/'+name+'.js'),ctx)
  const outputs=['/demo/main.js','/demo/prior/main.js','/demo/.env.json','/demo/result.md','https://user:secret@example.invalid/', 'javascript:alert(1)','/demo/%00.js','https://site.invalid/'].map(filePath=>({filePath}))
  const files=ctx.taskDeliveries({workDir:'/demo'},{outputs},[{target:'./main.js#L3'}])
  assert.deepEqual(Array.from(files,f=>[f.key,f.history]),[['/demo/main.js',false],['/demo/prior/main.js',true],['https://site.invalid/',true]])
  assert.equal(ctx.taskDeliveries({workDir:'/demo'},{outputs},[])[0].history,true)
  assert.equal(ctx.taskDeliveries({workDir:'/demo'},{outputs,inputs:[{filePath:'./main.js'}]},[]).length,2)
})

test('project center scopes, verifies owning sessions and renders inert previews',{
  skip:process.env.MINDFLOW_DIALOG_TESTS!=='1'
},async t=>{
  const browser=await launchChromium()
  t.after(()=>browser.close())
  const html=read('mindflow-hub/public/index.html')
  const snap=sampleSnapshot()
  snap.tabLabels={}
  snap.customGroups=[{id:'other',title:'无关项目'}]
  snap.tabGroups={'page:hidden':'custom:other'}
  const [a,b]=snap.pages
  snap.pages.push({...a,id:'hidden',nodes:[{...a.nodes[0],id:'hidden0',outputs:[{filePath:'/demo/private.pdf'}]}]})
  for (const page of [a,b]) {
    page.title=page.id==='source'?'路线规划':'网站发布'
    page.nodes=page.nodes.slice(0,1)
    page.workDir='/demo'
    Object.assign(page.nodes[0],{title:page===a?'交互原型':'项目报告',liveState:'done',orcaSessionId:page.id,
      lastAssistantMessage:page===a?'已交付 [原型](./map.html)':'已交付 [发布页](https://site.invalid/)',
      outputs:[{filePath:page===a?'/demo/map.html':'/demo/old.pdf'}]})
  }
  for (const width of [375,1280]) {
    const ctx=await browser.newContext({viewport:{width,height:740}})
    const calls=[],errors=[]
    let stale=false,truncated=false
    await ctx.route('**/*',route=>{
      const req=route.request()
      if (req.resourceType()==='document') return route.fulfill({contentType:'text/html',body:html})
      if (!req.url().endsWith('/api/request')) return route.abort()
      const {name,input}=req.postDataJSON()
      let output=snap
      if (name==='mindflow.readChat') output={state:'done',epoch:'demo',entries:[
        {role:'user',text:'请交付'},{role:'assistant',ordinal:4,text:stale?'已变更':a.nodes[0].lastAssistantMessage}]}
      if (name==='mindflow.readTaskFile') {
        calls.push(input)
        output={text:'<script>throw Error("unsafe")</script>',truncated}
      }
      if (name==='mindflow.downloadTaskFile') {
        const name=input.filePath.split('/').pop()
        const bytes=Buffer.from(name==='map.html'?'<script>original</script>':'abc')
        output=truncated?{}:{name,size:bytes.length,base64:bytes.toString('base64')}
      }
      return route.fulfill({json:{ok:true,output}})
    })
    const p=await ctx.newPage()
    p.setDefaultTimeout(3500)
    p.on('pageerror',err=>errors.push(err.message))
    if (width>400) await p.addInitScript(()=>localStorage.setItem('mindflow_theme','light'))
    await p.goto('https://mindflow.invalid/')
    await p.locator('#wf-node-source0').waitFor()
    const shot=async name=>{
      if (process.env.MF_DELIVERY_SHOTS) await p.screenshot({path:process.env.MF_DELIVERY_SHOTS+'/'+width+'-'+name+'.png'})
    }
    await shot('canvas')
    await p.locator('#project-deliveries').click()
    const d=p.locator('#delivery-center')
    assert.deepEqual(await d.locator('nav button').allTextContents(),['全部 3','本轮 2','历史归档 1'])
    assert.equal(await d.evaluate(el=>el.scrollWidth<=el.clientWidth && el.querySelector('.delivery-results').scrollWidth<=el.querySelector('.delivery-results').clientWidth),true)
    await shot('center')
    await d.locator('input').fill('原型')
    await d.getByText('只读预览').click()
    assert.match(await d.locator('pre').innerText(),/^<script>/)
    assert.equal(calls[0].expectedSessionId,'source')
    assert.deepEqual(calls[0].cursor,{epoch:'demo',before:5})
    const save=async()=>{
      const download=p.waitForEvent('download')
      await d.getByText('下载',{exact:true}).click()
      return readFileSync(await (await download).path(),'utf8')
    }
    assert.equal(await save(),'<script>original</script>')
    stale=true
    await d.getByText('只读预览').click()
    await d.getByText(/无法确认该交付/).waitFor()
    assert.equal(calls.length,1)
    stale=false
    truncated=true
    await d.getByText('只读预览').click()
    await d.getByText(/仅显示前 64 KB/).waitFor()
    await d.getByText('下载',{exact:true}).click()
    await d.getByText(/无法下载完整文件/).waitFor()
    truncated=false
    await d.locator('input').fill('')
    await d.locator('nav button').last().click()
    assert.equal(await save(),'abc')
    await p.keyboard.press('Escape')
    await d.waitFor({state:'hidden'})
    assert.deepEqual(errors,[])
    await ctx.close()
  }
})
