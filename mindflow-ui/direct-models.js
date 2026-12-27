  // CLI catalog entries belong to one device. An Orca key can have the same spelling.
  function directStatusLabel(host,agent) {
    if (!host?.online) return '设备离线';
    const status=host.directStatus?.[agent];
    if (status==='missing' || host.directEngines?.[agent]===false) return '未检测到';
    if (!host.directEngines?.[agent]) return '未提供信息';
    return ({ready:'目录就绪', 'signed-out':'未登录',error:'探测失败',unknown:'登录未确认'})[status] || '已检测';
  }

  function directLoginCommand(agent) {
    return agent==='codex'?'codex login':'agy login';
  }

  function directLoginHint(host,agent) {
    const command=directLoginCommand(agent);
    return '请在「'+host.label+'」的终端运行 '+command+'，按提示登录后刷新模型。';
  }

  function canOpenDirectLogin(id) {
    const snap=ui.snap;
    return accessDashboard() && !!id && id!=='auto' && (snap.hubMode==='local' ? id==='local' :
      snap.hubConfig?.enabled!==false && id===snap.hubConfig?.workerId);
  }

  async function openLocalAgyLogin(host) {
    if (!canOpenDirectLogin(host)) return 'fallback';
    try {
      const result=await callHub('mindflow.loginDirect',{agent:'antigravity',host});
      return result?.opened===true?'opened':'fallback';
    } catch { return 'fallback'; }
  }

  // Scope the terminal acknowledgement to this dialog and the selected device.
  function bindTaskLogin(button,refresh,selected,agent) {
    const command=directLoginCommand('antigravity'), states=new Map();
    const eligible=h=>agent()==='antigravity' && h.online && h.directEngines?.antigravity===true &&
      !['ready','missing'].includes(h.directStatus?.antigravity);
    function sync() {
      const h=selected(), show=eligible(h);
      button.hidden=!show;
      if (!refresh.disabled) refresh.textContent=show?'重新检测':'刷新直连模型';
      if (!show) {
        if (h.directStatus?.antigravity==='ready') states.delete(h.id);
        return '';
      }
      const state=states.get(h.id);
      const local=canOpenDirectLogin(h.id) && state!=='fallback';
      button.dataset.host=h.id;
      button.dataset.mode=local?'open':'copy';
      button.disabled=state==='opening' || state==='opened';
      button.textContent=state==='opening'?'正在打开…':state==='opened'?'已打开终端':local?'登录 Antigravity':'复制登录命令';
      button.title=local?'在本机终端运行 '+command:'复制 '+command+'，在「'+h.label+'」的终端运行';
      if (state==='opened') return '请在本机终端完成登录，然后点「重新检测」。';
      const status=h.directStatus?.antigravity;
      const reason=state==='fallback'?'未确认终端已打开':status==='signed-out'?'未登录':
        status==='error'?'探测失败，登录状态未知':'登录状态未确认';
      return reason+'。'+(local?'需要登录时可打开本机终端运行 ':'请在「'+h.label+'」的终端运行 ')+command+'，完成后点「重新检测」。';
    }
    button.onclick=async()=>{
      const h=selected();
      if (button.disabled || button.hidden || !eligible(h) || h.id!==button.dataset.host) return;
      if (button.dataset.mode==='copy') return copyText(command,'已复制，请在「'+h.label+'」的终端运行');
      if (!canOpenDirectLogin(h.id)) return sync();
      states.set(h.id,'opening');
      sync();
      states.set(h.id,await openLocalAgyLogin(h.id));
      if (button.isConnected && selected().id===h.id && eligible(selected())) byId('task-login').textContent=sync();
    };
    return {sync,recheck(id){if (states.get(id)==='opened') states.delete(id);}};
  }

  function directChoices(host,agent) {
    // A usable CLI catalog and a verified login are independent observations.
    const models=host?.directModels?.[agent];
    const rows=['ready','unknown'].includes(host?.directStatus?.[agent]) && Array.isArray(models)?models:[];
    const current=rows.find(m=>m.isDefault);
    return [{...current,id:'default',label:'CLI 默认'+(current?' · '+current.label:'')},...rows];
  }

  function directMeta(host,agent,id='default') {
    const row=directChoices(host,agent).find(m=>m.id===(id || 'default'));
    return {...row,direct:true,cleanLabel:directAgentName(agent)+' 直连 · '+(row?.label || id)};
  }

  function directMismatch(host,agent,id,effort) {
    const row=directChoices(host,agent).find(m=>m.id===(id || 'default'));
    if (!row) return '此设备未列出模型 '+id+'，请刷新或重新选择。';
    if (effort && !row.efforts?.includes(effort)) return '此设备不支持已选强度 '+effort+'，请重新选择。';
    return '';
  }

  // A catalog's default is an alias. Compare provider IDs, never labels or effort.
  function effectiveDirectModel(host,{agent,model}) {
    if (model && model!=='default') return model;
    return host.directModels?.[agent]?.find(row=>row.isDefault)?.id;
  }

  // Re-selecting an alias must not downgrade a saved effort when the catalog is stale.
  function modelPickEffort(host,source,agent,model) {
    const previous=source?.agent===agent?source.effort:'';
    const before=previous && effectiveDirectModel(host,source);
    if (previous && ((source.model || 'default')===model ||
        (before && before===effectiveDirectModel(host,{agent,model})))) return previous;
    return taskEffortOptions(directMeta(host,agent,model),previous).selected;
  }

  function modelScope(page,node,host) {
    return JSON.stringify([sessionIntent,selectionKey(page.id,node),node.orcaSessionId,host.id]);
  }

  function modelChangeTarget(page,node,patch) {
    const host=taskHost(node,page);
    const before=effectiveDirectModel(host,node), after=effectiveDirectModel(host,patch);
    if (!after || (node.agent===patch.agent && (!before || before===after))) return;
    return {scope:modelScope(page,node,host),agent:patch.agent,id:after};
  }

  function clearModelNotice() {
    if (!ui.modelNotice) return;
    clearTimeout(ui.modelNotice.timer);
    ui.modelNotice=null;
  }

  function confirmModelNotice(page,saved,pick) {
    if (!ui.inspectorOpen || ui.inspectorNodeId!==saved.id || activePage()?.id!==page.id ||
        modelScope(page,saved,taskHost(saved,page))!==pick.scope) return;
    clearModelNotice();
    ui.modelNotice=pick;
    pick.timer=setTimeout(()=>{
      if (ui.modelNotice!==pick) return;
      clearModelNotice();
      const note=byId('relay-note');
      if (note.modelNotice===pick) {
        note.hidden=true;
        note.textContent='';
        note.modelNotice=null;
      }
    },2600);
  }

  function modelNoticeFor(page,node,host) {
    const pick=ui.modelNotice;
    if (!pick) return null;
    if (pick.scope===modelScope(page,node,host) && node.agent===pick.agent &&
        effectiveDirectModel(host,node)===pick.id) return pick;
    clearModelNotice();
    return null;
  }

  const effortName=value=>Object.hasOwn(effortLabels,value)?effortLabels[value]:
    value==='persistent'?'Persistent':value==='ultra'?'Ultra':value;

  // An observed thread model is not a promise about the CLI default on the next turn.
  function persistentHint(host,agent,model) {
    if (agent!=='codex' || model.efforts?.includes('persistent')) return '';
    const other=directChoices(host,agent).find(m=>m.id!=='default' && m.efforts?.includes('persistent'));
    return other?'如需 Persistent，请选择 '+other.label+'。':'';
  }

  // The source SID and transcript stay bound to the original engine until first send.
  function composerEngine(node) {
    return nativePending(node) ? {agent:node.executionAgent || 'codex',
      model:node.executionModel || 'default',effort:node.executionEffort || ''} : node;
  }

  function engineSource(page,node) {
    return JSON.stringify([selectionKey(page.id,node),node.orcaSessionId,node.sessionHost,node.launchedHost,node.host,
      node.workDirHost,node.workDir,page.projectHost,page.workDir,node.agent,node.runtime]);
  }

  function engineBinding(page,node) {
    return JSON.stringify([engineSource(page,node),node.model,node.effort,
      node.executionPending,node.executionWorkerId,node.executionAgent,node.executionModel,node.executionEffort]);
  }

  function locationRefusal(row,state) {
    return state==='failed' && row.runtime==='direct' && row.agent==='antigravity' &&
      row.lastErrorCode==='DIRECT_LOCATION_UNSUPPORTED';
  }

  function engineSwitchIssue(page,node,host,agent) {
    if (!ui.snap.nativeOnly || !node.orcaSessionId || !(isDirectTask(node) || nativePending(node)) ||
        !['codex','antigravity'].includes(agent)) return '请先确认原会话和执行设备。';
    const owners=[node.sessionHost,node.launchedHost,node.host,node.workDirHost].filter(h=>h && !['local','auto'].includes(h));
    if (!host?.id || ['local','auto'].includes(host.id) || (!owners.length && !nativePending(node)) || owners.some(h=>h!==host.id) ||
        nativePending(node) && node.executionWorkerId!==host.id) return '只能在原执行设备上切换引擎。';
    if (ui.hubDisconnected || ui.snap.remoteUnavailable || !host.online) return '原执行设备离线，请恢复连接。';
    if (node.messageQueue?.length || node.hasPendingQueue || node.queuePaused || node.queueFailure || node.queueResumeKey || node.journal?.hasPendingQueue)
      return '请先处理待发队列，再切换引擎。';
    const state=node.liveState || node.state || 'idle';
    if (ui.busyNodes.has(node.id) || pendingNodeEdits.has(node.id) || node.sessionOccupied || node.pendingQuestionKey ||
        (isDirectTask(node) && node.liveState==='offline') ||
        node.hasPendingApproval || node.busy || node.running || node.working || node.dispatching || node.launching || node.dispatchAt ||
        ['running','sending'].includes(node.planStepState) ||
        (!['idle','done','interrupted','cancelled','stopped','offline'].includes(state) && !locationRefusal(node,state)))
      return '请等待原会话空闲后再切换引擎。';
    const issue=nativeSwitchIssue(node);
    if (issue) return issue;
    if (isDirectTask(node)) {
      const dir=node.workDir || (page.projectHost===host.id && page.workDir);
      if (typeof dir!=='string' || !dir.startsWith('/') || dir.trim()!==dir || /\/($|\/|\.{1,2}(\/|$))|[\x00-\x1f\x7f]/.test(dir))
        return '请先核对原会话的工作目录。';
    }
    if (!host.directEngines?.[agent] || host.directStatus?.[agent]!=='ready' ||
        !host.directModels?.[agent]?.length) return '请刷新原设备的直连模型目录。';
    return '';
  }

  function engineMatches(config,selection) {
    return config?.agent===selection.agent && config.model===selection.model && config.effort===selection.effort;
  }

  function verifyEngineHistory(chat,target,workerId,agent) {
    if (chat?.orcaSessionId!==target.expectedSessionId ||
        [chat.host,chat.sessionHost,chat.workerId,chat.source?.host].some(id=>id && id!==workerId) ||
        (chat.pageId && chat.pageId!==target.pageId) || (chat.nodeId && chat.nodeId!==target.nodeId) ||
        (chat.agent && chat.agent!==agent) || chat.offline || chat.archived || chat.private || chat.hidden ||
        chat.readOnly || !Array.isArray(chat.entries))
      throw Error('未能核对原设备上的会话历史，请刷新后再切换。');
    if ((!['idle','done','stopped','interrupted','cancelled'].includes(chat.state) && !locationRefusal(chat,chat.state)) ||
        chat.hasPendingQuestion || chat.pendingQuestion || chat.pendingQuestionKey || chat.hasPendingApproval ||
        chat.pendingApproval || chat.sessionOccupied || chat.hasPendingQueue || chat.journal?.hasPendingQueue)
      throw Error('原会话尚未确认空闲，请先核对运行状态和待办。');
  }

  function engineSnapshotMatches(page,node,pending) {
    const {workerId,engine:selection,source}=pending;
    const host=findHostMeta(workerId);
    if (source!==engineSource(page,node) || engineSwitchIssue(page,node,host,selection.agent) ||
        directMismatch(host,selection.agent,selection.model,selection.effort)) return false;
    if (isDirectTask(node) && node.agent===selection.agent) return !nativePending(node) && engineMatches(node,selection);
    return nativePending(node) && node.executionAgent===selection.agent && node.executionModel===selection.model &&
      node.executionEffort===selection.effort;
  }

  function selectComposerEngine(page,node,agent,model,effort,binding) {
    if (!binding || engineBinding(page,node)!==binding) throw Error('原会话或执行设备已变化，请重新选择。');
    const host=nativePending(node)?findHostMeta(node.executionWorkerId):taskHost(node,page);
    const issue=engineSwitchIssue(page,node,host,agent);
    if (issue) throw Error(issue);
    const current=composerEngine(node);
    effort ??= modelPickEffort(host,current.agent===agent?current:node,agent,model);
    const mismatch=directMismatch(host,agent,model,effort);
    if (!model || mismatch) throw Error(mismatch || '请重新选择模型。');
    return selectNativeWorker(page,node,host.id,{agent,model,effort},binding);
  }

  function directMenu(host,node) {
    const bound=!!(node.orcaSessionId || node.handoffFrom);
    const switchable=ui.snap.nativeOnly && node.orcaSessionId && (isDirectTask(node) || nativePending(node));
    if (bound && !isDirectTask(node) && !switchable || !host.directEngines && !bound) return '';
    const active=composerEngine(node);
    const agents=bound && !switchable?[node.agent]:['codex','antigravity'];
    const jumps=agents.length===2?'<div class="direct-jumps" role="group" aria-label="跳转到引擎分组">'+agents.map(agent=>
      `<button type="button" class="pop-item" data-action="jump-direct-group" aria-controls="direct-group-${agent}"
        aria-label="跳转到 ${directAgentName(agent)} 模型">${directAgentName(agent)}</button>`).join('')+'</div>':'';
    const rows=agents.map(agent=>{
      const change=switchable && (nativePending(node) || agent!==node.agent);
      const issue=change && engineSwitchIssue(activePage(),node,host,agent);
      const enabled=!issue && !changingHosts.has(node.id) && host.online && host.directEngines?.[agent] && !['signed-out','missing'].includes(host.directStatus?.[agent]);
      const title=directAgentName(agent)+' 直连 · '+directStatusLabel(host,agent);
      const hint=host.directStatus?.[agent]==='signed-out'?directLoginHint(host,agent):issue || (change ?
        isDirectTask(node) && agent===node.agent?'切回原引擎，取消待接手设置，继续原会话。':'仅保存设置。下条普通消息将在原设备新建线程，保留原历史。':'');
      return '<div class="pop-group-label" id="direct-group-'+esc(agent)+'">'+esc(title)+'</div>'+
        (hint?'<div class="direct-login-hint">'+esc(hint)+'</div>':'')+directChoices(host,agent).map(m=>{
        const selected=(isDirectTask(node) || nativePending(node)) && active.agent===agent && (active.model || 'default')===m.id;
        const info=m.efforts?.map(effortName).join(' / ');
        return `<button class="pop-item direct-choice ${selected?'active':''}" data-action="pick-node-model" data-runtime="direct"
          data-node-id="${esc(node.id)}" data-agent="${esc(agent)}" data-model="${esc(m.id)}" ${enabled?'':'disabled'}>
          <span>${esc(m.label)}${info?'<small>'+esc(info)+'</small>':''}</span>${selected?ICONS.check:''}</button>`;
      }).join('');
    }).join('');
    const id=esc(node.id);
    return jumps+'<button class="pop-item" data-action="refresh-models" data-host="'+esc(host.id)+'" data-node-id="'+id+'">刷新直连模型</button>'+rows+
      (bound?'<button class="pop-item" data-action="new-handoff" data-node-id="'+id+'">'+(switchable?'':'换引擎或设备 · ')+'新建接力任务</button>':
        host.orcaAvailable!==false && ui.snap.catalog.models?.length?'<div class="pop-group-label">Orca 模型</div>':'');
  }

  function jumpDirectGroup(button) {
    const menu=button.closest('#pop-menu');
    const label=menu?.querySelector('#'+button.getAttribute('aria-controls'));
    if (!label) return;
    const bar=button.parentElement;
    menu.scrollTop+=label.getBoundingClientRect().top-bar.getBoundingClientRect().bottom-2;
    // Continue arrow-key navigation inside the group without scrolling the page.
    let first=label.nextElementSibling;
    if (first?.classList.contains('direct-login-hint')) first=first.nextElementSibling;
    if (first?.matches('.direct-choice:enabled')) first.focus({preventScroll:true});
  }

  // Keep keyboard focus and in-flight button state across identical heartbeats.
  function renderModelRecovery(note,page,node,host,agent,message) {
    const command=directLoginCommand(agent);
    const scope=modelScope(page,node,host);
    const fallback=agent==='antigravity' && note.loginFallback===scope;
    const local=!fallback && agent==='antigravity' && host.directEngines?.[agent]===true &&
      host.directStatus?.[agent]!=='missing' && canOpenDirectLogin(host.id) &&
      (nativePending(node)?node.executionWorkerId:node.sessionHost || node.launchedHost || node.host || page.projectHost)===host.id;
    const key=JSON.stringify([scope,agent,composerEngine(node).model,host.label,local,fallback,message]);
    if (note.recoveryKey===key) return;
    note.recoveryKey=key;
    note.textContent=fallback?message.replace(directLoginHint(host,agent),''):message;
    if (fallback) {
      const guide=document.createElement('div');
      guide.setAttribute('role','status');
      guide.textContent='未确认终端已打开。请先检查终端，若未打开，请在「'+host.label+'」的终端运行 '+command+'，登录后点「刷新模型」。';
      note.append(guide);
    }
    const current=()=>{
      const p=activePage(), n=p?.nodes.find(row=>row.id===node.id);
      if (!n || !ui.inspectorOpen || ui.inspectorNodeId!==n.id || note.recoveryKey!==key ||
          ui.hubDisconnected || ui.snap.remoteUnavailable || changingHosts.has(n.id) ||
          composerEngine(n).agent!==agent) return;
      const h=isDirectTask(n) && n.orcaSessionId && !nativePending(n)?taskHost(n,p):findHostMeta(relayTargetHost(n));
      if (modelScope(p,n,h)===scope) return n;
    };
    const button=(action,label)=>{
      const b=document.createElement('button');
      b.type='button';
      b.className='mini-tool';
      b.dataset.action=action;
      b.dataset.host=host.id;
      b.dataset.agent=agent;
      b.textContent=label;
      note.append(b);
      return b;
    };
    const refresh=button('refresh-models','刷新模型');
    const login=button('login-direct',local?'登录 Antigravity':'复制登录命令');
    const copy=()=>{
      login.dataset.mode='copy';
      login.textContent='复制登录命令';
      login.title='复制 '+command+'，在「'+host.label+'」的终端运行';
    };
    if (local) {
      login.dataset.mode='open';
      login.title='在本机终端运行 '+command;
    } else copy();
    login.onclick=async()=>{
      if (!current() || login.disabled || !login.isConnected || !findHostMeta(host.id).online) return;
      if (!local || login.dataset.mode==='copy')
        return copyText(command,'已复制 '+command+'，请在「'+host.label+'」运行后刷新模型');
      login.disabled=true;
      refresh.disabled=true;
      login.textContent='正在打开…';
      const state=await openLocalAgyLogin(host.id);
      refresh.disabled=false;
      const n=current();
      if (!n || !login.isConnected) return;
      if (state==='opened') {
        login.textContent='已打开终端';
        showToast('请在本机终端完成登录后刷新模型');
      } else {
        note.loginFallback=scope;
        showTaskDetails(activePage(),n);
      }
    };
    refresh.onclick=async ev=>{
      ev.stopPropagation();
      if (!current() || refresh.disabled || !refresh.isConnected) return;
      refresh.disabled=true;
      const wasDisabled=login.disabled;
      login.disabled=true;
      refresh.textContent='正在刷新…';
      try {
        await refreshModelCatalog(host.id,current);
        const n=current();
        if (!n) return;
        note.recoveryKey=null;
        showTaskDetails(activePage(),n);
      } catch {
        refresh.textContent='刷新失败，点击重试';
      } finally {
        refresh.disabled=false;
        login.disabled=wasDisabled;
      }
    };
  }

  async function refreshModelCatalog(host,stillCurrent) {
    // Merge only the requested device. Never replace in-flight edits with a refresh snapshot.
    const result=await callHub('mindflow.getSnapshot',{forceCatalog:true,host});
    if (stillCurrent && !stillCurrent()) return;
    const fresh=result.catalog?.hosts?.find(h=>h.id===host);
    const current=ui.snap.catalog.hosts.find(h=>h.id===host);
    if (result.remoteUnavailable || !fresh || !current) throw Error('无法刷新模型，请检查设备连接');
    for (const key of ['directModels','directStatus','directEngines','online']) current[key]=fresh[key];
  }

  // React to the first asynchronous catalog and later worker heartbeats while a picker is open.
  function watchDirectCatalog(el,devices,update) {
    const signature=()=>JSON.stringify(devices().map(h=>[h.id,h.online,h.directEngines,h.directStatus,h.directModels]));
    let previous=signature();
    const initial=previous;
    el.syncDirectCatalog=()=>{
      const next=signature();
      if (next===previous) return;
      previous=next;
      update();
    };
    if (devices().some(h=>h.online && directAgentsOn(h).some(a=>h.directStatus?.[a]==='unknown'))) {
      setTimeout(()=>{
        if (el.isConnected && el.getClientRects().length && !document.hidden && signature()===initial)
          void reloadSnapshot();
      },1800);
    }
  }

  function syncDirectCatalogs() {
    for (const el of document.querySelectorAll('#modal-backdrop[open] #task-model,#plan-dialog[open],#pop-menu.open [data-action=refresh-models]'))
      el.syncDirectCatalog?.();
  }

  function reopenModelMenu(id) {
    const effort=ui.menuKey==='effort:'+id;
    if (!ui.menuOpen || (!effort && ui.menuKey!=='model:'+id)) return;
    const anchor=menuAnchor;
    closePopMenu();
    const node=activePage()?.nodes.find(n=>n.id===id);
    if (node && ui.inspectorNodeId===id) showTaskDetails(activePage(),node);
    const action=effort?'open-effort-popover':'open-model-popover';
    const trigger=anchor?.isConnected?anchor:byId('ins-meta').querySelector('[data-action='+action+']');
    if (trigger?.dataset.nodeId===id) (effort?openEffortPopover:openModelPopover)(trigger,id);
  }

  function refreshDirectModelLabel(node,chat) {
    const target=byId('direct-actual');
    if (!target || target.dataset.nodeId!==node.id || target.dataset.sid!==node.orcaSessionId ||
        chat?.orcaSessionId && chat.orcaSessionId!==node.orcaSessionId) return;
    const actual=typeof chat?.actualModel==='string'?chat.actualModel:'';
    target.textContent=actual?'实际模型 · '+actual:'';
    target.hidden=!actual;
  }

  function confirmedDirectSelection(saved,patch) {
    return isDirectTask(saved) && (!patch.agent || saved.agent===patch.agent) &&
      (patch.model===undefined || (saved.model || 'default')===patch.model) &&
      (patch.effort===undefined || (saved.effort || '')===patch.effort);
  }
