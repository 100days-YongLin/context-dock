#!/usr/bin/env node
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {createHash} from 'node:crypto'
import {spawnSync} from 'node:child_process'
import {setup} from './setup.mjs'
import {root,template} from './configure-mcp-path.mjs'

const self=fileURLToPath(import.meta.url)
const source=fs.realpathSync(root)
const bundleId='local.context-dock.mindflow'
const usage='node scripts/setup-macos.mjs [--standalone] [--check | --doctor | --build-only 临时目录]'
const stat=file=>fs.lstatSync(file,{throwIfNoEntry:false})
const appName='MindFlow.app'

function run(cmd,args,input,env=process.env) {
  const r=spawnSync(path.isAbsolute(cmd)?cmd:'/usr/bin/'+cmd,args,{cwd:source,encoding:'utf8',input,env,timeout:180000})
  if (r.error || r.status!==0) throw Error([cmd,cmd==='xcrun'?args[0]:'','失败',r.signal || r.status,(r.error?.message || r.stderr || r.stdout || '').trim()].filter(Boolean).join(' '))
  return r.stdout.trim()
}

// Earlier bundles hashed the entire CLI. Keep the exact pre-standalone
// release fingerprints only while its compiler recipe, Swift and icon match.
const previousBuilds=new Map([
  ['fc541961e0f8a4eb1f3c8030b7ab744d51c20d3ca8fa5a93e4d9e94a6b9a594a','c4880d64910f9ed70c44305468db67e5cb8111875d401e83223393afea112f96'],
  ['d93a1f8f820888e71986867465945c899d90225b25c9d94504b7677fe40d6002','3ce399cd868082864b0195fb7c6a2e1c42e0350535c5c4f2243e6909005e1060']
])

function inputs() {
  const dir=path.join(source,'macos/MindFlow')
  const swift=fs.readdirSync(dir).filter(f=>f.endsWith('.swift')).sort().map(f=>path.join(dir,f))
  const icon=path.join(dir,'AppIcon.icns')
  if (!swift.length || !stat(icon)?.isFile()) throw Error('请确认 macos/MindFlow 下的 Swift 源码和 AppIcon.icns 完整。')
  const arch={arm64:'arm64',x64:'x86_64'}[process.arch]
  if (!arch) throw Error('仅支持 Apple Silicon 和 Intel Mac。')
  const hash=createHash('sha256').update(arch).update(template.version).update(bundleId).update(compile.toString())
  for (const file of [icon,...swift]) {
    if (!stat(file)?.isFile()) throw Error('打包输入必须为普通文件。')
    const data=fs.readFileSync(file)
    if (file===icon && (data.length<=8 || data.toString('ascii',0,4)!=='icns' || data.readUInt32BE(4)!==data.length)) {
      throw Error('AppIcon.icns 格式无效。')
    }
    hash.update(JSON.stringify([path.basename(file),data.length])).update(data)
  }
  return {swift,icon,arch,digest:hash.digest('hex')}
}

function inspect(app,build) {
  const existing=stat(app)
  if (!existing) return null
  const conflict='无法确认此 App 属于当前安装，已保留原文件。请核对 '+app+'，或用 ./open-console.sh --web 打开网页版。'
  const contents=path.join(app,'Contents'),plist=path.join(contents,'Info.plist')
  const binary=path.join(contents,'MacOS/MindFlow')
  if (![app,contents,path.dirname(binary),path.join(contents,'Resources')].every(p=>stat(p)?.isDirectory()) ||
      ![plist,binary,path.join(contents,'Resources/AppIcon.icns')].every(p=>stat(p)?.isFile())) throw Error(conflict)
  let info
  try {
    info=JSON.parse(run('plutil',['-convert','json','-o','-',plist]))
    fs.accessSync(binary,fs.constants.X_OK)
    run('codesign',['--verify','--strict','--deep',app])
  } catch { throw Error('签名或包结构校验失败。'+conflict) }
  if (info.CFBundleIdentifier!==bundleId || info.CFBundleExecutable!=='MindFlow' ||
      info.MindFlowSourceRoot!==source || !/^[a-f0-9]{64}$/.test(info.MindFlowBuildHash)) throw Error(conflict)
  return {ino:existing.ino,dev:existing.dev,current:info.MindFlowBuildHash===build.digest || info.MindFlowBuildHash===previousBuilds.get(build.digest)}
}

function requireStopped(app) {
  // Check this exact executable, not a name or a bundle ID shared by other copies.
  const binary=path.join(app,'Contents/MacOS/MindFlow')
  const r=spawnSync('/usr/sbin/lsof',['-nP','-t','-a','-d','txt',binary],{encoding:'utf8',timeout:10000})
  if (r.stdout?.trim()) throw Error('MindFlow 正在运行。请按 ⌘Q 先退出 App，再重新运行安装命令。已保留原版本。')
  if (r.error || r.status!==1 || r.stderr?.trim()) throw Error('无法确认 MindFlow 已退出，未替换原版本。')
}

function compile(stage,build) {
  const app=path.join(stage,appName),contents=path.join(app,'Contents')
  for (const dir of ['MacOS','Resources']) fs.mkdirSync(path.join(contents,dir),{recursive:true})
  const plist={
    CFBundleIdentifier:bundleId,CFBundleExecutable:'MindFlow',CFBundleName:'MindFlow',
    CFBundleDisplayName:'MindFlow',CFBundlePackageType:'APPL',CFBundleIconFile:'AppIcon.icns',
    CFBundleShortVersionString:template.version,CFBundleVersion:template.version,
    LSMinimumSystemVersion:'13.0',NSHighResolutionCapable:true,NSPrincipalClass:'NSApplication',
    NSAppTransportSecurity:{NSAllowsLocalNetworking:true},
    MindFlowSourceRoot:source,MindFlowBuildHash:build.digest
  }
  run('plutil',['-convert','xml1','-o',path.join(contents,'Info.plist'),'-'],JSON.stringify(plist))
  fs.copyFileSync(build.icon,path.join(contents,'Resources/AppIcon.icns'))
  // Swift 6.4 traps even on -version with a non-ASCII TMPDIR. Use a
  // private, short scratch path without changing the user's checkout or HOME.
  const scratch=fs.mkdtempSync('/tmp/mindflow-swift-')
  try {
    run('xcrun',['swiftc',...build.swift,'-target',build.arch+'-apple-macosx13.0','-framework','AppKit','-framework','WebKit',
      '-module-cache-path',path.join(scratch,'modules'),'-O','-o',path.join(contents,'MacOS/MindFlow')],
      undefined,{...process.env,TMPDIR:scratch})
  } finally { fs.rmSync(scratch,{recursive:true,force:true}) }
  run('codesign',['--force','--sign','-','--timestamp=none',app])
  if (!inspect(app,build)?.current) throw Error('新 App 校验失败。')
  // A same-volume exchange keeps the previous bundle intact until verification.
  // EXCL also protects a newly appeared directory on first installation.
  run('xcrun',['clang','-x','c','-','-o',path.join(stage,'publish')],`
    #include <stdio.h>
    int main(int argc, char **argv) {
      if (argc != 4) return 2;
      if (!renamex_np(argv[1],argv[2],argv[3][0]=='s'?RENAME_SWAP:RENAME_EXCL)) return 0;
      perror("renamex_np");
      return 1;
    }`)
  return app
}

function publish(stage,bundle,dest,previous,build) {
  const current=inspect(dest,build)
  if (current?.ino!==previous?.ino || current?.dev!==previous?.dev || inputs().digest!==build.digest) {
    throw Error('安装目标或源码已变更，未替换 App，请重新运行。')
  }
  const exchange=(from,to)=>run(path.join(stage,'publish'),[from,to,previous?'swap':'exclusive'])
  if (previous) requireStopped(dest)
  exchange(bundle,dest)
  try {
    const displaced=stat(bundle)
    if (displaced?.ino!==previous?.ino || displaced?.dev!==previous?.dev || !inspect(dest,build)?.current) {
      throw Error('安装后的 App 校验失败。')
    }
  } catch (error) {
    try { exchange(dest,bundle) } catch {
      throw Object.assign(Error('无法自动回滚，已保留安装现场，请检查 '+stage),{keepStage:true})
    }
    throw error
  }
}

function tempOutput(dir,home) {
  const real=fs.realpathSync(dir)
  // macOS mktemp may use the Darwin per-user directory even if TMPDIR is overridden.
  const roots=[os.tmpdir(),'/tmp',run('getconf',['DARWIN_USER_TEMP_DIR'])]
  const temporary=roots.some(tmp=>tmp && fs.existsSync(tmp) && real.startsWith(fs.realpathSync(tmp)+'/'))
  const user=fs.existsSync(home)?fs.realpathSync(home):path.resolve(home)
  if (!temporary || real===user || real===path.join(user,'Applications')) {
    throw Error('--build-only 请使用 mktemp -d 新建的临时目录。')
  }
  return real
}

export function setupMacOS(args,{web=setup,home=os.homedir()}={}) {
  const standalone=args.includes('--standalone')
  if (standalone) args=args.toSpliced(args.indexOf('--standalone'),1)
  const dashboard=flags=>web(standalone?[...flags,'--standalone']:flags)
  const [mode,output]=args
  if (mode==='--help' && args.length===1) return console.log(usage+'\n--standalone 无需 Orca；默认安装或更新，--build-only 仅构建签名包，不访问 Orca 或启动服务。')
  const only=mode==='--build-only'
  if (only ? standalone || args.length!==2 || !output : args.length && (args.length!==1 || !['--check','--doctor'].includes(mode))) {
    throw Object.assign(Error(usage),{exitCode:2})
  }
  if (process.platform!=='darwin' || Number(os.release().split('.')[0])<22) throw Error('需要 macOS 13 或更高版本。')
  if (Number(process.versions.node.split('.')[0])<22) throw Error('需要 Node.js 22 或更高版本。')
  const parent=only?tempOutput(output,home):path.join(home,'Applications')
  if (stat(parent) && !stat(parent).isDirectory()) throw Error('目标目录不是普通目录，已停止。')
  const dest=path.join(parent,appName)
  const build=inputs()
  const previous=inspect(dest,build)
  if (mode==='--doctor') {
    dashboard(['--doctor'])
    if (!previous?.current) throw Error('MindFlow.app 未安装或需要更新，请运行 node scripts/setup-macos.mjs'+(standalone?' --standalone':'')+'。')
    return console.log('App 来源、签名和版本校验通过。'+dest)
  }
  if (previous && !previous.current) requireStopped(dest)
  if (!previous?.current) {
    try {
      for (const tool of ['swiftc','clang']) run('xcrun',['--find',tool])
      run('xcrun',['--sdk','macosx','--show-sdk-path'])
    } catch { throw Error('请先安装 Xcode 或 Command Line Tools，并确认可使用 Swift 编译器和 macOS SDK。') }
  }
  const status=only?null:dashboard(['--check'])
  if (mode==='--check') return console.log('App 预检通过。'+(previous?.current?'已是当前版本。':'将构建到 '+dest))
  const verified=status?.ready && dashboard(['--doctor'])
  if (previous?.current && (only || status.ready)) {
    verified?.notifyUpdate?.()
    return console.log('已是当前版本。'+dest)
  }
  fs.mkdirSync(parent,{recursive:true})
  const stage=path.join(parent,'.mindflow-install.lock')
  try { fs.mkdirSync(stage,{mode:0o700}) } catch (error) {
    if (error.code==='EEXIST') throw Error('正在安装或上次安装未完成，请核对 '+stage+'，未移除原文件。')
    throw error
  }
  let keep=false
  try {
    // An approval pause must not throw away a completed Swift build.
    if (!only && !status.ready) {
      dashboard([])
      dashboard(['--doctor'])
    }
    if (!previous?.current) publish(stage,compile(stage,build),dest,previous,build)
    verified?.notifyUpdate?.()
    console.log('MindFlow.app 已就绪。'+dest)
  } catch (error) {
    keep=error.keepStage
    throw error
  } finally {
    if (!keep) fs.rmSync(stage,{recursive:true,force:true})
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1])===self) {
  try {setupMacOS(process.argv.slice(2))} catch (error) {
    console.error(error.message)
    if (error.exitCode===3) console.error('批准后请在原目录继续运行 node scripts/setup-macos.mjs。')
    process.exitCode=error.exitCode || 1
  }
}
