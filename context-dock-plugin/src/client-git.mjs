// The installation is the checkout that loaded this module. No caller-provided paths.
import {execFile,execFileSync} from 'node:child_process'
import {promisify} from 'node:util'
import {fileURLToPath} from 'node:url'
import path from 'node:path'
import fs from 'node:fs'

const execute=promisify(execFile)
export const root=path.resolve(fileURLToPath(new URL('../../',import.meta.url)))
export const meta=path.join(root,'.git','mindflow-client')
const official=/^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)100days-YongLin\/context-dock(?:\.git)?$/i
const flags=['-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false','-c','commit.gpgSign=false',
  '-c','user.name=MindFlow Local','-c','user.email=personal@localhost','-c','core.quotePath=false']
export const gitEnv={
  PATH:process.env.PATH,HOME:process.env.HOME,LANG:'en_US.UTF-8',GIT_TERMINAL_PROMPT:'0',
  GIT_OPTIONAL_LOCKS:'0',GIT_SSH_COMMAND:'ssh -o BatchMode=yes -o StrictHostKeyChecking=yes -o UpdateHostKeys=no'
}

export async function git(cwd,args,extra={}) {
  try {
    const {stdout}=await execute('git',[...flags,...args],{cwd,env:{...gitEnv,...extra},timeout:60000,maxBuffer:16*1024*1024})
    return stdout.replace(/\n$/,'')
  } catch {
    throw Error('Git '+args[0]+' 失败，请检查仓库、文件权限与 Git 状态。')
  }
}

export async function officialOrigin() {
  const configured=await git(root,['config','--get-all','remote.origin.url']).catch(()=>'')
  return official.test(configured) && configured===await git(root,['remote','get-url','--all','origin']).catch(()=>'')
}

export function initializePersonal() {
  // Called only before a fresh install. Never change a dev checkout on setup reruns.
  if (!fs.lstatSync(path.join(root,'.git'),{throwIfNoEntry:false})?.isDirectory()) return false
  const run=(...args)=>execFileSync('git',[...flags,...args],{cwd:root,env:gitEnv,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim()
  try {
    const origin=run('config','--get-all','remote.origin.url')
    if (!official.test(origin) || run('remote','get-url','--all','origin')!==origin ||
        run('branch','--show-current')!=='main' || run('branch','--list','personal') ||
        run('rev-parse','HEAD')!==run('rev-parse','refs/remotes/origin/main') ||
        run('status','--porcelain','--untracked-files=all')) return false
    run('switch','--no-track','-c','personal')
    return true
  } catch {return false}
}

export async function inspect() {
  if (!fs.lstatSync(path.join(root,'.git'),{throwIfNoEntry:false})?.isDirectory() ||
      await git(root,['rev-parse','--show-toplevel'])!==root) throw Error('需要在独立的 Git 安装目录中运行。')
  const [branch,version,changes,official]=await Promise.all([
    git(root,['branch','--show-current']),git(root,['rev-parse','HEAD']),
    git(root,['status','--porcelain','--untracked-files=all']),officialOrigin()
  ])
  const dirty=!!changes || ['index.lock','MERGE_HEAD','CHERRY_PICK_HEAD','REVERT_HEAD','rebase-merge','rebase-apply','BISECT_LOG']
    .some(f=>fs.existsSync(path.join(root,'.git',f)))
  return {branch,version,dirty,official}
}
