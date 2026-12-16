import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import vm from 'node:vm'

const ctx=vm.createContext({URL})
const shared=readFileSync(new URL('../mindflow-hub/context.mjs',import.meta.url),'utf8')
vm.runInContext(shared.split('export function workerPrompt')[0].replaceAll('export function ','function '),ctx)
for (const name of ['vendor/markdown-it','messages','deliverables']) {
  vm.runInContext(readFileSync(new URL('../mindflow-ui/'+name+'.js',import.meta.url),'utf8'),ctx)
}
const user={kind:'message',role:'user',text:'完成报告',ordinal:1}
const reply=(text,ordinal=9)=>({kind:'message',role:'assistant',text,ordinal})
const collect=(entries,node={},extra={})=>structuredClone(ctx.collectTurnDeliverables({entries,node,...extra}))
const files=(text,node)=>collect([user,reply(text)],node)
const targets=(text,node)=>files(text,node).map(i=>i.target)

test('review document under a delivery heading, excluding the archive and later sections',()=>{
  const target='./修订稿/Section3_Methodology_中英对照.docx'
  assert.deepEqual(files(`## 一、交付文件与路径

- **英中逐段对照审阅版**
  [Section3_Methodology](${target})
- **ContextDock 归档记录**
  [result.md](/vault/outputs/23/result.md)

## 二、内容覆盖与版面核对
见 [校对表](./checks.pdf) 和 [网站](https://example.org)`),[
    {kind:'file',target,title:'Section3_Methodology_中英对照.docx',type:'DOCX',ordinal:9}
  ])
})

test('only the final reply in the latest completed turn, even when followed by a tool',()=>{
  const old=[user,reply('交付 [旧稿](./old.pdf)',2)]
  const turn=[...old,{...user,ordinal:3},reply('导出 [过程](./process.pdf)',4),
    {kind:'tool',state:'ended',ordinal:5},reply('已交付 [报告](./new.pdf)')]
  const tool={kind:'tool',name:'record_task_output',state:'completed',ordinal:10}
  assert.deepEqual(collect([...turn,tool]),files('已交付 [报告](./new.pdf)'))
  for (const tail of [user,{kind:'error'},{kind:'question'},{...tool,state:'running'},reply('未生成文件')]) {
    assert.deepEqual(collect([...turn,tail]),[])
  }
  for (const liveState of ['failed','working','waiting','blocked','offline']) assert.deepEqual(collect(turn,{liveState}),[])
  assert.deepEqual(collect(turn,{hasPendingQuestion:true}),[])
  const truncated=turn.slice(-2)
  assert.deepEqual(collect(truncated),[])
  assert.deepEqual(collect(truncated,{liveState:'done'},{cursor:{before:5}}),files('已交付 [报告](./new.pdf)'))
})

test('compact delivery links, web titles and cloud docs require positive evidence',()=>{
  assert.deepEqual(targets('[下载压缩包](./bundle.zip)'),['./bundle.zip'])
  assert.deepEqual(targets('[查看报告](./report.md)'),['./report.md'])
  assert.deepEqual(files('[在线演示](https://demo.invalid/run) [飞书交付文档](https://demo.feishu.cn/docx/abc)'),[
    {kind:'url',target:'https://demo.invalid/run',title:'在线演示',type:'网页',ordinal:9},
    {kind:'url',target:'https://demo.feishu.cn/docx/abc',title:'飞书交付文档',type:'云文档',ordinal:9}
  ])
  for (const text of ['[官网](https://demo.invalid)','[文献](https://demo.invalid/ref.pdf)',
    '参考链接：[查看报告](./ref.pdf)','[x.pdf](./x.pdf)（仅供参考）','交付 [文件](./x.pdf)（原始输入）',
    '## 参考资料\n- [x.pdf](./x.pdf)','见 [原文](./a.pdf)','正在生成 [内容](./a.pdf)',
    '> 交付 [引用](./x.pdf)','~~~\n交付 x.pdf\n~~~','请阅读 [README](./README.md)']) assert.deepEqual(files(text),[],text)
})

test('file types, explicit plain paths, inline code, images and decoded deduplication',()=>{
  const names=['plan.pdf','表格.xlsx','slides.pptx','海报.png','clip.mp4','voice.mp3','源文件.tar.gz','main.py','论文.tex']
  const body=names.map(n=>'- ['+n+'](./资料/'+n+')').join('\n')
  const result=files('交付文件：\n'+body+'\n- [副本](file:///project/资料/plan.pdf#L10)',{workDir:'/project'})
  assert.deepEqual(result.map(f=>f.title),names)
  assert.deepEqual(result.map(f=>f.type),['PDF','XLSX','PPTX','PNG','MP4','MP3','GZ','PY','TeX'])
  assert.deepEqual(targets('已导出：/project/报告.pdf、`./demo app/main.py` 和 ![成品](./图.png)'),['/project/报告.pdf','./demo app/main.py','./图.png'])
  assert.deepEqual(targets('交付 [下载](./a%20b.pdf) [重复](<./a b.pdf>)'),['./a%20b.pdf'])
})

test('archived outputs never establish ownership or replace explicit links',()=>{
  const node={outputs:[{filePath:'/archive/old.pdf'},{filePath:'/archive/final.pdf'},{filePath:'/archive/result.md'}]}
  assert.deepEqual(files('已完成',node),[])
  assert.deepEqual(files('上一轮交付 [文件](./old.pdf)',node),[])
  assert.deepEqual(targets('交付 `final.pdf`',node),['/archive/final.pdf'])
  assert.deepEqual(targets('交付 [下载](final.pdf)',node),['final.pdf'])
  node.outputs.push({filePath:'/other/final.pdf'})
  assert.deepEqual(files('交付 `final.pdf`',node),[])
})

test('attached inputs, inherited inputs and repeated assistant attachments are excluded or deduplicated',()=>{
  const request={...user,text:'请核对\n\n【附件文件】\n- [附件 1: 输入.pdf] /work/输入.pdf',images:[{path:'/work/in.png'}]}
  const response={...reply('交付 [文件](./输入.pdf) [上游](./base.docx) [成果](./ok.pdf)'),
    images:[{path:'/work/in.png'},{path:'/work/plot.png'}],files:[{path:'/work/ok.pdf'}]}
  assert.deepEqual(collect([request,response],{inputs:[{filePath:'/work/base.docx'}]},{page:{workDir:'/work'}}).map(i=>i.title),['ok.pdf','plot.png'])
})

test('exclude internal artifacts, unsafe protocols, credentials and invalid targets',()=>{
  for (const path of ['result.md','brief.md','run.json','./logs/all.txt','./cache/a.png','./.git/test.py',
    '/x/node_modules/a.js','./temp.log','javascript:alert(1)','data:text/plain,hi','file://host/private.pdf',
    'https://demo.invalid/outputs/run/result.md','https://name:pass@demo.invalid/a','//host/private.pdf','./bad%00path.pdf','./bad%5Cname.pdf','./%E2%80%AE.pdf']) {
    assert.deepEqual(files('[下载]('+path+')'),[],path)
  }
})
