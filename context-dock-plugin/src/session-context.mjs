import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { compactInputs, hzpjLine, webLine } from './context.mjs'

const fingerprint = item => createHash('sha256').update(JSON.stringify([
  item.title?.replace(/\.md$/i,''),
  item.content?.trim() || item.filePath
])).digest('hex')

// Keep MindFlow's replaceable selection separate from the user's checks and files.
export function saveSelection(dir, inputs, previous, write) {
  const file = path.join(dir,'mindflow-inputs.json')
  const old = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file,'utf8')) : null
  const legacy = old?.legacy ?? [...new Set(previous.map(fingerprint))]
  const next = {legacy,inputs:compactInputs(inputs)}
  if (JSON.stringify(next) !== JSON.stringify(old)) write(file,next)
}

export function sessionSelection(dir) {
  const file = path.join(dir,'mindflow-inputs.json')
  if (!fs.existsSync(file)) return {inputs:[],legacyMatch:()=>false}
  const {inputs,legacy} = JSON.parse(fs.readFileSync(file,'utf8'))
  return {inputs,legacyMatch:item=>legacy.includes(fingerprint(item))}
}

export function mergeSelection(inputs,node,mdSections,fileEntries,expandHome,preview) {
  const common = {nodeId:node.id,nodeTitle:node.title}
  for (const i of inputs) {
    const content = i.kind==='web' ? webLine(i) : i.kind==='hzpj' ? hzpjLine(i) : i.content || (!i.filePath && i.url)
    if (content) {
      if (!mdSections.some(m=>m.content.trim()===content.trim())) {
        mdSections.push({...common,title:i.title,content,filePath:''})
      }
    } else if (i.filePath) {
      const filePath = expandHome(i.filePath)
      if (fileEntries.some(f=>f.filePath===filePath)) continue
      const exists = fs.existsSync(filePath)
      fileEntries.push({...common,kind:'file',title:i.title,filePath,exists,note:'',
        inlineSnippet:exists && preview ? preview(filePath) : ''})
    }
  }
}

export function formatContext(root,targetNode,mdSections,fileEntries) {
  const lines = [
    `# ContextDock 激活上下文简报`,
    `- 当前焦点项目节点: **${targetNode.id === '_global' ? '全局上下文' : targetNode.id}**`,
    targetNode.workDir ? `- 关联本地工作目录: \`${targetNode.workDir}\`` : `- 上下文主库目录: \`${root}\``,
    `- 已激活条目数: **${mdSections.length} 项 Markdown 规范 + ${fileEntries.length} 项文件/产出上下文**`,
    ''
  ]

  if (mdSections.length > 0) {
    lines.push('## 一、 激活的 Markdown 规范与背景上下文', '')
    for (const sec of mdSections) {
      const scopeTag = sec.nodeId === '_global' ? '🌐 全局上下文' : `📁 ${sec.nodeId}`
      lines.push(`### [${scopeTag}] ${sec.title}`, '', sec.content.trim(), '')
    }
  }

  if (fileEntries.length > 0) {
    lines.push('## 二、 挂载的必读参考文件与历史产出文件', '')
    lines.push(
      '> 请根据任务需要直接使用你的文件读取工具读取下列绝对路径文件的完整最新内容：',
      ''
    )
    for (const f of fileEntries) {
      lines.push(
        `- **[${f.nodeTitle}] ${f.title}** (${f.kind}) — 路径: \`${f.filePath}\`${f.note ? ` | 说明: ${f.note}` : ''}${f.exists ? '' : ' ⚠️ 路径当前不存在'}`
      )
      if (f.inlineSnippet) {
        lines.push('  ```text', ...f.inlineSnippet.split('\n').map((l) => `  ${l}`), '  ```')
      }
    }
    lines.push('')
  }

  lines.push(
    '## 三、 产出归档约定',
    '',
    `- 完成任务交付物或得出核心结论后，请调用 \`context_dock\` MCP 的 \`record_task_output\` 工具（传入 \`nodeId: "${targetNode.id}"\`、简明 \`title\`、核心结论 \`summary\` 以及新增/修改的 \`files\` 路径数组），以便自动归档至该节点的「产出文件」栏。`
  )

  return {
    vaultDir: root,
    targetNodeId: targetNode.id,
    targetNodeTitle: targetNode.title,
    workDir: targetNode.workDir || '',
    mdCount: mdSections.length,
    fileCount: fileEntries.length,
    mdSections,
    fileEntries,
    compiledMarkdown: lines.join('\n')
  }
}
