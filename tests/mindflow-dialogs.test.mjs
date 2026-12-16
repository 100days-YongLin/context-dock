import test from 'node:test'
import assert from 'node:assert/strict'
import {sampleSnapshot,launchChromium,inspectDialog} from '../scripts/check-mindflow-dialogs.mjs'

test('dialog fixture exercises the full workspace menu, long paths and 7+1 nodes',()=>{
  const snapshot=sampleSnapshot()
  const [from,to]=snapshot.pages
  assert.deepEqual(snapshot.pages.map(p=>p.nodes.length),[7,1])
  assert.equal(snapshot.activePageId,from.id)
  assert.ok(snapshot.tabLabels['page:'+from.id] && snapshot.tabOrders['items:custom'].length)
  assert.ok(to.title.length>30 && to.workDir.length>100)
  assert.notEqual(from.workDir,to.workDir)
  assert.equal(from.nodes[0].orcaSessionId,undefined)
})

// Explicit opt-in keeps a checkout without Playwright usable for node --test.
test('dialog checks reject broken layouts before scrolling', {
  skip:process.env.MINDFLOW_DIALOG_TESTS!=='1' && 'Set MINDFLOW_DIALOG_TESTS=1 to run Chromium controls'
},async t=>{
  const browser=await launchChromium()
  t.after(()=>browser.close())
  const page=await browser.newPage({viewport:{width:375,height:667}})
  const name=sampleSnapshot().pages[1].title
  const inspect=async(scene,body='',css='',extra='')=>{
    await page.setContent(`<style>
      dialog{width:290px;max-height:480px}h2{margin:0}button{height:36px}
      main{max-height:200px;overflow:auto}select,input{max-width:100%}
      ${css}</style>
      <dialog><h2 tabindex="-1" autofocus id="modal-title">标题</h2>
      <main>${body}</main><footer>${extra}<button data-action="close-modal">取消</button>
      <button id="save">保存</button></footer></dialog>
      <script>document.querySelector('dialog').showModal()</script>`)
    return page.locator('dialog').evaluate(inspectDialog,{action:'#save',scene,targetName:name})
  }
  assert.deepEqual(await inspect('workspace','<input value="'+name+'"><div style="height:800px"></div>'),[])
  assert.match((await inspect('task','<div style="height:800px"></div>','main{max-height:none}')).join(),/首屏主操作/)
  assert.match((await inspect('workspace','','','<button>恢复原名</button>')).join(),/只保留/)
  assert.match((await inspect('workspace','','footer button{display:block}')).join(),/换行/)
  assert.match((await inspect('task','','h2{visibility:hidden}')).join(),/首屏标题/)
  assert.match((await inspect('task','','footer{position:relative}footer:after{content:"";position:absolute;inset:0}')).join(),/主操作/)
  assert.match((await inspect('task','<div style="width:700px">路径</div>')).join(),/横向/)
  assert.match((await inspect('task','<div style="height:10px;overflow:hidden">第一行<br>第二行</div>')).join(),/纵向裁切/)
  const select='<select><option>'+name+'</option></select>'
  assert.match((await inspect('merge',select)).join(),/完整保留/)
  assert.match((await inspect('merge',select+'<p>'+name+'</p>','p{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}')).join(),/完整保留/)
  assert.deepEqual(await inspect('merge',select+'<p>'+name+'</p>'),[])
})
