#!/usr/bin/env node
// node scripts/check-mindflow-dialogs.mjs
// Optional dependency: NODE_PATH=/path/to/node_modules with Playwright and its Chromium.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {createRequire} from 'node:module'
import {fileURLToPath} from 'node:url'
import {version} from './browser-mcp.mjs'

const origin='https://mindflow.invalid'
const views={desktop:{width:1440,height:900},narrow:{width:375,height:667}}
const dialogs={
  task:'#save-task',workspace:'#save-tab',merge:'#merge-review',confirm:'button[value="accept"]'
}

export function sampleSnapshot() {
  const title='周末城市漫游与公共空间无障碍路线联合调研'
  const pages=['source','target'].map((id,i)=>{
    const name=i?'城市编辑':'路线规划'
    const workDir='/demo/示例资料/'+name+'/'+ 'walkability-research-'.repeat(5)+'archive'
    const nodes=Array.from({length:i?1:7},(_,j)=>({
      id:id+j,parentId:j?id+'0':null,host:'local',agent:'antigravity',model:'gemini-4-neon',
      title:name+' · '+title.repeat(3),duty:'编排路线并核对步行时间',note:'仅供演示的备注。'+title.repeat(4),
      prompt:'核对以下资料中的公交换乘信息。\n'+workDir,inputs:[],outputs:[],liveState:'idle'
    }))
    return {id,title:name+' · '+title.repeat(2),workDir,projectHost:'local',customPage:true,nodes,selectedNodeId:nodes[0].id}
  })
  return {pages,activePageId:'source',selectedNodeId:'source0',hubMode:'standalone',plans:[],shelf:[],
    orcaSessions:[],unboundLiveSessions:[],totalRunning:0,
    tabLabels:{'page:source':'路线规划 · '+title.repeat(2)+'（演示）'},
    tabOrders:{'items:custom':['page:source','page:target']},
    catalog:{projects:[],hosts:[{id:'local',label:'示例工作站 · 城市漫游联合调研小组',online:true}],
      models:[{value:'antigravity::gemini-4-neon',label:'Gemini 4 Neon'}]}}
}

export function launchChromium({scrollbars=false}={}) {
  const require=createRequire(import.meta.url)
  let modulePath
  try { modulePath=require.resolve('playwright') }
  catch {
    const base=path.join(os.homedir(),'.local/share/mindflow-browser','v'+version)
    modulePath=path.join(base,'node_modules/playwright/index.js')
    if (!fs.existsSync(modulePath)) throw Error('未找到 Playwright。请用 NODE_PATH 指向安装了 playwright@1.61.1 的 node_modules，并先运行 playwright install chromium。')
    process.env.PLAYWRIGHT_BROWSERS_PATH=path.join(base,'browsers')
  }
  // Never connect to a running browser or pass a persistent user data directory.
  return require(modulePath).chromium.launch({channel:'chromium',headless:true,ignoreDefaultArgs:scrollbars?['--hide-scrollbars']:[]})
}

// Runs in the page. Native field values can scroll internally. The controls
// themselves and the surrounding form must still fit without sideways scrolling.
export function inspectDialog(box,{scene,action,targetName}) {
  const issues=new Set()
  const tolerance=2
  const bounds=box.getBoundingClientRect()
  if (bounds.left < -tolerance || bounds.top < -tolerance ||
      bounds.right>innerWidth+tolerance || bounds.bottom>innerHeight+tolerance) issues.add('弹窗超出视口')
  for (const el of [box,...box.querySelectorAll('*')]) {
    if (!(el instanceof HTMLElement) || !el.clientWidth || !el.clientHeight) continue
    const label=el.id || el.classList[0] || el.localName
    const rect=el.getBoundingClientRect()
    if (rect.left<bounds.left-tolerance || rect.right>bounds.right+tolerance) issues.add(label+' 横向越界')
    if (el.matches('input,textarea,select,option')) continue
    const css=getComputedStyle(el)
    if (el.scrollWidth>el.clientWidth+tolerance && css.textOverflow!=='ellipsis') issues.add(label+' 横向溢出')
    if (['hidden','clip'].includes(css.overflowY) && el.scrollHeight>el.clientHeight+tolerance)
      issues.add(label+' 纵向裁切')
  }
  // Inspect before any Playwright action can auto-scroll. Check several
  // interior points, since a tiny visible strip can still pass a trial click.
  function onScreen(el) {
    if (!el?.checkVisibility({opacityProperty:true,visibilityProperty:true})) return false
    const r=el.getBoundingClientRect()
    return r.width>0 && r.height>0 && [0.15,0.5,0.85].every(x=>[0.2,0.8].every(y=>
      el.contains(document.elementFromPoint(r.x+x*r.width,r.y+y*r.height))))
  }
  const title=box.querySelector('#modal-title,#confirm-title')
  const primary=box.querySelector(action)
  if (!title?.textContent.trim() || !onScreen(title)) issues.add('首屏标题不可见')
  if (!onScreen(primary)) issues.add('首屏主操作被遮挡或裁切')
  if (scene==='workspace') {
    const foot=primary?.closest('footer,.mf-foot')
    const buttons=foot?.querySelectorAll('button') || []
    const cancel=foot?.querySelector('[data-action="close-modal"]')
    if (buttons.length!==2 || !cancel) issues.add('工作区页脚应只保留取消和保存')
    for (const button of buttons) {
      if (!button.getClientRects().length) continue
      const a=button.getBoundingClientRect(), b=primary.getBoundingClientRect()
      if (a.bottom<=b.top || b.bottom<=a.top) issues.add('工作区页脚按钮换行')
    }
  }
  if (scene==='merge' || scene==='confirm') {
    // A selected <option> may contain the full name while the native control
    // shows only a prefix. Require a separate readable copy inside this dialog.
    const walker=document.createTreeWalker(box,NodeFilter.SHOW_TEXT)
    let found=false
    while (walker.nextNode()) {
      const text=walker.currentNode, el=text.parentElement
      if (!text.data.includes(targetName) || el.closest('select,option,textarea') ||
          !el.checkVisibility({opacityProperty:true,visibilityProperty:true})) continue
      const range=document.createRange()
      range.selectNodeContents(text)
      if (!range.getClientRects().length) continue
      let clipped=false
      for (let p=el;p && p!==box;p=p.parentElement) {
        const css=getComputedStyle(p)
        if ((p.scrollWidth>p.clientWidth+tolerance && css.overflowX!=='visible') ||
            (p.scrollHeight>p.clientHeight+tolerance && ['hidden','clip'].includes(css.overflowY))) clipped=true
      }
      if (!clipped) found=true
    }
    if (!found) issues.add('未展示可核对的完整保留画布名称')
  }
  return [...issues]
}

async function mockPage(context,html,theme,errors) {
  await context.route('**/*',route=>{
    const req=route.request()
    if (req.url()===origin+'/') return route.fulfill({contentType:'text/html',body:html})
    if (req.url()===origin+'/api/events') return route.fulfill({status:204})
    if (req.url()===origin+'/api/request' && req.method()==='POST') {
      const {name}=req.postDataJSON()
      if (name==='mindflow.getSnapshot') return route.fulfill({json:{ok:true,output:sampleSnapshot()}})
      errors.add('意外的接口请求 '+name)
    }
    return route.abort()
  })
  const page=await context.newPage()
  page.setDefaultTimeout(3500)
  page.on('pageerror',error=>errors.add(error.message))
  await page.addInitScript(value=>localStorage.setItem('mindflow_theme',value),theme)
  await page.goto(origin)
  await page.evaluate(()=>document.fonts.ready.then(()=>true))
  if (await page.locator('html').getAttribute('data-theme')!==theme) throw Error('主题未生效')
  return page
}

async function openScene(page,scene) {
  if (scene==='task') {
    // The canvas hover tools may be hidden on touch layouts.
    await page.locator('[data-action="edit-task"][data-node-id="source0"]').first().dispatchEvent('click')
    await page.locator('#task-name').waitFor()
    return
  }
  await page.locator('#ws-tabs [aria-pressed=true]').dispatchEvent('contextmenu')
  await page.locator('#tab-workdir').waitFor()
  if (scene==='workspace') return
  await page.locator('#modal-panel [data-action="merge-page"]').click()
  await page.locator('#merge-target').selectOption('target')
  if (scene==='confirm') await page.locator('#merge-review').click()
}

async function checkScene(browser,html,out,theme,view,scene) {
  const id=[theme,view,scene].join('-')
  const context=await browser.newContext({viewport:views[view],colorScheme:theme,locale:'zh-CN',
    serviceWorkers:'block',reducedMotion:'reduce'})
  const errors=new Set(), screenshots=[]
  let page
  async function capture(suffix='') {
    const file=id+suffix+'.png'
    await page.screenshot({path:path.join(out,file),animations:'disabled'})
    screenshots.push(file)
  }
  try {
    page=await mockPage(context,html,theme,errors)
    await openScene(page,scene)
    const dialog=page.locator(scene==='confirm'?'#action-confirm[open]':'#modal-backdrop[open]')
    await dialog.waitFor()
    await capture()
    const criteria={scene,action:dialogs[scene],targetName:sampleSnapshot().pages[1].title}
    for (const issue of await dialog.evaluate(inspectDialog,criteria)) errors.add(issue)
    const action=dialog.locator(dialogs[scene])
    // Preserve the first view, then expose the bottom of long forms for review.
    const scrolled=await dialog.evaluate(box=>{
      const body=box.querySelector('.mf-form > .mf-body,#confirm-detail')
      if (!body || body.scrollHeight<=body.clientHeight+2) return false
      body.scrollTop=body.scrollHeight
      return body.scrollTop>0
    })
    if (scrolled) {
      await capture('-actions')
      for (const issue of await dialog.evaluate(inspectDialog,criteria)) errors.add('滚动到底后 '+issue.replace('首屏',''))
    }
    // Playwright checks enabled, stable and hit-testable, without submitting.
    await action.click({trial:true})
  } catch(error) {
    errors.add(error.message.split('\n').slice(0,3).join(' '))
    if (page) await capture('-failure').catch(()=>{})
  } finally { await context.close() }
  return {id,viewport:views[view],screenshots,issues:[...errors]}
}

async function main() {
  const out=fs.mkdtempSync(path.join(os.tmpdir(),'mindflow-dialogs-'))
  console.log(out)
  const report={cases:[],errors:[]}
  let browser
  try {
    const html=fs.readFileSync(new URL('../mindflow-hub/public/index.html',import.meta.url),'utf8')
    browser=await launchChromium()
    report.chromium=browser.version()
    for (const theme of ['light','dark']) for (const view of Object.keys(views)) {
      for (const scene of Object.keys(dialogs)) {
        const result=await checkScene(browser,html,out,theme,view,scene)
        report.cases.push(result)
        console.log(result.id,result.issues.join('，') || 'OK')
      }
    }
  } catch(error) {
    report.errors.push(error.message)
    console.error(error.message)
  } finally {
    fs.writeFileSync(path.join(out,'report.json'),JSON.stringify(report,null,2)+'\n')
    await browser?.close()
  }
  if (report.errors.length || report.cases.some(c=>c.issues.length)) process.exitCode=1
}

if (process.argv[1] && fs.realpathSync(process.argv[1])===fileURLToPath(import.meta.url)) await main()
