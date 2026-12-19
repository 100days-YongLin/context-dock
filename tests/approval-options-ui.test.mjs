import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {launchChromium,sampleSnapshot} from '../scripts/check-mindflow-dialogs.mjs'

test('enumerated approvals and ordinary free replies',{skip:process.env.MINDFLOW_DIALOG_TESTS!=='1'},async t=>{
  const html=readFileSync(new URL('../mindflow-hub/public/index.html',import.meta.url),'utf8')
  const browser=await launchChromium()
  t.after(()=>browser.close())
  for (const direct of [true,false]) for (const surface of ['.canvas-question','#pending-question-card']) {
    await t.test((direct?'direct':'Orca')+' '+surface,async t=>{
      const p=await browser.newPage({serviceWorkers:'block'})
      t.after(()=>p.close())
      p.setDefaultTimeout(4000)
      const snap=sampleSnapshot(),page=snap.pages[0],node=page.nodes[0]
      snap.pages=[page]
      page.nodes=[node]
      const sid=direct?'aaaaaaaa-aaaa-8aaa-aaaa-aaaaaaaaaaaa':'sample'
      const question={id:'original',ordinal:3,questions:[{title:'是否允许？',options:[{label:'拒绝'},{label:'允许一次'}]}]}
      Object.assign(node,{title:'示例任务',liveState:'waiting',sessionHost:'local',orcaSessionId:sid,
        hasPendingQuestion:true,pendingQuestion:question,pendingQuestionKey:sid+':3'})
      if (direct) {
        node.runtime='direct'
        snap.catalog.hosts[0].directEngines={antigravity:true}
      }
      const calls=[],errors=[]
      p.on('pageerror',err=>errors.push(err.message))
      await p.route('**/*',route=>{
        const req=route.request()
        if (req.url()==='https://mindflow.invalid/') return route.fulfill({contentType:'text/html',body:html})
        if (!req.url().endsWith('/api/request')) return route.abort()
        const {name,input}=req.postDataJSON()
        const reply=output=>route.fulfill({json:{ok:true,output}})
        if (name==='mindflow.getSnapshot' || (name==='mindflow.mutate' && input.op==='selectNode')) return reply(snap)
        if (name==='mindflow.readChat') return reply({state:node.liveState,orcaSessionId:sid,entries:[],pendingQuestion:node.pendingQuestion})
        if (name!=='mindflow.runNode') { errors.push(name);return route.abort() }
        calls.push(input)
        if (calls.length===1) return route.fulfill({json:{ok:false,error:'消息未发送，模拟明确拒绝'}})
        Object.assign(node,{pendingQuestion:null,hasPendingQuestion:false,pendingQuestionKey:'',liveState:'working'})
        return reply(snap)
      })
      await p.goto('https://mindflow.invalid/')
      if (surface.startsWith('#')) await p.click('.wf-node .task-row')
      const form=p.locator(surface),submit=form.locator('.question-submit'),last=form.locator('button.question-option').last()
      await submit.waitFor()
      assert.equal(await form.locator('input').count(),direct?0:1)
      assert.equal(await submit.isDisabled(),true)
      if (direct) await last.click()
      else await form.locator('input').fill('需要修改')
      const answer=direct?'允许一次':'需要修改'
      const request=()=>p.waitForResponse(r=>r.request().postDataJSON()?.name==='mindflow.runNode')
      await Promise.all([request(),submit.click()])
      await submit.waitFor()
      if (direct) assert.equal(await last.getAttribute('aria-pressed'),'true')
      else assert.equal(await form.locator('input').inputValue(),answer)
      await Promise.all([request(),submit.click()])
      await form.waitFor({state:'hidden'})
      assert.equal(calls.length,2)
      assert.ok(calls[0].requestId)
      for (const input of calls) {
        assert.equal(input.requestId,calls[0].requestId)
        assert.equal(input.questionId,question.id)
        assert.equal(input.answerQuestion,true)
        assert.equal(input.steer,true)
        assert.equal(input.promptOverride,'> 是否允许？\n\n'+answer)
      }
      assert.deepEqual(errors,[])
    })
  }
})
