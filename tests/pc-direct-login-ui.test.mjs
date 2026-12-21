import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {launchChromium} from '../scripts/check-mindflow-dialogs.mjs'

const shots=process.env.MINDFLOW_LOGIN_SCREENSHOTS
const draft='对照两条虚构路线，整理步行距离。'
const models=[{id:'neon',label:'示例 Neon'},{id:'carbon',label:'示例 Carbon'}]
function device(id,label,status) {
  return {id,label,online:true,orcaAvailable:false,directEngines:{codex:true,antigravity:true},
    directStatus:{codex:'ready',antigravity:status},
    directModels:{codex:[{id:'demo',label:'示例模型'}],antigravity:status==='ready'?models:[]}}
}

test('PC new task · Antigravity login and manual detection',{
  skip:process.env.MINDFLOW_DIALOG_TESTS!=='1' && 'Set MINDFLOW_DIALOG_TESTS=1 for Chromium'
},async t=>{
  const html=readFileSync(new URL('../mindflow-hub/public/index.html',import.meta.url),'utf8')
  const browser=await launchChromium()
  t.after(()=>browser.close())

  async function open(t,{mode='remote-bridged',status='error',remote=false,legacy=false,width=1360}={}) {
    const home=device(mode==='local'?'local':'laptop','演示笔记本',status)
    const away=device('mini','演示工作站',status)
    const host=remote?away:home
    const snap={hubMode:mode,nativeOnly:true,activePageId:'demo',defaultWorker:home.id,
      hubConfig:mode==='remote-bridged'?{enabled:true,workerId:home.id}:undefined,
      catalog:{hosts:[home,away],models:[],projects:[]},plans:[],shelf:[],orcaSessions:[],
      pages:[{id:'demo',title:'城市漫步',projectHost:home.id,workDir:'/demo/routes',
        nodes:[{id:'sample',title:'示例路线',host:home.id,runtime:'direct',agent:'codex',model:'demo',liveState:'idle',x:80,y:80}]}]}
    const context=await browser.newContext({serviceWorkers:'block',viewport:{width,height:900}})
    t.after(()=>context.close())
    const p=await context.newPage()
    p.setDefaultTimeout(3500)
    const errors=[],logins=[],checks=[]
    p.on('pageerror',e=>errors.push(e.message))
    await p.addInitScript(()=>{
      window.copies=[]
      Object.defineProperty(navigator,'clipboard',{value:{writeText:async s=>window.copies.push(s)}})
    })
    const origin='http://127.0.0.1:31234'
    await context.route('**/*',route=>{
      const req=route.request()
      if(req.url()===origin+'/')return route.fulfill({contentType:'text/html',body:html})
      if(req.url()!==origin+'/api/request')return route.abort()
      const {name,input}=req.postDataJSON()
      const ok=output=>route.fulfill({json:{ok:true,output}})
      if(name==='mindflow.getSnapshot'){
        if(input?.forceCatalog)checks.push(input)
        return ok(snap)
      }
      if(name==='mindflow.loginDirect'){
        logins.push(input)
        return legacy?route.fulfill({status:404,json:{ok:false,error:'unsupported'}}):ok({opened:true})
      }
      if(name==='mindflow.getAccessMode')return ok({mode:'default'})
      if(name==='mindflow.client' && input.op==='status')return ok({agents:[],bindings:[]})
      errors.push(name)
      return route.abort()
    })
    await p.goto(origin)
    await p.locator('.zoom-btn[data-action="add-root-task"]').click()
    await p.fill('#task-name','路线对照')
    await p.fill('#task-text',draft)
    if(remote)await p.selectOption('#task-host',away.id)
    const button=p.locator('#task-login-direct'),refresh=p.locator('#refresh-models')
    assert.ok(await button.isHidden())
    await p.locator('#task-engines label').filter({hasText:'Antigravity'}).click()
    const note=p.locator('#task-login'),model=p.locator('#task-model')
    const picture=async name=>{
      if(!shots)return
      await p.evaluate(()=>document.fonts.ready.then(()=>true))
      await note.evaluate(el=>el.scrollIntoView({block:'end',behavior:'instant'}))
      await p.screenshot({path:join(shots,name+'.png')})
    }
    const verify=async()=>{
      assert.equal(await p.inputValue('#task-name'),'路线对照')
      assert.equal(await p.inputValue('#task-text'),draft)
      assert.equal(await p.inputValue('#task-host'),host.id)
      assert.ok(await p.locator('#task-engines input[value=antigravity]').isChecked())
      assert.deepEqual(errors,[])
    }
    const retry=async status=>{
      Object.assign(host,device(host.id,host.label,status))
      const count=checks.length
      await refresh.click()
      await p.waitForFunction(()=>!document.querySelector('#refresh-models').disabled)
      assert.equal(checks.length,count+1)
      assert.deepEqual(checks.at(-1),{forceCatalog:true,host:host.id})
      await verify()
    }
    assert.deepEqual(logins,[])
    assert.deepEqual(checks,[])
    return {p,button,refresh,note,model,logins,checks,retry,verify,picture}
  }

  for(const mode of ['local','remote-bridged'])await t.test(mode+' probe error requires an explicit local login click',async t=>{
    const f=await open(t,{mode})
    assert.match(await f.note.innerText(),/探测失败.*未知/)
    assert.equal(await f.model.locator('option').count(),1)
    assert.equal(await f.button.innerText(),'登录 Antigravity')
    assert.equal(await f.refresh.innerText(),'重新检测')
    await f.picture(mode+'-error')
    await f.button.click()
    await f.p.getByText('已打开终端',{exact:true}).waitFor()
    assert.ok(await f.button.isDisabled())
    await f.button.dispatchEvent('click')
    assert.deepEqual(f.logins,[{agent:'antigravity',host:mode==='local'?'local':'laptop'}])
    assert.deepEqual(f.checks,[])
    await f.picture(mode+'-opened')
    await f.retry('ready')
    assert.ok(await f.button.isHidden())
    assert.equal(await f.model.inputValue(),'antigravity::default')
    assert.equal(await f.model.locator('option').count(),3)
    assert.equal(f.logins.length,1)
  })

  await t.test('signed-out bridged local worker falls back to copy on an old Dashboard',async t=>{
    const f=await open(t,{status:'signed-out',legacy:true})
    assert.match(await f.note.innerText(),/未登录/)
    await f.picture('signed-out')
    await f.button.click()
    await f.p.getByText('复制登录命令',{exact:true}).waitFor()
    await f.button.click()
    assert.deepEqual(await f.p.evaluate(()=>window.copies),['agy login'])
    assert.deepEqual(f.logins,[{agent:'antigravity',host:'laptop'}])
    assert.deepEqual(f.checks,[])
    await f.verify()
  })

  for(const mode of ['remote-bridged','standalone'])await t.test(mode+' remote target only copies the fixed command',async t=>{
    const f=await open(t,{remote:true,mode,width:390})
    assert.equal(await f.button.innerText(),'复制登录命令')
    assert.match(await f.note.innerText(),/演示工作站.*agy login/)
    await f.picture(mode+'-remote')
    await f.button.click()
    assert.deepEqual(await f.p.evaluate(()=>window.copies),['agy login'])
    await f.retry('ready')
    assert.deepEqual(f.logins,[])
  })

  await t.test('explicit model survives a failed probe and subsequent recovery',async t=>{
    const f=await open(t,{status:'ready'})
    assert.ok(await f.button.isHidden())
    await f.model.selectOption('antigravity::carbon')
    await f.retry('error')
    assert.equal(await f.model.inputValue(),'antigravity::carbon')
    await f.picture('model-retained')
    await f.retry('ready')
    assert.equal(await f.model.inputValue(),'antigravity::carbon')
    assert.deepEqual(f.logins,[])
  })
})
