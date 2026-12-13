import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const source = name => fs.readFileSync(new URL('../mindflow-ui/'+name+'.js',import.meta.url),'utf8')
const context = vm.createContext({})
vm.runInContext(source('runtime').match(/function esc\(str\) \{[\s\S]*?\n  \}/)[0]+ '\n'+source('messages'),context)

test('only generated prompts are collapsed, preserving user line breaks',()=>{
  const task='【当前节点任务：Codex Chat】\n你好\n继续'
  const tail='可调用 context_dock MCP 的 get_active_context；完成后请调用 record_task_output 归档核心结论与产出文件。）'
  for (const header of ['', '【本节点挂载的输入上下文】\n资料\n\n', '【上游/前序节点接力背景】\n背景\n\n']) {
    for (const prefix of ['', '若上下文较多']) {
      assert.equal(context.unpackPrompt(header+task+'\n\n（注：'+prefix+tail),'你好\n继续')
    }
    assert.equal(context.unpackPrompt(header+task),header+task)
  }
})

test('chat markup escapes HTML and keeps code literal',()=>{
  const html=context.formatMessageBodyHtml('**示例** <img onerror=x> [链接](javascript:alert)\n```js\n**literal** <b>\n```')
  assert.match(html,/<strong>示例<\/strong>/)
  assert.match(html,/<code>\*\*literal\*\* &lt;b&gt;<\/code>/)
  assert.doesNotMatch(html,/<img|href=/)
})
