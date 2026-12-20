import path from 'node:path'
import {checkSpawnParent,spawnInputs} from './direct-spawn.mjs'
import {sessionDir} from './hub-worker-routing.mjs'
import {requireManaged,requireCurrentPrompt} from './codex-native.mjs'
import {resolveSessionOwnerHost} from './handoff.mjs'
import {recordSender} from './parents.mjs'
import {mergedDestination} from './merge-page.mjs'
import {compactInputs,cleanNodeOutputs} from './context.mjs'
import {resolveNodeTeam,teamPromptPrefix,fallbackParent,bindLaunchedSession} from './team.mjs'
import {configureNewTask} from './subagent.mjs'
import {spawnSettings,runtimeOf} from './direct-worker.mjs'
import {taskScope} from './hub-access.mjs'

export async function spawnHubTask(input,{nativeOnly=false,workers,readState,saveState,collectLiveSessionMap,
  uid,shortTitle,pickAutoWorker,isWorkerOnline,broadcastChanged,runningNodeLocks,
  dispatchHosts,buildSnapshot,dispatchJobToWorker,questions}) {
  requireManaged(input)
  const prompt = String(input.prompt || '').trim()
  requireCurrentPrompt(prompt)
  if (!prompt) throw new Error('请填写子代理执行指令')
  const cleanDir = (d) => String(d || '').normalize('NFC').replace(/\/+$/, '')
  const reqDir = cleanDir(input.workDir || '')
  const parentSid = String(input.parentSessionId || '')
    .replace(/^orca_session_id:|^structured-agent-session-/, '')
    .trim()
  const liveMap = collectLiveSessionMap()
  const liveParent = parentSid ? liveMap.get(parentSid) : null
  const liveParentDir = liveParent
    ? cleanDir(sessionDir(liveParent))
    : ''
  const effectiveDir = reqDir || liveParentDir
  const explicitHost=input.host && !['auto','local'].includes(input.host) ? input.host : ''

  let targetPageId = ''
  let parentId = ''
  let childId = ''
  let resolved = null
  let chosenWorker = null
  let execDir = ''
  let inheritedInputs = []

  saveState((st) => {
    let page =
      (input.pageId && st.pages.find((p) => p.id === input.pageId)) ||
      (input.parentNodeId && st.pages.find(p=>p.nodes?.some(n=>n.id===input.parentNodeId))) ||
      (parentSid && st.pages.find((p) => p.nodes?.some((n) => n.orcaSessionId === parentSid))) ||
      (effectiveDir && mergedDestination(st,liveParent?._workerId || explicitHost || pickAutoWorker()?.id,effectiveDir)) ||
      (effectiveDir &&
        st.pages.find(
          (p) =>
            cleanDir(p.workDir) === effectiveDir &&
            (!liveParent?._workerId || !p.projectHost || p.projectHost === liveParent._workerId)
        )) ||
      (effectiveDir && st.pages.find((p) => cleanDir(p.workDir) === effectiveDir)) ||
      null

    if (!page && effectiveDir) {
      const hostForPage = explicitHost || liveParent?._workerId || pickAutoWorker()?.id || 'auto'
      const newPageId = uid('page')
      const projTitle = shortTitle(path.basename(effectiveDir) || '工作区')
      page = {
        id: newPageId,
        title: projTitle,
        workDir: effectiveDir,
        projectHost: hostForPage,
        selectedNodeId: '',
        nodes: []
      }
      st.pages.push(page)
    }
    page = page || st.pages.find((p) => p.id === st.activePageId) || st.pages[0]
    if (!page) throw new Error('未找到可用工作区页面')
    targetPageId = page.id

    let parentNode =
      (input.parentNodeId && page.nodes.find((n) => n.id === input.parentNodeId)) ||
      (parentSid && page.nodes.find((n) => n.orcaSessionId === parentSid)) ||
      null

    checkSpawnParent(input,page,parentNode,parentSid)
    requireManaged(parentNode)
    if (!parentNode && parentSid) {
      const pHost = liveParent?._workerId || page.projectHost || pickAutoWorker()?.id || 'auto'
      const pAgent = liveParent?.agent || 'antigravity'
      const pModel = liveParent?.model || ''
      parentNode = {
        id: uid('node'),
        parentId: null,
        workDir: effectiveDir || page.workDir || '',
        title: shortTitle(liveParent?.title || page.title || '主任务'),
        agent: pAgent,
        model: pModel,
        host: pHost,
        prompt: '',
        inputs: [],
        outputs: [],
        orcaSessionId: parentSid,runtime:runtimeOf({orcaSessionId:parentSid}),
        launchedAgent: pAgent,
        launchedModel: pModel,
        launchedHost: pHost,
        lastAssistantMessage: liveParent?.lastAssistantMessage || '',
        createdAt: Date.now()
      }
      page.nodes.push(parentNode)
    }

    if (parentNode?.kind==='resource' || (!parentNode && input.parentNodeId)) throw Error('未找到指定主控节点')
    if (!parentNode) parentNode = fallbackParent(page,liveMap,effectiveDir)

    const desiredHost =
      explicitHost ||
      (parentNode ? resolveSessionOwnerHost(parentNode, liveMap) : '') ||
      page.projectHost ||
      'auto'
    chosenWorker =
      desiredHost && desiredHost !== 'auto' && desiredHost !== 'local'
        ? workers.get(desiredHost)
        : pickAutoWorker()
    if (!chosenWorker || !isWorkerOnline(chosenWorker)) {
      const fallbackOnline = pickAutoWorker()
      if (!input.host && fallbackOnline && isWorkerOnline(fallbackOnline)) {
        chosenWorker = fallbackOnline
      } else {
        throw new Error(`目标算力设备「${desiredHost}」当前离线，无法派生子代理`)
      }
    }

    resolved=spawnSettings(input,parentNode,chosenWorker)
    execDir = effectiveDir || parentNode?.workDir || page.workDir || ''
    if (nativeOnly) {
      const source=liveParent?._workerId || parentNode?.workDirHost || parentNode?.launchedHost ||
        parentNode?.host || page.projectHost
      if (execDir && source && !['local','auto',chosenWorker.id].includes(source) &&
          (!reqDir || !chosenWorker.projects.some(p=>p.workDir===reqDir && chosenWorker.snapshotProjects.includes(p.id))))
        throw Error('跨机派生请指定目标设备已授权的项目目录')
    }

    inheritedInputs=spawnInputs({page,parent:parentNode,input,uid,live:liveMap,
      outputs:cleanNodeOutputs(parentNode?.outputs)})

    childId = typeof input.childNodeId==='string' && /^node_[a-z0-9_]{6,48}$/i.test(input.childNodeId) ? input.childNodeId : uid('node')
    if (page.nodes.some(n=>n.id===childId)) throw Error('子任务已存在')
    parentId = parentNode?.id || null
    const childTitle =
      String(input.title || '').trim().slice(0, 100) ||
      `执行 · ${(parentNode?.title || '子代理任务').slice(0, 36)}`

    const newNode = {
      id: childId,
      parentId,
      subagent: true,
      subagentFromSid: parentNode?.orcaSessionId || parentSid || '',
      workDir: execDir,
      workDirHost: chosenWorker.id,
      title: childTitle,runtime:resolved.runtime,
      agent: resolved.agent,
      model: resolved.model, effort:resolved.effort || '',
      host: chosenWorker.id,
      prompt,
      inputs: inheritedInputs,
      outputs: [],
      orcaSessionId: '',
      planStepState: 'sending',
      launchedAgent: resolved.agent,
      launchedModel: resolved.model,
      launchedHost: chosenWorker.id,
      lastAssistantMessage: '',
      createdAt: Date.now()
    }
    page.nodes.push(configureNewTask(newNode,input,chosenWorker.models,page))
    page.selectedNodeId = childId
    if (st.activePageId === page.id) st.selectedNodeId = childId
    return st
  })

  broadcastChanged()

  const childKey=targetPageId+'::'+childId
  runningNodeLocks.add(childKey)
  dispatchHosts.set(childKey,chosenWorker.id)
  try {
    const team = resolveNodeTeam(buildSnapshot(),{pageId:targetPageId,nodeId:childId})
    const childSnapshotNode = team.selfNode
    const execRes = await dispatchJobToWorker(chosenWorker.id, 'runNode', {
      [taskScope]:{pageId:targetPageId,nodeId:childId,expectedSessionId:''},
      workDir: execDir,
      pageTitle: team.page.title,subagentLaunch:true,
      node: {
        ...childSnapshotNode,
        teamRoster: teamPromptPrefix(team,true),
        inputs: chosenWorker.managedInputs ? inheritedInputs : compactInputs(inheritedInputs),
        prompt
      },
      modelChanged: false,
      forceNewLaunch: true
    })
    const newSid = execRes?.orcaSessionId || ''
    if (newSid) {
      questions.arm(newSid)
      chosenWorker.agents = Array.isArray(chosenWorker.agents) ? chosenWorker.agents : []
      if (!chosenWorker.agents.some((a) => a?.orcaSessionId === newSid)) {
        chosenWorker.agents.unshift({
          orcaSessionId: newSid,dispatchAt:Date.now(),
          agent: resolved.agent,
          model: resolved.model,
          title: childSnapshotNode?.title || '子代理任务',
          state: 'working',
          worktreeId: execDir ? `repo::${execDir}` : '',
          updatedAt: Date.now()
        })
      }
    }
    saveState((st) => {
      const p = st.pages.find((x) => x.id === targetPageId)
      const n = p?.nodes?.find((x) => x.id === childId)
      if (n) {
        bindLaunchedSession(st,p,n,newSid)
        if (team.parent) recordSender(n,{nodeId:team.parent.id,sessionId:team.parent.orcaSessionId || ''})
        n.launchedEffort = execRes?.launchedEffort ?? childSnapshotNode.effort ?? ''
        if (n.effort===childSnapshotNode.effort) n.effort=n.launchedEffort
        if (execRes?.execWorkDir) n.workDir = execRes.execWorkDir
        delete n.planStepState
      }
      return st
    })
    if (newSid) queueMicrotask(()=>void questions.observe(readState().pages,collectLiveSessionMap()))
    broadcastChanged()
    return {
      ok: true,
      pageId: targetPageId,
      parentNodeId: parentId,
      childNodeId: childId,
      orcaSessionId: newSid,runtime:resolved.runtime,
      agent: resolved.agent,
      model: resolved.model,
      modelLabel: resolved.shortLabel,
      host: chosenWorker.id,
      snapshot: buildSnapshot()
    }
  } catch (err) {
    saveState((st) => {
      const p = st.pages.find((x) => x.id === targetPageId)
      const n = p?.nodes?.find((x) => x.id === childId)
      if (n) {
        delete n.planStepState
        n.note ||= `派发失败：${String(err.message || err).slice(0, 120)}`
      }
      return st
    })
    broadcastChanged()
    throw err
  } finally {
    runningNodeLocks.delete(childKey)
    dispatchHosts.delete(childKey)
  }
}
