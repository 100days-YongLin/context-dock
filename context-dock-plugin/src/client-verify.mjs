import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {git,root} from './client-git.mjs'

const execute=promisify(execFile)
const names=text=>text.split('\0').filter(Boolean)
const source=/^(?:scripts\/build-mindflow\.mjs|mindflow-ui\/(?!vendor\/).+\.(?:js|css|html)|(?:context-dock-plugin\/src|mindflow-hub)\/[^/]+\.mjs|context-dock-plugin\/src\/editor\.html|mindflow-hub\/public\/index\.html|tests\/[^/]+\.test\.mjs)$/
const protectedFile=/(?:^|\/)(?:\.|ContextVault(?:\/|$)|data\/|node_modules\/|.*(?:credentials?|secrets?|private[-_]key)|orca-plugin\.json|remote-hub\.json|mindflow\.json|hub-state\.json)/i
const sensitive=/(?:-----BEGIN [\w ]*PRIVATE KEY-----|https:\/\/open\.(?:feishu\.cn|larksuite\.com)\/open-apis\/bot\/v2\/hook\/[\w-]{16,}|\b(?:ghp_|github_pat_|sk-)[\w-]{20,}|(?:password|access_token|api_key|appSecret|signSecret)\s*['"]?\s*[:=]\s*['"][^'"]{10,})/i
const generated=['context-dock-plugin/src/editor.html','mindflow-hub/public/index.html']
export const isGenerated=f=>generated.includes(f)||f.endsWith('/prompt-decoder.mjs')

const repositoryMetadata=/^(?:\.github\/(?:workflows\/[\w.-]+\.ya?ml|ISSUE_TEMPLATE\/[\w.-]+\.(?:md|ya?ml)|PULL_REQUEST_TEMPLATE\.md)|(?:context-dock-plugin\/)?\.git(?:ignore|attributes))$/
function validate(files,upgrade=false) {
  for (const file of files) {
    if (upgrade && repositoryMetadata.test(file)) continue
    if (/[\x00-\x1f\\]/.test(file) || protectedFile.test(file) || (!upgrade && !source.test(file))) {
      throw Error('变更含受保护路径或非客户端源码，请移出资料、配置、密钥及无关文件。')
    }
  }
}

export async function changed(base,tree) {
  return names(await git(root,['diff','--no-renames','--name-only','-z',base,tree]))
}

export async function checkTree(base,tree,upgrade=false) {
  const files=await changed(base,tree)
  validate(files,upgrade)
  const list=names(await git(root,['ls-tree','-r','-z',tree]))
  if (list.some(line=>!/^100(?:644|755) blob /.test(line))) throw Error('不支持符号链接或嵌套仓库。')
  if (files.length && !upgrade) {
    const patch=await git(root,['diff','--no-ext-diff','--no-textconv','--no-renames','-U0',base,tree])
    if (patch.split('\n').some(l=>l.startsWith('+') && sensitive.test(l) || l.startsWith('Binary files '))) {
      throw Error('检测到疑似凭据或二进制文件，请移除后重试。')
    }
  }
  return files
}

// A private index includes unstaged edits and new source files without staging
// anything in either the user's checkout or the agent's worktree.
export async function snapshot(dir,base,index) {
  const files=names(await git(dir,['ls-files','--others','--exclude-standard','-z']))
  const edits=names(await git(dir,['diff','--no-renames','--name-only','-z',base,'--','.']))
  validate([...files,...edits])
  for (const file of new Set([...files,...edits])) {
    const target=path.join(dir,file)
    const st=fs.lstatSync(target,{throwIfNoEntry:false})
    if (!st) continue
    if (!st.isFile() || fs.realpathSync(target)!==target || st.size>8*1024*1024) {
      throw Error('变更只支持 8 MB 以内的普通源码文件。')
    }
    if (files.includes(file) && sensitive.test(fs.readFileSync(target,'utf8'))) {
      throw Error('新增文件疑似包含凭据，请移除后重试。')
    }
  }
  const env={GIT_INDEX_FILE:index}
  await git(dir,['read-tree','HEAD'],env)
  await git(dir,['add','-A','--','.'],env)
  const tree=await git(dir,['write-tree'],env)
  await checkTree(base,tree)
  return tree
}

export async function preview(base,tree) {
  const files=await changed(base,tree)
  let diff=''
  if (files.length) {
    const patch=await git(root,['diff','--no-ext-diff','--no-textconv','--no-renames','-U2',base,tree,'--','.',
      ...generated.map(f=>':(exclude)'+f)])
    diff=patch.split('\n').map(line=>sensitive.test(line)?'[已隐藏敏感内容]':line).join('\n')
    if (diff.length>64000) diff=diff.slice(0,64000)+'\n… 其余变更请在临时工作区查看'
    if (!diff) diff='仅构建产物发生变化'
  }
  return {files,diff}
}

export async function temporary(fn) {
  const tmp=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'mindflow-verify-')))
  try { return await fn(tmp) }
  finally { fs.rmSync(tmp,{recursive:true,force:true}) }
}

// No Git metadata, inherited process secrets, real Orca profile or mounted vault.
export async function verifyTree(base,tree,upgrade=false) {
  return temporary(async tmp=>{
    const dir=path.join(tmp,'src'),home=path.join(tmp,'home'),scratch=path.join(tmp,'tmp')
    for (const p of [dir,home,scratch]) fs.mkdirSync(p)
    const index={GIT_INDEX_FILE:path.join(tmp,'index'),GIT_WORK_TREE:dir}
    await git(root,['read-tree',tree],index)
    await git(root,['checkout-index','--all','--prefix='+dir+'/'],index)
    const env={HOME:home,TMPDIR:scratch,LANG:'en_US.UTF-8',PATH:path.dirname(process.execPath)+':/usr/bin:/bin:/usr/sbin:/sbin',
      CONTEXT_DOCK_VAULT:path.join(home,'ContextVault'),ORCA_USER_DATA_PATH:path.join(home,'orca'),
      ORCA_CLI_COMMAND:path.join(home,'no-orca'),CODEX_HOME:path.join(home,'.codex'),GIT_CONFIG_GLOBAL:'/dev/null'}
    const tests=fs.readdirSync(path.join(dir,'tests')).filter(f=>/^[\w.-]+\.test\.mjs$/.test(f)&& !/client/i.test(f)).map(f=>'tests/'+f)
    if (!tests.length) throw Error('未找到可运行的回归测试。')
    async function run(args,label) {
      try {
        return (await execute(process.execPath,args,{cwd:dir,env,timeout:180000,maxBuffer:8*1024*1024})).stdout
      } catch (err) {
        const failed=String(err.stdout||'').match(/^not ok (\d+)/m)
        throw Error(label+(err.killed?'超时':'失败')+(failed?'，第 '+failed[1]+' 项未通过':'')+'，请在临时工作区检查。')
      }
    }
    await run(['scripts/build-mindflow.mjs'],'构建')
    await run(['scripts/build-mindflow.mjs','--check'],'构建一致性检查')
    await git(root,['add','-u','--','.'],index)
    const built=await git(root,['write-tree'],index)
    await checkTree(base,built,upgrade)
    const result=await run(['--test','--test-concurrency=3',...tests],'回归测试')
    const count=result.match(/^# pass (\d+)/m)?.[1]
    return {built,summary:'构建及一致性检查通过，'+tests.length+' 个测试文件通过'+(count?'（'+count+' 项）':'')}
  })
}
