  const byId = id => document.getElementById(id);
  const stateLabels = {failed:'执行失败',working:'运行中', waiting:'等待中', blocked:'需处理', offline:'离线', idle:'待启动', done:'已就绪'};
  const findNodePlan = node => node.planId && ui.snap?.plans?.find(p=>p.id===node.planId);
  function planActivity(p) {
    const count=p.finished+'/'+p.count;
    const status=p.attention ? (p.failed?'需处理':'待确认')+' · '+count : '派活 '+count;
    return {running:status,sending:status,paused:'已暂停 · '+count,draft:'派活草稿 · '+p.count+'步',
      done:'已完成 · '+p.count+'步',cancelled:'已取消'}[p.state] || '派活';
  }
  function taskHost(node,page) {
    return findHostMeta(node.sessionHost || (node.host && node.host!=='auto' ? node.host : page?.projectHost));
  }

  const dismissedQuestions=new Set();
  try {
    for (const key of JSON.parse(localStorage.getItem('mf-dismissed-questions-v1') || '[]')) dismissedQuestions.add(key);
  } catch {}
  function needsAnswer(node,dismissed=dismissedQuestions) {
    return Boolean(!isLegacyCodex(node) && !['failed','interrupted','stopped','cancelled','offline'].includes(node.liveState) && node.hasPendingQuestion && !dismissed.has(node.pendingQuestionKey));
  }

  // A live session supersedes the step flag saved when its launch began.
  function executing(node,host,plan,includeBusy=true,includeWaiting=false) {
    if (node.kind==='resource' || isLegacyCodex(node)) return false;
    if (!includeWaiting && ['waiting','blocked'].includes(node.liveState)) return false;
    if (includeBusy && ui.busyNodes?.has(node.id)) return true;
    if (!node.orcaSessionId && plan) return ['running','sending'].includes(plan.state);
    if (host.online===false || node.liveState==='offline') return false;
    return ['working','waiting','blocked'].includes(node.liveState) ||
      (!node.orcaSessionId && !node.liveState && ['running','sending'].includes(node.planStepState));
  }

  function isLegacyCodex(node) {
    if (!node) return false;
    const retired=/^codex-(native|desktop)(?:::|$)/i;
    return retired.test(node.agent?.trim()) || retired.test(node.launchedAgent?.trim()) ||
      /^(?:orca_session_id:)?codex-native:/i.test(node.orcaSessionId?.trim());
  }

  // The transport still calls this field orcaSessionId. UUIDv8 identifiers
  // belong to MindFlow and must never be offered to Orca as conversation IDs.
  function isDirectTask(node) {
    return node?.runtime==='direct' || /^(?:orca_session_id:)?[\da-f]{8}-[\da-f]{4}-8[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(node?.orcaSessionId || '');
  }

  function directAgentName(agent) {
    return agent==='codex'?'Codex':'Antigravity';
  }

  function directAgentsOn(host) {
    return ['codex','antigravity'].filter(agent=>host?.directEngines?.[agent]===true);
  }

  function preferredDirectAgent(host,preferred) {
    const available=directAgentsOn(host).filter(a=>host.directStatus?.[a]!=='missing');
    const pick=list=>list.includes(preferred)?preferred:list[0];
    return pick(available.filter(a=>host.directStatus?.[a]==='ready')) ||
      pick(available.filter(a=>!['signed-out','error'].includes(host.directStatus?.[a]))) || pick(available);
  }

  function directSetupHint(host) {
    return (host?.directEngines?'未检测到直连引擎。':'设备未上报直连能力，请检查设备版本。')+
      '请在运行设备安装并登录 Codex 或 Antigravity CLI，然后刷新。';
  }

  // Keep the transcript bound to the source. Only a Hub projection authorizes
  // a first send to a different worker, never a host label or a local guess.
  function nativePending(node) {
    return ui.snap?.nativeOnly===true && node?.executionPending===true;
  }

  function historicalQueue(node) {
    return ui.snap?.nativeOnly===true && !isDirectTask(node) && !nativePending(node);
  }

  function historyReviewIssue(node) {
    if (node.messageQueue?.length) return '原队列仍有待发项，请逐条核对后撤回修改或移除。不会自动发送。';
    const revision=node.queueRevision ?? 0;
    if (!Number.isSafeInteger(revision) || revision<0 || revision>=Number.MAX_SAFE_INTEGER ||
        !node.orcaSessionId?.trim() || node.sessionBlocked!==true || node.queuePaused!==true || node.queueFailure || node.queueResumeKey ||
        node.executionAttempt || node.executionTarget || node.executionUnconfirmed || node.readOnly || node.planId ||
        node.parentPlanId || node.handoffFrom || isLegacyCodex(node) || node.kind==='resource')
      return '原会话或队列状态不支持解除历史暂停，请刷新核对。';
    if (node.hasPendingQuestion || node.pendingQuestion || node.pendingQuestionKey || node.pendingApproval || node.hasPendingApproval)
      return '原会话有待答或待审批事项，请先核对。';
    if (node.recovery && !(node.recovery.state==='failed' && node.recovery.reason==='receipt'))
      return '请先核对原会话的恢复状态。';
    if (node.sessionOccupied || node.hasPendingQueue || node.journal?.hasPendingQueue || node.busy || node.working ||
        node.running || node.dispatching || node.launching || node.dispatchAt || ui.busyNodes?.has(node.id) ||
        ['working','waiting','running','sending'].includes(node.liveState))
      return '原会话仍有活动或排队记录，请先核对。';
    return '';
  }

  function historyReviewHint(node) {
    return historyReviewIssue(node) || '当前没有待发项。核对只解除历史暂停，不会重发消息或授权执行。';
  }

  function nativeSwitchIssue(node) {
    if (node.executionUnconfirmed) return '接手结果未确认，请刷新核对，勿重复发送。';
    if (historicalQueue(node) && node.sessionBlocked) return '请先核对原会话的历史暂停，再选择执行设备。';
    if (historicalQueue(node) && node.messageQueue?.length) return historyReviewHint(node);
    if (node.readOnly || node.planId || node.parentPlanId || node.handoffFrom || node.recovery ||
        node.pendingApproval || node.hasPendingQuestion || node.pendingQuestion || node.sessionBlocked ||
        node.messageQueue?.length || node.queueFailure || node.queuePaused ||
        ['working','waiting','blocked','paused'].includes(node.liveState))
      return '请先核对任务状态、待答和队列，暂不能接手。';
    return '';
  }

  function nativeSelectionIssue(page,node) {
    if (!ui.snap?.nativeOnly) return '';
    if (changingHosts.has(node.id)) return '正在切换执行配置，草稿已保留';
    const key=selectionKey(page.id,node);
    if (!uncheckedSelections.has(key)) return '';
    const hold=uncheckedSelections.get(key);
    if (hold?.engine && (hold.sessionChanged || hold.sid!==node.orcaSessionId))
      return '会话已变化，发送已暂停，草稿已保留。请核对当前会话并重新选择模型。';
    if (hold?.engine) return '引擎和模型尚未核验，草稿已保留。请刷新或重新选择模型。';
    return hold ? '正在核验已保存的执行设备，草稿已保留。可重新选择设备核对。' :
      '执行设备切换未确认，请重新选择设备核对，草稿已保留';
  }

  function nativeDraftIssue(page,node,{text,browser,steer}) {
    const issue=nativeSelectionIssue(page,node);
    if (issue) return issue;
    if (nativePending(node) && (browser || steer || text.startsWith('/') || !text))
      return '接手首发请发送普通文本，草稿已保留';
    return '';
  }

  function directSessionIssue(node) {
    if (ui.snap.hubMode==='local' && [node.host,node.sessionHost,node.launchedHost].some(h=>h && !['auto','local'].includes(h)))
      return '请先核对当前轮次所属的执行设备';
    if (ui.hubDisconnected || ui.snap.remoteUnavailable || node.executionPending || node.executionUnconfirmed ||
        node.sessionBlocked || node.sessionOccupied || node.blocked || node.readOnly || node.recovery ||
        node.hasPendingQueue || node.journal?.hasPendingQueue || node.archived || node.hidden || node.private || node.repoHidden)
      return '请先核对当前会话和待发队列';
    return '';
  }

  // A Worker advertises a lease for one steerable turn. A running status or
  // a model name alone cannot authorize a new request on that turn.
  function directTurnIssue(node) {
    if (node.hasPendingQuestion || node.pendingQuestion || node.pendingQuestionKey || node.hasPendingApproval ||
        node.pendingApproval || node.liveState==='waiting') return '请先处理当前提问或审批';
    if (node.queuePaused || node.queueFailure || node.messageQueue?.some(q=>q.sendError ||
        q.expectedSessionId && q.expectedSessionId!==node.orcaSessionId)) return '请先核对暂停或异常待发项';
    if (node.planId || node.parentPlanId || node.handoffFrom || node.executionTarget || node.executionAttempt ||
        node.launchedAgent && node.launchedAgent!==node.agent || ui.stoppingNodes?.has(node.id))
      return '请先核对当前会话和待发队列';
    if (!node.orcaSessionId || node.liveState!=='working' ||
        !['codex','antigravity'].includes(node.agent) || typeof node.steerTurnId!=='string' ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(node.steerTurnId))
      return node.agent==='codex'?'当前 Codex 轮次未确认，请刷新后再试':'当前 Antigravity 轮次未确认支持插队，请使用待发队列';
    return '';
  }

  function composerSteerIssue(node,text,attachments,browser) {
    if (node.agent==='codex' && text==='/goal pause') return '';
    return directSessionIssue(node) || directTurnIssue(node) || (attachments.length || browser || !text.trim() ||
        text.includes('\0') || /^\s*(?:\/|【后台浏览器)/.test(text)
      ? '当前输入栏仅支持普通文本插队，请使用待发队列' : '');
  }

  // Keep the previous SID for a new thread, including an explicit retry.
  function sendBinding(node,relay) {
    const takeover=nativePending(node);
    const switching=Boolean(relay || takeover);
    return {
      launching:!node.orcaSessionId || switching,
      ...(takeover && {executionWorkerId:node.executionWorkerId,executionAgent:node.executionAgent,
        executionModel:node.executionModel,executionEffort:node.executionEffort}),
      previousSid:switching?node.orcaSessionId:'',
      originSid:switching?'':node.orcaSessionId
    };
  }

  function verifyTakeover(node,entry) {
    if (!nativePending(node) || node.orcaSessionId!==entry.previousSid ||
        node.executionWorkerId!==entry.executionWorkerId || node.executionAgent!==entry.executionAgent ||
        node.executionModel!==entry.executionModel || node.executionEffort!==entry.executionEffort || nativeSwitchIssue(node))
      throw Error('接手设备或会话已变化，请核对后再发送');
  }

  function directIssue(node,host) {
    if (historicalQueue(node)) {
      if (node.sessionBlocked) return historyReviewIssue(node) || '请先核对原会话记录。继续执行仍需选择有项目授权的设备。';
      if (node.messageQueue?.length) return historyReviewHint(node);
      if (node.queuePaused || node.queueFailure) return '原队列已暂停，当前没有待发项。请刷新核对任务状态。';
    }
    if (nativePending(node)) {
      if (!node.orcaSessionId || !node.executionWorkerId || node.executionWorkerId!==host?.id)
        return '接手设备未确认，请刷新核对。';
      if (node.executionAgent && (!['codex','antigravity'].includes(node.executionAgent) ||
          !node.executionModel || typeof node.executionEffort!=='string')) return '接手模型未确认，请刷新核对。';
      return nativeSwitchIssue(node) || (!host.online?'接手设备离线，请检查连接或重新选择。':'') ||
        (node.executionAgent ? directIssue({runtime:'direct',...composerEngine(node)},host) : '');
    }
    if (ui.snap?.nativeOnly && !isDirectTask(node)) return '原会话已保留，请先选择有项目授权的执行设备。';
    if (!isDirectTask(node)) {
      if (host?.orcaAvailable===false) return node.orcaSessionId?'此设备的 Orca 不可用，原会话已保留。':'此设备的 Orca 不可用，请选择直连引擎。';
      if (!node.orcaSessionId && host?.directEngines && !ui.snap.catalog.models?.length)
        return '暂无 Orca 模型，点击下方模型选择直连引擎。';
      return '';
    }
    if (!host?.online) return '设备离线，连接后可继续。';
    if (!host.directEngines) return '此设备未提供直连能力信息，请检查设备版本。';
    const status=host.directStatus?.[node.agent];
    if (host.directEngines[node.agent]!==true || status==='missing') return '未检测到 '+directAgentName(node.agent)+' CLI，请在运行设备安装后刷新。';
    if (status==='signed-out') return '未登录。'+directLoginHint(host,node.agent);
    // Legacy workers cannot advertise a catalog. Keep existing sessions usable without changing their binding.
    if (node.orcaSessionId && !host.directModels && !host.directStatus) return '';
    return directMismatch(host,node.agent,node.model,node.effort);
  }

  // Recognize both the Dashboard's normalized reasons and older raw Codex errors.
  function deliveryIssue(reason) {
    if (!reason) return '';
    if (/conversationOpenElsewhere|active[ _-]?writer|another (?:codex )?window.{0,55}conversation open|conversation (?:is )?(?:already )?open (?:elsewhere|in another)|会话被其他窗口|会话(?:已)?被占用|会话被.{1,16}占用/i.test(reason)) return '会话被占用';
    if (/Orca\s*已排队|回执显示答复已排队/.test(reason)) return 'Orca 已排队';
    if (/Orca 已退回/.test(reason)) return 'Orca 已退回';
    if (!/消息未发送/.test(reason) && /等待\s*Hub\s*回执超时|Hub\s*回执异常|已领取任务，结果尚未确认/i.test(reason)) return '送达未确认';
    if (/投递结果未知|结果未确认|未确认本轮插队|插队回执异常|结果不确定|尚未确认送达|operation_unknown|ownership_unknown/.test(reason)) return '送达未确认';
    return '';
  }

  function queueErrorLabel(reason) {
    return deliveryIssue(reason) || /未确认|待核对|请核对原会话|是否送达|结果不确定/.test(reason) ? '待核对' : '发送失败';
  }

  function sessionPauseLabel(node) {
    if (historicalQueue(node) && (node.sessionBlockCause==='queued' ||
        deliveryIssue(node.sessionBlockReason || node.lastError)==='Orca 已排队')) return '原会话曾排队，送达未确认';
    return deliveryIssue(node.sessionBlockReason || node.lastError) || '送达未确认';
  }

  function sessionPauseHint(issue,runtime='Orca') {
    const hint=issue==='会话被占用'?'先关闭另一窗口、终端或聊天中的对应会话。'
      :issue==='Orca 已排队'?'尚未确认送达，请勿重复发送。'
      :issue==='Orca 已退回'?'这条消息未送达。':'';
    return hint+'核对 '+runtime+' 历史和待发项，避免重复发送。';
  }

  function sessionRelay(node) {
    if (ui.snap?.nativeOnly) return '';
    if (!node.orcaSessionId || isLegacyCodex(node) || isDirectTask(node)) return '';
    const owner=node.sessionHost || node.launchedHost;
    const target=relayTargetHost(node);
    if (owner && owner!==target && (owner.startsWith('env:') || target?.startsWith('env:') ||
        !['local','auto'].includes(owner))) return 'device';
    const changed=(node.launchedAgent && node.launchedAgent!==node.agent) ||
      (node.launchedModel && node.model && node.launchedModel!==node.model) || effortRelay(node);
    return changed ? 'conversation' : '';
  }

  // Hub aliases resolve to the owning worker. A local Orca env: is a distinct device.
  async function reviewBlockedQueue(page,node,history) {
    const revision=node.queueRevision ?? 0, reason=node.sessionBlockReason;
    const expectedSessionId=node.orcaSessionId;
    if (!expectedSessionId) return showToast('请先刷新并核对会话绑定');
    const at=node.sessionBlockedAt;
    const time=Number.isFinite(at) && at>0 ? '暂停时间 '+new Date(at).toLocaleString()+'。' : '';
    const detail=history ? time+sessionPauseLabel(node)+'。请核对原会话记录，避免重复发送。'+historyReviewHint(node) :
      time+sessionPauseHint(sessionPauseLabel(node),chatRuntime(node))+' 恢复不会自动重发。'+
      (node.messageQueue?.length?'原有待发项请逐条核对，已收到或已在排队的请移除，确认未收到再手动插队。':
        '当前没有待发项。请逐条核对原会话，确认未收到后再恢复草稿、手动发送。');
    if (!await askAction(history?'已核对原会话记录？':'已核对会话和待发项？',detail,history?'已核对，解除历史暂停':'已核对，恢复派发')) return;
    const current=activePage(), live=current?.nodes.find(n=>n.id===node.id);
    if (current?.id!==page.id || ui.inspectorNodeId!==node.id || !live?.sessionBlocked ||
        (live.recovery && recoveryNotice(live)?.checking) || live.orcaSessionId!==expectedSessionId || live.sessionBlockedAt!==at || live.sessionBlockReason!==reason ||
        historicalQueue(live)!==history || (live.queueRevision ?? 0)!==revision || (history && historyReviewIssue(live)))
      return showToast('会话或待发项已变化，请重新核对');
    return writeQueue(current,live,{op:'resume',expectedSessionId,reviewed:true,...(history && {expectedQueueRevision:revision})});
  }

  function relayTargetHost(node) {
    if (nativePending(node)) return node.executionWorkerId;
    const owner=node.sessionHost || node.launchedHost;
    if (node.orcaSessionId && owner && !owner.startsWith('env:') && !['auto','local'].includes(owner) &&
        (!node.host || ['local','auto'].includes(node.host))) return owner;
    return node.host;
  }

  function hasPausedBacklog(node) {
    return Boolean(node.queuePaused && node.messageQueue?.length);
  }

  // A live turn is issued by the Hub, never inferred from progress rows.
  // Even an idle send carries a revision so it cannot turn into a busy steer.
  function directQueueOwner(node) {
    return isDirectTask(node) && (node.orcaSessionId || node.liveState==='working');
  }

  function directQueueAction(node,item,ledger) {
    const sid=node.orcaSessionId, owner=node.sessionHost || node.launchedHost || node.host;
    const revision=ledger.revision, turn=node.steerTurnId;
    const busy=node.liveState==='working';
    const hub=ui.snap.hubMode!=='local';
    const worker=!hub && (!owner || owner==='auto') ? 'local' : owner;
    const hold=(issue,state)=>({issue,state});
    if (ledger.writes.length || ledger.enqueuing.size) return hold('正在保存待发队列');
    const issue=directSessionIssue(node);
    if (issue) return hold(issue);
    if (item.sendError) return hold('请先核对原会话，确认未收到再撤回修改');
    if (node.hasPendingQuestion || node.pendingQuestion || node.pendingQuestionKey || node.hasPendingApproval ||
        node.pendingApproval || node.liveState==='waiting')
      return hold('请先处理当前提问或审批',node.hasPendingQuestion || node.pendingQuestion ? '待发 · 等你答复后继续' : '等待确认');
    if (!sid || ledger.session?.sid!==sid || !Number.isSafeInteger(revision) || revision<0 ||
        (busy || hub || item.expectedSessionId!==undefined) && item.expectedSessionId!==sid ||
        item.expectedHost!==undefined && item.expectedHost!==worker)
      return hold('待发项所属会话或设备未确认，请撤回核对');
    const input={expectedSessionId:sid,expectedQueueRevision:revision};
    if (!busy) {
      if (node.liveState==='interrupted' && (node.queueFailure || node.running || node.working || node.busy ||
          node.dispatching || node.launching || node.active || node.hasPendingDispatch || ui.busyNodes?.has(node.id) ||
          ui.stoppingNodes?.has(node.id) || item.expectedSessionId!==sid || node.messageQueue.some(q=>q.sendError || q.deliveryState)))
        return hold('请刷新核对停止状态和待发项');
      if (turn || !['idle','done','failed','interrupted'].includes(node.liveState)) return hold('请刷新核对当前轮次');
      return {input,worker,label:'立即发送'};
    }
    const problem=directTurnIssue(node);
    if (problem) return hold(problem,node.agent==='antigravity'?'本轮不可插队':'轮次待核对');
    // Only the saved queue item owns the payload. Never re-upload the draft cache.
    const cached=localQueuedAttachments.get(item.id);
    const images=item.imageMeta?.length || 0, files=item.fileMeta?.length || 0;
    if (node.agent==='antigravity' && (files || images && node.steerImages!==true))
      return hold(files?'Antigravity 不支持文件插队，整条消息将保留待发':'当前 Antigravity 轮次未确认支持图片插队，整条消息将保留待发','附件等待派发');
    if ((images || files) && hub && node.steerAttachments!==true)
      return hold('执行设备未声明支持附件插队，已保留正常待发。请更新目标设备的 Worker','附件仅排队');
    if ((images || files) && (!worker || item.expectedHost!==worker))
      return hold('待发附件所属设备未确认，请刷新核对','附件待核对');
    if (item.images?.length || item.files?.length || cached &&
        ((cached.images?.length || 0)!==images || (cached.files?.length || 0)!==files))
      return hold('附件与待发记录不一致，请刷新核对','附件待核对');
    if (cached && [...(cached.images || []),...(cached.files || [])].some(a=>
        a.localPath!==undefined || a.path!==undefined || a.filePath!==undefined || a.host!==undefined))
      return hold('路径引用不能插队，请保留待发或撤回后上传附件','路径不可插队');
    if (typeof item.text!=='string' || (!item.text.trim() && !images && !files) ||
        item.text.includes('\0') || /^\s*(?:\/|【后台浏览器)/.test(item.text) || item.dispatchedBy || item.workflow ||
        item.questionRelay || item.subagentLaunch || item.targetWorkDir || item.answerQuestion || item.questionId!=null ||
        item.role && item.role!=='user' || item.kind && item.kind!=='message')
      return hold('当前轮仅支持普通待发消息插队');
    return {input:{...input,expectedTurnId:turn},worker,label:'插队到当前轮'};
  }

  function stoppedResumeAction(page,node,ledger) {
    const head=node.messageQueue?.[0];
    if (!node.queuePaused || !head || ledger.revision!==node.queueRevision)
      return {issue:'待发队列已变化，请刷新'};
    if (ui.hasUnconfirmedSend?.(page,node) || ledger.unconfirmed?.size ||
        node.messageQueue.some(q=>q.sendError || q.deliveryState)) return {issue:'请先核对异常待发项和原会话'};
    if (node.stopTurnId || node.executionAttempt || node.planId || node.handoffFrom)
      return {issue:'请先核对任务和停止状态'};
    return directQueueAction(node,head,ledger);
  }

  function stoppedResumeBar(page,node,ledger,reviewing) {
    const {issue}=stoppedResumeAction(page,node,ledger);
    const status=reviewing?'正在恢复派发':issue?'待发队列已暂停':node.messageQueue.length+' 条消息等待发送';
    const hint=reviewing?'正在核对队列状态':issue || '继续后按队列顺序发送';
    return `<div class="queue-resume"><div role="status"><strong>${status}</strong><span id="queue-resume-hint">${esc(hint)}</span></div>
      <button type="button" data-action="resume-message-queue" data-stopped-resume aria-describedby="queue-resume-hint"
        ${issue || reviewing?'disabled':''}>${reviewing?'恢复中…':'继续发送'}</button></div>`;
  }

  function resumePausedQueue(page,node) {
    if (node.queueFailure && node.liveState!=='interrupted' && directQueueOwner(node)) {
      const ledger=reconcileNodeQueue(page.id,node);
      if (ledger.writes.length || !node.queuePaused || !node.queueFailure || ledger.revision!==node.queueRevision)
        return showToast('队列已变化，请刷新核对');
      return writeQueue(page,node,{op:'resume',expectedSessionId:node.orcaSessionId,expectedQueueRevision:node.queueRevision});
    }
    if (node.liveState!=='interrupted' || !directQueueOwner(node)) return writeQueue(page,node,{op:'resume'});
    const action=stoppedResumeAction(page,node,reconcileNodeQueue(page.id,node));
    if (action.issue) return showToast(action.issue);
    return writeQueue(page,node,{op:'resume',...action.input});
  }

  function confirmQueueReview(node,withdraw) {
    const action=withdraw?'撤回修改':'插队发送';
    const detail='请先核对 '+chatRuntime(node)+' 历史。已收到请移除待发项，确认未收到再'+action+'。';
    return askAction('确认这条消息尚未送达？',detail+(withdraw?'不会自动重发。':''),'确认未收到，'+action);
  }

  function verifyQueueNow(snapshot,input) {
    const result=snapshot?.pages?.find(p=>p.id===input.pageId)?.nodes.find(n=>n.id===input.nodeId);
    if (result?.orcaSessionId!==input.expectedSessionId || !Number.isSafeInteger(result.queueRevision) ||
        result.queueRevision<=input.expectedQueueRevision || !Array.isArray(result.messageQueue) || result.messageQueue.some(q=>q.id===input.itemId))
      throw Error('插队回执异常，请核对原会话和队列');
  }

  function checkedQueueAction(tray,button,page,node,id,ledger) {
    const item=node.messageQueue.find(q=>q.id===id);
    const shown=tray.queueActions?.get(id);
    if (!shown && !directQueueOwner(node)) return {};
    const now=item && directQueueOwner(node) && directQueueAction(node,item,ledger);
    if (!tray.contains(button) || !now?.input || JSON.stringify(now)!==JSON.stringify(shown) ||
        activePage()?.id!==page.id || ui.inspectorNodeId!==node.id) {
      showToast(now?.issue || '会话、轮次或待发队列已变化，请重新核对');
      return null;
    }
    return now.input;
  }

  function queueNextMessage(node,relay) {
    if (ui.snap?.nativeOnly && (nativePending(node) || !isDirectTask(node))) return false;
    if (isLegacyCodex(node)) return false;
    if (hasPausedBacklog(node)) return true;
    if (!node.orcaSessionId || relay==='device') return false;
    return ['working','waiting','blocked'].includes(node.liveState) || ui.busyNodes.has(node.id) ||
      (relay==='conversation' && Boolean(node.messageQueue?.length || node.hasPendingQuestion));
  }

  function conversationRelayNote(node) {
    const when=node.messageQueue?.length ? '下一条待发消息' :
      queueNextMessage(node,'conversation') ? '本轮结束后，下次发送' : '下次发送';
    return when+'将用新配置接续前文，长对话会截取。';
  }

  function selfNodeRunning(node,host=taskHost(node),plan=findNodePlan(node),includeBusy=true,dismissed=dismissedQuestions) {
    return node.kind!=='resource' && (needsAnswer(node,dismissed) || executing(node,host,plan,includeBusy,true));
  }

  // Only the primary parent owns layout. All upstreams share the same task.
  function taskParentIds(node) {
    const extra=Array.isArray(node.extraParentIds)?node.extraParentIds:[];
    return [...new Set([node.parentId,...extra].filter(id=>id && id!==node.id))];
  }

  function taskChildren(nodes) {
    const children=new Map();
    for (const child of nodes) {
      if (child.kind==='resource') continue;
      for (const id of taskParentIds(child)) {
        if (!children.has(id)) children.set(id,[]);
        children.get(id).push(child);
      }
    }
    return children;
  }

  function runningDescendants(page,node,children) {
    children ||= taskChildren(page?.nodes || []);
    const visited=new Set([node.id]), running=[], stack=[node.id];
    while (stack.length) {
      for (const child of children.get(stack.pop()) || []) {
        if (visited.has(child.id)) continue;
        visited.add(child.id);
        if (selfNodeRunning(child,taskHost(child,page))) running.push(child);
        stack.push(child.id);
      }
    }
    return running;
  }

  // Only show known categories upstream. Error payloads can include prompts,
  // file paths and credentials, even when they fit in a single short line.
  const downstreamPauseCauses=new Map([
    ['journal_pending','交接待确认'],['journal_unavailable','回执库不可用'],
    ['receipt_missing','缺少回执'],['cli_unknown','CLI响应未确认'],
    ['history_unconfirmed','会话记录未确认']
  ]);

  function downstreamFailure(reason,code) {
    const issue=deliveryIssue(reason);
    if (issue) return issue;
    if (/user location is not supported for (?:the )?api use/i.test(reason)) return '当前地区不支持此 API';
    if (/codex couldn['’]t finish this response/i.test(reason)) return 'Codex 未能完成回复';
    if (code==='DIRECT_LOGIN_REQUIRED' || /未登录|登录(?:已)?(?:失效|过期)|需要身份验证|请重新登录|not logged in|authentication required|session expired/i.test(reason)) return '需要登录';
    if (/网络重试失败|网络.{0,16}重试(?:后仍失败|次数已耗尽)|network retries exhausted/i.test(reason)) return '网络重试失败';
    if (/network (?:issue|request failed)|network\s*error|fetch failed|failed to fetch|\b(?:ECONNRESET|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|ENOTFOUND|EAI_AGAIN)\b|网络连接异常/i.test(reason)) return '网络连接异常';
    if (/额度不足|配额已用尽|insufficient_quota/i.test(reason)) return '额度不足';
    if (/rate.limit|请求过于频繁/i.test(reason)) return '请求限流';
    if (/超时|timed? ?out/i.test(reason)) return '请求超时';
    if (/命令退出码|exit code/i.test(reason)) return '命令执行失败';
    if (/消息未发送/.test(reason)) return '消息未发送';
    return '';
  }

  // Only the scheduler can establish that reconciliation is in progress.
  // A missing marker falls through to the live failure, queue or session hold.
  function recoveryNotice(node) {
    if (!node?.recovery || ['interrupted','cancelled','stopped'].includes(node.liveState) ||
        ui.stoppingNodes?.has(node.id) || findNodePlan(node)?.state==='cancelled') return null;
    const {state,reason}=node.recovery;
    if (!['checking','failed'].includes(state)) return null;
    // A terminal receipt can carry a failed reconciliation marker as well.
    if (reason==='receipt' && node.sessionBlocked && (['occupied','returned'].includes(node.sessionBlockCause) ||
        (state==='failed' && historicalQueue(node)))) return null;
    const checking=state==='checking';
    let label,action;
    if (reason==='auth') {
      label=checking?'登录异常':'登录失效';
      action='在运行设备重新登录后刷新';
    } else if (reason==='network') {
      label=checking?'网络异常':'网络重试失败';
      action='检查网络和当前任务记录';
    } else if (reason==='receipt') {
      label='回执未确认';
      action='核对原会话，勿重复发送';
    } else return null;
    const kind=node.liveState==='failed' || (!checking && reason!=='receipt')?'failed':'blocked';
    const status=checking?'自动核对中':node.liveState==='failed'?'执行失败':reason==='receipt'?'待核对':'需处理';
    return {kind,checking,reason:label+' · '+status,action:checking?'请稍候，勿重复发送':action};
  }

  // Display only. Never derive a title from private prompt or error text.
  function displayTaskTitle(node) {
    const title=String(node.title || '').trim();
    const generic=text=>!text || /^(?:未命名(?:任务|会话|对话)?|新(?:建)?(?:子?任务|会话|对话)|子代理任务|new (?:chat|conversation|task)|untitled|继续|好的|ok|[.。…!?！？\s-]+|[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})$/i.test(text);
    if (node.manualTitle && title) return title;
    if (!generic(title) && !(node.subagent && /^执行\s*·/.test(title) && node.duty)) return title;
    const duty=String(node.duty || '').trim();
    if (duty && !generic(duty)) return duty;
    const session=node.orcaSessionId && ui.snap?.orcaSessions?.find(s=>s.orcaSessionId===node.orcaSessionId &&
      s.host===(node.sessionHost || node.host));
    if (session && !generic(session.title)) return session.title;
    const label=node.parentId?'子任务':'任务';
    const id=String(node.id || '').slice(-6);
    return id ? label+' · '+id : label;
  }

  // Only one identifiable, terminal failure may be filed away. Holds, unknown
  // delivery, questions, active plans and shared ownership always take priority.
  function failureRecord(page,node) {
    if (!page?.id || !node.id || !node.parentId || !node.orcaSessionId ||
        node.liveState!=='failed' || node.hasPendingQuestion || node.pendingQuestionKey ||
        node.sessionBlocked || node.sessionOccupied || node.queuePaused || node.queueFailure ||
        node.hasPendingQueue || node.messageQueue?.length || node.extraParentIds?.length ||
        node.recovery?.state==='checking' || node.recovery?.reason==='receipt' ||
        ui.busyNodes?.has(node.id) || ui.hasUnconfirmedSend?.(page,node) ||
        deliveryIssue(node.lastError) || /未确认|未知|不明|待核对|不确定|uncertain|unknown delivery/i.test(node.lastError)) return;
    for (const id of [node.planId,node.parentPlanId]) {
      if (id && !['done','cancelled'].includes(ui.snap?.plans?.find(p=>p.id===id)?.state)) return;
    }
    const parent=page.nodes.find(n=>n.id===node.parentId);
    if (!parent || parent===node) return;
    // A dispatch identifies the sender, not the turn of a long-lived controller.
    // Keep an unassigned terminal result visible without claiming it was resolved.
    const source=node.dispatchedBy;
    if (source) {
      if (source.nodeId!==parent.id || !source.sessionId || source.turnId || node.recovery ||
          page.nodes.some(n=>n!==parent && n.orcaSessionId===source.sessionId)) return;
      if (source.sessionId===parent.orcaSessionId) return {label:'失败记录'};
    }
    if (!node.failureKey) return;
    const owner=JSON.stringify([page.id,parent.id,node.id,node.sessionHost || node.host,node.orcaSessionId]);
    const saved=typeof loadNotifStore==='function' && loadNotifStore().childFailures?.[owner];
    const same=saved?.key===node.failureKey;
    const origin=source?.sessionId || node.subagentFromSid;
    const reported=origin && ui.snap?.orcaSessions?.find(s=>s.orcaSessionId===node.orcaSessionId &&
      s.host===(node.sessionHost || node.host))?.parentSessionId;
    const replaced=origin && (!reported || reported===origin) && parent.orcaSessionId && parent.orcaSessionId!==origin && !node.manualParent &&
      !page.nodes.some(other=>other.orcaSessionId===origin);
    const historical=same ? saved.history : !saved && Boolean(replaced);
    return {owner,key:node.failureKey,historical,parent,saved,label:historical?'历史失败':''};
  }

  function downstreamBlockerInfo(page,node,history) {
    if (node.kind==='resource' || isLegacyCodex(node)) return null;
    const recovery=recoveryNotice(node);
    const record=failureRecord(page,node);
    if (record?.label && !history) return null;
    const filing=record ? {failureKey:record.key,failureOwner:record.owner,historical:record.historical,recordLabel:record.label} : {};
    if (recovery) return {...recovery,...filing};
    const blocked=reason=>({kind:'blocked',reason});
    if (node.sessionBlocked) {
      const cause=downstreamPauseCauses.get(node.sessionBlockCause) ||
        downstreamFailure(node.sessionBlockReason || node.lastError) || sessionPauseLabel(node);
      return blocked(historicalQueue(node) ? sessionPauseLabel(node)+' · 历史暂停' : cause+' · 已暂停派发');
    }
    if (ui.hasUnconfirmedSend?.(page,node)) return blocked('送达未确认 · 待核对');
    const queue=node.messageQueue;
    if (queue?.length) {
      const error=queue.find(q=>q?.sendError)?.sendError;
      if (error) return blocked((downstreamFailure(error) || queueErrorLabel(error))+' · 队列待处理');
      if (node.liveState==='offline' || taskHost(node,page).online===false) {
        return blocked('设备离线 · '+queue.length+' 条待发');
      }
    }
    if (node.liveState==='failed' && !ui.busyNodes?.has(node.id)) {
      const why=downstreamFailure(node.lastError,node.lastErrorCode);
      return {kind:'failed',...filing,reason:['执行失败',why,queue?.length && node.queuePaused && '队列已暂停'].filter(Boolean).join(' · ')};
    }
    if (queue?.length && node.queuePaused) return blocked(node.queueFailure?'之前的执行失败 · 队列已暂停':'队列已暂停');
    const plan=findNodePlan(node);
    if (plan && !['done','cancelled'].includes(plan.state)) {
      if (plan.failed || plan.state==='failed') return {kind:'failed',reason:'派活失败'};
      if (plan.state==='paused') return blocked('派活已暂停');
    }
    if (needsAnswer(node)) return blocked('待确认 · 打开答复');
    if (node.liveState==='blocked') return blocked('会话受阻 · 需处理');
    return null;
  }

  // BFS across multi-parent edges so deep blockers are discovered once at shortest depth.
  function downstreamBlockers(page,node,children,history) {
    if (!page || !node || node.kind==='resource' || isLegacyCodex(node)) return [];
    children ||= taskChildren(page.nodes || []);
    const visited=new Set([node.id]), seenSessions=new Set(), blockers=[];
    const queue=[{id:node.id,depth:0,via:''}];
    for (let i=0;i<queue.length;i++) {
      const {id,depth,via}=queue[i];
      for (const child of children.get(id) || []) {
        if (visited.has(child.id)) continue;
        visited.add(child.id);
        const nextDepth=depth+1;
        const info=downstreamBlockerInfo(page,child,history);
        if (info) {
          const host=taskHost(child,page).id;
          const sessionKey=child.orcaSessionId ? JSON.stringify([host,child.orcaSessionId,info.reason,info.failureKey,info.recordLabel]) : '';
          if (!sessionKey || !seenSessions.has(sessionKey)) {
            if (sessionKey) seenSessions.add(sessionKey);
            const list=info.recordLabel ? history : blockers;
            list.push({node:child,depth:nextDepth,via,...info});
          }
        }
        queue.push({id:child.id,depth:nextDepth,via:displayTaskTitle(child)});
      }
    }
    return blockers;
  }

  function activity(node,page=activePage()) {
    const host=taskHost(node,page), plan=findNodePlan(node);
    const status=cardStatus(node,host,plan,page);
    if (isLegacyCodex(node) || status.state==='waiting-children' || status.state==='pending-question') return status.label;
    if (plan) return planActivity(plan);
    if (node.liveState==='offline' && host.online!==false && node.sessionHost && node.sessionHost!==node.host) return '可接力';
    return status.label;
  }

  function cardStatus(node,host,plan,page=activePage(),children,counts) {
    if (isLegacyCodex(node)) return {state:'idle',label:'只读历史',dot:'idle'};
    const recovery=node.recovery && recoveryNotice(node);
    if (recovery) return {state:recovery.kind,label:recovery.reason,dot:recovery.kind};
    if (node.sessionBlocked) return {state:'blocked',label:sessionPauseLabel(node),dot:'blocked'};
    if (ui.hasUnconfirmedSend?.(page,node)) return {state:'blocked',label:'送达未确认',dot:'blocked'};
    if (['interrupted','stopped','cancelled'].includes(node.liveState))
      return {state:'interrupted',label:node.liveState==='cancelled'?'已取消':'已中断',dot:'idle'};
    if (node.liveState==='failed' && !ui.busyNodes?.has(node.id)) return {state:'failed',label:stateLabels.failed,dot:'failed'};
    if (needsAnswer(node)) return {state:'pending-question',label:'待确认',dot:'blocked'};
    const sending = ui.busyNodes?.has(node.id) || (!node.orcaSessionId && (node.planStepState==='sending' || plan?.state==='sending'));
    const working = selfNodeRunning(node,host,plan);
    const done = node.orcaSessionId || node.planStepState==='done' || plan?.state==='done';
    const offline = node.liveState==='offline' || host.online===false;
    const waiting = !working && !offline && (counts?.get(node.id) ?? runningDescendants(page,node,children).length);
    const state = working ? (node.liveState==='waiting'?'waiting':'working') : offline ? 'offline' : waiting ? 'waiting-children' : done ? 'done' : 'idle';
    // Direct sessions report turn completion, not goal fulfillment.
    let label = state==='done' ? (isDirectTask(node) && !plan?'本轮结束':'已完成') : stateLabels[state];
    if (waiting) label='等待子任务'+(waiting>1?' · '+waiting:'');
    else if (state!=='offline' && (node.liveState==='blocked' || plan?.attention)) label='需处理';
    else if (working && sending) label='派发中';
    else if (plan && state==='idle') label=planActivity(plan);
    if (node.messageQueue?.length && state==='done') {
      const paused=node.queuePaused || node.messageQueue[0].sendError;
      return {state:paused?'blocked':'idle',label:(paused?'待处理':'待发')+' · '+node.messageQueue.length,dot:paused?'blocked':'idle'};
    }
    if (node.messageQueue?.length) label+=' · 队列'+node.messageQueue.length;
    return {state,label,dot:waiting?'working':state};
  }

  function locateTask(id, edit = false) {
    const card = byId('wf-node-' + id);
    if (!card) return;
    void openNodeChat(id);
    const stage = byId('map-area').getBoundingClientRect();
    const box = card.getBoundingClientRect();
    ui.panX += stage.left + (stage.width - box.width) / 2 - box.left;
    ui.panY += stage.top + Math.max(75, (stage.height - box.height) / 2) - box.top;
    applyViewportTransform();
    if (edit) editTask(id);
  }

  function browseInputs(nodeId) {
    const page = activePage();
    const target = page.nodes.find(n => n.id === nodeId);
    if (!target) return;
    const shelf = ui.snap.shelf || [];
    openModal(`<div class="picker-head"><strong>添加到「${esc(target.title)}」</strong><button class="mini-tool" data-action="close-modal" aria-label="关闭">${ICONS.close}</button></div>
      <div class="source-actions"><button class="icon-pill-btn" data-action="open-feishu-root">飞书知识库</button><button class="icon-pill-btn" data-action="add-link">＋ 飞书链接</button></div>
      <small>全局规则由执行机器的 MCP 提供。这里选择的资料只挂载到当前任务。</small>
      <input class="finder" data-autofocus id="source-query" placeholder="搜索上下文或工作区" aria-label="搜索上下文">
      <div class="results"></div>`);
    const input = byId('source-query');
    const results = byId('modal-panel').querySelector('.results');
    function draw() {
      results.replaceChildren();
      for (const item of shelf) {
        if (![item.title,item.scope].join(' ').toLowerCase().includes(input.value.trim().toLowerCase())) continue;
        const row = document.createElement('button');
        row.className = 'result-row';
        row.disabled = (target.inputs || []).some(i => i.sourceKey === item.key);
        row.innerHTML = `<span><b>${esc(item.title)}</b><small>${esc(item.scope)}</small></span><span>${row.disabled ? '已添加' : '添加'}</span>`;
        row.onclick = () => runUiTask(async () => {
          closeModal();
          if (page.id !== activePage()?.id) return showToast('工作区已变化，请重新选择');
          await quickMountShelfItem(item, target);
        });
        results.append(row);
      }
      if (!results.children.length) results.textContent = shelf.length ? '没有匹配的上下文' : '暂无资料，可添加飞书链接';
    }
    input.oninput = draw;
    draw();
    input.focus();
  }

  // Keep drafts in this browser tab only. Storage can be unavailable in an Orca frame.
  const drafts = new Map();
  function draftKey(nodeId, kind, pageId=activePage()?.id) {
    return JSON.stringify(['mindflow-v2',ui.snap?.hubConfig?.hubUrl || ui.snap?.hubMode,pageId,nodeId,kind]);
  }
  function readDraft(key) {
    if (drafts.has(key)) return drafts.get(key);
    try { return sessionStorage.getItem(key); } catch { return null; }
  }
  function storeDraft(key, value) {
    drafts.set(key, value);
    try {
      if (value === null) sessionStorage.removeItem(key);
      else sessionStorage.setItem(key,value);
    } catch {}
  }
  function resizeComposer(el) {
    // Measuring at auto height can temporarily enlarge the transcript in WebKit.
    const viewport=byId('ins-messages')?.viewport;
    viewport?.before();
    el.style.height = 'auto';
    el.style.height = Math.min(144,el.scrollHeight + 2) + 'px';
    viewport?.after(false);
    requestAnimationFrame(drawEdges);
  }
  const composer = byId('ins-input');
  function isNodeStoppable(page,node) {
    if (!node || isLegacyCodex(node) || ui.snap?.remoteUnavailable || ui.hubDisconnected || taskHost(node,page).online===false) return false;
    if (node.planId) return findNodePlan(node)?.state==='running';
    return Boolean(ui.busyNodes.has(node.id) || (node.orcaSessionId && ['working','waiting','blocked'].includes(node.liveState)));
  }

  function updateSendAvailability() {
    const send=byId('ins-send-btn');
    const steer=byId('ins-steer-btn');
    const images=pendingImages(composer.dataset.images);
    const page=activePage(), node=page?.nodes.find(n=>n.id===ui.inspectorNodeId);
    const disabled=!!ui.hubDisconnected || !!browserDraftIssue(page,node,composer.value,browserTurnEnabled()) || send.dataset.blocked==='true' || (!composer.value.trim() && !images.length) || images.some(i=>!i.dataUrl && !i.localPath);
    send.disabled=disabled;
    const stop=byId('ins-stop-btn'), visible=isNodeStoppable(page,node);
    const stopping=visible && ui.stoppingNodes.has(node.id);
    stop.hidden=!visible;
    stop.disabled=stopping;
    stop.title=stopping?'正在停止…':'停止当前运行 (⌘/Ctrl + Shift + .)';
    const icon=stopping?'spinner':'stop';
    if (stop.dataset.icon!==icon) { stop.innerHTML=ICONS[icon]; stop.dataset.icon=icon; }
    send.hidden=isLegacyCodex(node) || visible && Boolean(node.planId || (!composer.value.trim() && !images.length));
    const issue=visible && steer.dataset.available==='true' && isDirectTask(node)
      ? composerSteerIssue(node,composer.value.trim(),images,browserTurnEnabled()) : '';
    steer.title=issue || '插队到当前轮（⌘Enter）';
    steer.disabled=disabled || !!issue;
    steer.hidden=!visible || send.hidden || steer.dataset.available!=='true';
    if (send.queueAction) {
      const pause=visible && composer.value.trim()==='/goal pause' && !images.length;
      send.title=pause?'立即请求暂停当前目标，不加入队列':send.queueAction.title;
      send.setAttribute('aria-label',pause?'暂停目标':send.queueAction.label);
      const icon=pause?'arrowUp':'stack';
      if (send.dataset.icon!==icon) { send.innerHTML=ICONS[icon]; send.dataset.icon=icon; }
      if (pause) steer.hidden=true;
    }
    const inline=byId('ins-messages').querySelector('.chat-stop-inline');
    if (inline) {
      inline.hidden=!visible;
      inline.disabled=stopping;
      const label=stopping?'停止中…':'停止', span=inline.querySelector('span');
      if (span.textContent!==label) span.textContent=label;
    }
  }
  composer.oninput = () => {
    browserInputChanged();
    updateSendAvailability();
    storeDraft(composer.dataset.key, composer.value);
    resizeComposer(composer);
  };
  function restoreComposer(nodeId) {
    const key = draftKey(nodeId,'chat');
    if (composer.dataset.key === key) return;
    ui.chatReqSeq++;
    composer.dataset.key = key;
    composer.dataset.images=draftKey(nodeId,'images');
    renderImages(composer.dataset.images);
    const node = activePage().nodes.find(n => n.id === nodeId);
    composer.value = restoreBrowserText(key,readDraft(key) ?? readDraft(draftKey(nodeId,'card')) ?? (node.orcaSessionId ? '' : node.prompt || ''));
    storeDraft(key,composer.value);
    storeDraft(draftKey(nodeId,'card'),null);
    resizeComposer(composer);
  }
  async function focusInOrca() {
    if (ui.snap?.nativeOnly) return;
    const page = activePage();
    if (!page || !ui.inspectorNodeId) return;
    const node=page.nodes.find(n=>n.id===ui.inspectorNodeId);
    if (isLegacyCodex(node) || isDirectTask(node)) return;

    const res = await callHub('mindflow.focusNative', {
      sessionHost:node?.sessionHost || node?.host,expectedSessionId:node?.orcaSessionId,
      pageId: page.id,
      nodeId: ui.inspectorNodeId
    });
    const localWorkerId = ui.snap?.hubConfig?.workerId || 'local';
    if (res?.workerId && res.workerId !== 'local' && res.workerId !== localWorkerId) {
      showToast(`已在远端算力机「${res.workerLabel || res.workerId}」激活工作区（可在桌面 Orca 配对环境中查看）`);
    } else if (res?.activatedWorkDir || isOrcaFrame) {
      showToast('已在 Orca 桌面端激活对应工作区');
    } else {
      showToast('已发送工作区激活指令');
    }
  }

  function checkTarget(node) {
    if (isLegacyCodex(node)) return false;
    if (!node) return false;
    const host=relayTargetHost(node);
    const issue=directIssue(node,findHostMeta(host));
    if (issue) { showToast(issue+'草稿已保留'); return false; }
    if (!isDirectTask(node) && !node.orcaSessionId && ui.client?.login(host,node.agent+'::'+node.model)==='signed-out') {
      showToast('当前模型未登录。请在下方切换模型，或在 Orca 登录后刷新。草稿已保留');
      return false;
    }
    if (findHostMeta(host).online !== false) return true;
    showToast('执行机器离线，请先选择在线机器。草稿已保留');
    return false;
  }
