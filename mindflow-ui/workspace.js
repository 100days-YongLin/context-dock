  let draggingTask = false;

  function syncWorkspace(page) {
    if (!page) return;
    byId('ins-close-btn').setAttribute('aria-label','返回任务');
    if (ui.inspectorOpen && !page.nodes.some(n => n.id === ui.inspectorNodeId)) closeInspector();
    const current = page.nodes.find(n => n.id === ui.inspectorNodeId);
    if (ui.inspectorOpen && current) showTaskDetails(page,current);
  }

  async function moveTask(pageId,change) {
    try {
      const result = await callHub('mindflow.mutate',{op:'layout',pageId,...change});
      if (activePage()?.id === pageId) {
        ui.snap = result;
        if (change.reset) resetViewport();
      }
    } finally { renderAll(true); }
  }

  function bindMove(card,page,node) {
    card.addEventListener('pointerdown',e => {
      if (e.button !== 0 || !e.isPrimary || draggingTask) return;
      if (e.target.closest('.resource-tools,.card-hover-tools,.card-shortcut,.link-port,.in-port,.unlink-port')) return;
      const start = (node.freePosition && !card.classList.contains('free-resource') ? null : node.offset) || {x:0,y:0};
      const moving=card.closest('.question-stack') || card;
      let position, frame, moved = false;
      const paint=()=>{
        frame=0;
        moving.style.transform=`translate3d(${position.x}px,${position.y}px,0)`;
        moveCardEdges(card,position.x-start.x,position.y-start.y);
      };
      const oldTransform = moving.style.transform;
      const move = ev => {
        if (ev.pointerId !== e.pointerId) return;
        const dx = ev.clientX - e.clientX, dy = ev.clientY - e.clientY;
        if (!moved && Math.hypot(dx,dy) < 5) return;
        if (!moved) {
          moved = draggingTask = true;
          card.setPointerCapture(e.pointerId);
          card.classList.add('moving');
        }
        position = {x:Math.round(start.x+dx/ui.zoom),y:Math.round(start.y+dy/ui.zoom)};
        if (!frame) frame=requestAnimationFrame(paint);
      };
      const finish = ev => {
        if (ev.pointerId !== e.pointerId) return;
        window.removeEventListener('pointermove',move);
        window.removeEventListener('pointerup',finish);
        window.removeEventListener('pointercancel',finish);
        if (!moved) return;
        if (frame) { cancelAnimationFrame(frame); paint(); }
        draggingTask = false;
        card.classList.remove('moving');
        card.addEventListener('click',stopClick,true);
        function stopClick(event) { event.preventDefault(); event.stopImmediatePropagation(); }
        setTimeout(() => card.removeEventListener('click',stopClick,true),0);
        if (ev.type === 'pointercancel') {
          moving.style.transform = oldTransform;
          drawEdges();
          return;
        }
        requestAnimationFrame(drawEdges);
        void runUiTask(() => moveTask(page.id,{nodeId:node.id,...position}));
      };
      window.addEventListener('pointermove',move);
      window.addEventListener('pointerup',finish);
      window.addEventListener('pointercancel',finish);
    });
  }

  function renderOutputRail(node,outputs) {
    const outExpanded = ui.expandedOutputs.has(node.id);
    const shownOutputs = outExpanded ? outputs : outputs.slice(0, 4);
    const hiddenOutCount = outputs.length - shownOutputs.length;

    return outputs.length > 0
      ? `<span class="ins-meta-key">产出 · ${outputs.length}</span><div class="ins-meta-vals out-rail">
          ${shownOutputs.map((out, oIdx) => `
            <button type="button" class="out-pill"
                  draggable="true"
                  data-action="open-input-target"
                  data-url=""
                  data-file-path="${esc(out.filePath || '')}"
                  data-node-id="${esc(node.id)}"
                  data-out-idx="${oIdx}"
                  title="可拖拽至下游子节点 · ${esc(out.summary || out.filePath || out.title)}">
              ${ICONS.file}
              <span>${out.filePath?.endsWith('/result.md') && out.title!=='result.md'?'result.md · ':''}${esc(out.title)}</span>
            </button>
          `).join('')}
          ${hiddenOutCount > 0 ? `<button class="rail-more-btn" data-action="toggle-expand-out" data-node-id="${esc(node.id)}">+${hiddenOutCount} 项</button>` : ''}
          ${outExpanded && outputs.length > 4 ? `<button class="rail-more-btn" data-action="toggle-expand-out" data-node-id="${esc(node.id)}">收起</button>` : ''}
        </div>`
      : '';
  }

  function childTaskLabel(node) {
    const title=displayTaskTitle(node), duty=resolveNodeDuty(node);
    return duty && duty!==title ? duty+' · '+title : title;
  }

  function downstreamPanel(page,node,relations) {
    const history=[];
    const blockers=downstreamBlockers(page,node,relations,history);
    const checking=blockers.filter(item=>item.checking).length;
    const title=checking===blockers.length?'下游自动核对中 · '+checking:
      '下游需处理 · '+(blockers.length-checking)+(checking?'　自动核对中 · '+checking:'');
    function row(item) {
      const c=item.node,label=childTaskLabel(c);
      const path=item.depth>1 && item.via ? item.via+' → '+label : label;
      const tip=[path,item.reason,item.action].filter(Boolean).join(' · ');
      const jump=`<button type="button" class="downstream-blocker-row ${item.kind}" data-action="open-node-chat" data-node-id="${esc(c.id)}" title="${esc(tip)}">
        <span class="dot ${item.kind}"></span>
        <span class="blocker-copy"><span class="blocker-name">${esc(label)}</span><span class="blocker-reason">${esc(item.reason)}</span></span>
        <span class="blocker-jump" aria-hidden="true">查看 ›</span>
      </button>`;
      if (!item.failureKey) return jump;
      const action=item.historical?'恢复提醒':'移入历史';
      return `<div class="failure-actions">${jump}<button type="button" class="mini-tool" data-action="file-failure"
        data-node-id="${esc(c.id)}" data-owner="${esc(item.failureOwner)}" data-key="${esc(item.failureKey)}" data-history="${item.historical}" aria-label="${esc(label)} · ${action}">${action}</button></div>`;
    }
    const active=blockers.length ? `<section class="downstream-blockers" aria-label="下游卡点">
      <div class="downstream-blockers-head"><span>${title}</span><small>点击直达</small></div>
      <div class="downstream-blocker-list">${blockers.map(row).join('')}</div></section>` : '';
    const recordLabel=history.some(item=>item.recordLabel==='失败记录')?'失败记录':'历史失败';
    const past=history.length ? `<details class="past-failures"><summary>${recordLabel} · ${history.length}</summary>
      <div class="downstream-blocker-list">${history.map(row).join('')}</div></details>` : '';
    return {blockers,blockersHtml:active+past};
  }

  function fileChildFailure(button) {
    const page=activePage(), root=page?.nodes.find(n=>n.id===ui.inspectorNodeId);
    const child=page?.nodes.find(n=>n.id===button.dataset.nodeId);
    const record=child && failureRecord(page,child);
    if (!root || !record?.key || !button.isConnected || record.owner!==button.dataset.owner || record.key!==button.dataset.key ||
        String(record.historical)!==button.dataset.history) return showToast('状态已更新，请重新核对');
    const store=loadNotifStore();
    (store.childFailures ??= {})[record.owner]={key:record.key,history:!record.historical,keep:record.historical};
    saveNotifStore();
    syncNotificationUi();
    showTaskDetails(page,root);
  }

  // Only pass the current MindFlow binding. The Dashboard resolves the native thread.
  function desktopCodexTarget(page,node) {
    const sessionHost=node?.sessionHost || node?.host;
    if (!node?.orcaSessionId || node.planId || !isDirectTask(node) || isLegacyCodex(node) ||
        ui.snap?.remoteUnavailable || isOrcaFrame ||
        node.agent!=='codex' || (node.launchedAgent && node.launchedAgent!=='codex') ||
        !canOpenDirectLogin(sessionHost)) return;
    return {pageId:page.id,nodeId:node.id,expectedSessionId:node.orcaSessionId,sessionHost};
  }

  function desktopCodexBusy(node) {
    return changingHosts.has(node.id) || node.executionUnconfirmed || node.executionPending || node.sessionOccupied || node.hasPendingApproval ||
      !['done','failed','interrupted'].includes(node.liveState) ||
      node.messageQueue?.length || node.hasPendingQuestion || node.sessionBlocked || ui.busyNodes.has(node.id);
  }

  let openingDesktop=false, desktopNoticeSeen=false;
  async function openDesktopCodex(button) {
    if (openingDesktop) return;
    const target=()=>{
      const page=activePage();
      const node=page?.nodes.find(n=>n.id===ui.inspectorNodeId);
      const binding=desktopCodexTarget(page,node);
      if (!ui.inspectorOpen || !binding || binding.pageId!==button.dataset.pageId ||
          binding.nodeId!==button.dataset.nodeId || binding.expectedSessionId!==button.dataset.sid ||
          binding.sessionHost!==button.dataset.host) throw Error('会话已切换，请重新选择');
      if (desktopCodexBusy(node)) throw Error('请先结束当前任务并处理待发消息');
      return binding;
    };
    openingDesktop=true;
    try {
      target();
      if (!desktopNoticeSeen && !await askAction('在 Codex 桌面端打开原对话？',
          '草稿会留在 MindFlow。桌面端新增消息和产出可能不会同步回来。请只在一端发送消息。','打开 Codex')) return;
      const result=await callHub('mindflow.openCodexThread',target());
      if (result?.opened!==true) throw Error('未确认打开 Codex，仍可在这里继续聊天');
      desktopNoticeSeen=true;
    } finally { openingDesktop=false; }
  }

  function showTaskDetails(page,node) {
    turnFiles.check(page,node);
    const id = esc(node.id);
    const direct=isDirectTask(node), locked=direct && node.orcaSessionId;
    const host = locked && !nativePending(node)?taskHost(node,page):findHostMeta(relayTargetHost(node));
    const active=composerEngine(node);
    const model = direct || nativePending(node)?directMeta(host,active.agent,active.model):findModelMeta(node.agent,node.model);
    const parents=taskParentIds(node);
    const parent = page.nodes.find(n => n.id === node.parentId);
    const relay=sessionRelay(node);
    const inputs = node.inputs || [];
    const inExpanded = ui.expandedInputs.has(node.id);
    const inherited = inputs.filter(i=>i.kind==='output');
    const grouped = inherited.length>1;
    const visibleInputs = grouped && !inExpanded ? inputs.filter(i=>i.kind!=='output') : inputs;
    const shownInputs = inExpanded ? inputs : visibleInputs.slice(0, 4);
    const hiddenInCount = visibleInputs.length - shownInputs.length;

    const inputsHtml = inputs.length > 0
      ? `<div class="mount-rail">
          ${grouped && !inExpanded ? `<button class="rail-more-btn" data-action="toggle-expand-in" data-node-id="${esc(node.id)}">上游成果 · ${contextGroups(inherited).length} 组 / ${inherited.length} 项 ▸</button>` : ''}
          ${shownInputs.map((inp) => `
            <span class="in-pill ${inp.kind === 'output' ? 'output-ref' : ''}">
              ${inp.kind === 'output' ? ICONS.file : (inp.url ? ICONS.wiki : ICONS.file)}
              <span class="pill-txt" data-action="open-input-target" data-url="${esc(inp.url || '')}" data-file-path="${esc(inp.filePath || '')}" title="${esc(inp.title)}">${esc(inp.title)}</span>
              <span class="pill-rm" data-action="detach-node-input" data-node-id="${esc(node.id)}" data-input-id="${esc(inp.id)}" title="移除">×</span>
            </span>
          `).join('')}
          ${hiddenInCount > 0 ? `<button class="rail-more-btn" data-action="toggle-expand-in" data-node-id="${esc(node.id)}">+${hiddenInCount} 展开</button>` : ''}
          ${inExpanded && (grouped || inputs.length > 4) ? `<button class="rail-more-btn" data-action="toggle-expand-in" data-node-id="${esc(node.id)}">收起</button>` : ''}
          <button class="rail-more-btn" data-action="preview-inputs" data-node-id="${esc(node.id)}">预览资料</button>
        </div>`
      : '';

    const outputs = cleanNodeOutputs(node.outputs);
    const title=displayTaskTitle(node);
    if (byId('ins-title').textContent!==title) byId('ins-title').textContent=title;
    const publish=byId('ins-publish-feishu');
    publish.dataset.pageId=page.id;
    publish.dataset.nodeId=node.id;
    const legacy=isLegacyCodex(node);
    const compose=document.querySelector('.compose');
    composer.readOnly=legacy;
    byId('ins-title').disabled=legacy;
    byId('ins-title').title=legacy?'只读历史':'编辑任务';
    document.querySelector('.ins-edit-btn').hidden=legacy;
    compose.classList.toggle('plan-stop',Boolean(node.planId));
    compose.hidden=legacy || Boolean(node.planId && !isNodeStoppable(page,node));
    byId('ins-orca-btn').hidden=Boolean(ui.snap.nativeOnly || node.planId || legacy || direct);
    const copySidBtn = byId('ins-copy-sid-btn');
    if (copySidBtn) {
      copySidBtn.hidden = false;
      copySidBtn.dataset.pageId = page.id;
      copySidBtn.dataset.nodeId = node.id;
      copySidBtn.title = '复制 MindFlow 会话 ID（⌘/Ctrl + K 查找）' +
        (!direct && !legacy && node.orcaSessionId ? ' · 按住 Shift 点击复制 Orca ID' : '');
    }
    if (legacy) {
      const details=byId('task-details');
      delete details.dataset.sig;
      details.innerHTML=`<div class="detail-actions"><span class="ins-state-badge idle">只读历史</span>
        <button class="mini-tool danger" data-action="remove-node" data-node-id="${esc(node.id)}">移除节点</button></div>`;
      return;
    }
    const relations=taskChildren(page.nodes);
    const children=relations.get(node.id) || [];
    const countResources = ids=>page.nodes.filter(r=>r.kind==='resource' && ids?.includes(r.id)).length;
    const turn=turnFiles.size(page,node);
    const summary = [['下属',children.length],['输入',countResources(node.upstreamIds)],
      ['输出',countResources(node.downstreamIds)],[turn?'历史':'产出',outputs.length]]
      .filter(([,count])=>count).map(([label,count])=>label+' '+count).join(' · ');
    const roles = ui.insMetaOpen && children.length ? `<span class="ins-meta-key">下属 · ${children.length}</span>
      <div class="ins-meta-vals child-roles">
      ${children.map(c=>{
        const state = cardStatus(c,taskHost(c,page),findNodePlan(c),page,relations).dot;
        const info = [isLegacyCodex(c)?findModelMeta(c.agent,c.model).cleanLabel:[c.agent,c.model || '默认'].join(' · '),c.sessionHost || c.host || page.projectHost || 'local'].filter(Boolean).join(' · ');
        return `<button class="mini-tool" data-action="open-node-chat" data-node-id="${esc(c.id)}" title="${esc(info)}">
          <span class="dot ${state}"></span><span>${esc(childTaskLabel(c))}</span></button>`;
      }).join('')}
    </div>` : '';
    const {blockers,blockersHtml}=downstreamPanel(page,node,relations);
    const rows = !ui.insMetaOpen ? '' : roles + resourceChips(page,node) + renderOutputRail(node,outputs);
    const status=cardStatus(node,taskHost(node,page),findNodePlan(node),page,relations);
    const desktop=desktopCodexTarget(page,node);
    const detail = `<div class="detail-actions">
      <span class="ins-state-badge ${status.state}"><span class="dot ${status.dot}${executing(node,taskHost(node,page),findNodePlan(node))?' run-orbit':''}"></span>${esc(blockers.length && !direct && status.state==='done'?'本任务已完成':status.label)}</span>
      ${node.orcaSessionId && !node.planId && !direct && ui.snap.catalog.hosts.some(h=>h.directEngines)?
        `<button class="mini-tool" data-node-id="${id}" data-action="direct-handoff" title="保留 Orca 会话，另建直连下游任务">Orca 会话 · 直连接力</button>`:''}
      ${desktop?`<button class="mini-tool" data-action="open-desktop-codex" data-node-id="${id}"
        data-page-id="${esc(page.id)}" data-sid="${esc(desktop.expectedSessionId)}" data-host="${esc(desktop.sessionHost)}"
        ${desktopCodexBusy(node)?'disabled title="请先结束当前任务并处理待发消息"':'title="打开本机原对话，草稿保留在 MindFlow"'}>在 Codex 中打开 ${ICONS.external}</button>`:''}
      ${locked && !node.planId?`<span id="direct-actual" data-node-id="${id}" data-sid="${esc(node.orcaSessionId)}" hidden></span><button class="mini-tool" data-action="new-handoff" data-node-id="${id}" title="保留当前会话，另建下游任务">新建接力</button>`:''}
      ${ui.client?.button(page,node) || ''}
      ${parents.length>1 ? `<button class="mini-tool" data-action="task-parents" data-node-id="${id}">↑ 上游任务 ${parents.length} ▾</button>` :
        parent ? `<button class="mini-tool parent-task" data-action="open-node-chat" data-node-id="${esc(parent.id)}">↑ ${esc(parent.title)}</button><button class="mini-tool" data-action="unlink-parent" data-node-id="${id}" data-parent-id="${esc(parent.id)}" title="断开与上级任务的连线">断开</button>` : ''}
      ${node.planId?`<button class="mini-tool" data-action="edit-plan" data-node-id="${id}">编辑派活</button>`:ui.snap.catalog.hosts.some(h=>h.directEngines)?`<button class="mini-tool" data-action="edit-plan" data-node-id="${id}">派活</button>`:''}
      <button class="mini-tool" data-action="open-spawn-subagent" data-node-id="${id}" title="从当前任务引出子代理连线并执行，运行前选择引擎">${ICONS.bolt} 派生子代理</button>
      <button class="mini-tool" data-action="spawn-child-branch" data-node-id="${id}" title="继承当前已有产出，不会自动执行">${ICONS.branch} 新建子任务</button>
      ${turn?`<button class="mini-tool turn-files-trigger" data-action="toggle-turn-files" aria-controls="turn-files" aria-expanded="${turnFiles.active(page,node)}">产出 · 本轮 ${turn} ${turnFiles.active(page,node)?'▾':'▸'}</button>`:''}
      ${summary ? `<button class="mini-tool ins-meta-toggle" data-action="toggle-ins-meta" aria-expanded="${ui.insMetaOpen}" title="${summary}"><span>${summary}</span>${ui.insMetaOpen?'▾':'▸'}</button>` : ''}
      ${page.nodes.length > 1 || node.planId ? `<button class="mini-tool danger" data-action="remove-node" data-node-id="${id}">删除</button>` : ''}
    </div>${blockersHtml}${rows?`<div class="ins-meta-grid">${rows}</div>`:''}`;
    const historyBox=byId('ins-messages');
    if (byId('task-details').dataset.sig !== detail) {
      // A transiently empty header clamps the transcript offset before the
      // replacement is laid out. Keep the user's pre-update scroll intent.
      historyBox?.viewport?.before();
      const past=byId('task-details').querySelector('.past-failures');
      const keepOpen=past?.open && byId('task-details').dataset.owner===node.id;
      byId('task-details').dataset.owner=node.id;
      byId('task-details').innerHTML = detail;
      if (keepOpen) byId('task-details').querySelector('.past-failures')?.setAttribute('open','');
      byId('task-details').dataset.sig = detail;
      bindOutputs(page);
      historyBox?.viewport?.after(false);
    }
    if (locked && historyBox?.ownerKey===queueKey(page.id,node.id)) refreshDirectModelLabel(node,historyBox.history);
    const options=taskEffortOptions(model);
    const showEffort=options.levels.length || (model.direct && (active.effort || persistentHint(host,active.agent,model)));
    const level=active.effort || options.defaultEffort || (model.direct?'跟随模型':'medium');
    const controls = `<button class="tactile-pill" data-action="open-model-popover" data-node-id="${id}" title="${esc(model.cleanLabel)}">${ICONS.spark}<span>${esc(model.cleanLabel)}</span>${ICONS.chevDown}</button>
      ${showEffort?`<button class="tactile-pill effort-pill" data-action="open-effort-popover" data-node-id="${id}" title="调节模型思考强度 (Reasoning Effort)">${ICONS.gauge}<span>${esc(effortName(level))}</span>${ICONS.chevDown}</button>`:''}
      <button class="tactile-pill" ${locked && !ui.snap.nativeOnly?'disabled title="当前会话已绑定设备，换设备请新建接力"':'data-action="open-host-popover"'} data-node-id="${id}"><i class="dot ${host.online ? 'online':'offline'}"></i><span>${esc(stripLeadingEmoji(host.label))}${host.online ? locked?' · 已绑定':'':' · 离线'}</span>${locked?'':ICONS.chevDown}</button>
      ${browserDraftButton(page,node)}`;
    const ref=node.handoffFrom;
    const source=ref && page.nodes.find(n=>n.id===ref.nodeId);
    const invalid=ref && (!direct || node.parentId!==ref.nodeId || node.orcaSessionId ||
      handoffIssue(page,ref,ref.host || handoffOwner(source)));
    const guard=!node.orcaSessionId && readDraft(draftKey(node.id,'handoff-check',page.id));
    const missingRef=guard==='pending' || (guard && !ref);
    const selectionIssue=invalid || missingRef?'服务未确认接力来源或设备。请核对上级会话、设备连接和服务版本后重新接力。':
      nativeSelectionIssue(page,node);
    const issue=selectionIssue || directIssue(node,host);
    const missing = !ui.snap.nativeOnly && !direct && node.launchOptions?.modelMissing && (!node.orcaSessionId || relay);
    const auth=!direct && !node.orcaSessionId && ui.client?.login(host.id,node.agent+'::'+node.model);
    const signedOut=auth==='signed-out';
    const unknown=auth==='unknown' && !hasGuideTask(page);
    const note = byId('relay-note');
    const cliStatus=model.direct && host.directStatus?.[active.agent];
    const warning=cliStatus==='unknown'?'登录未确认。':cliStatus==='error'?'模型探测失败，登录状态未知。':'';
    let message=issue;
    if (!issue && nativePending(node)) {
      message='下条普通消息将在 '+host.label+' 新建 '+directAgentName(active.agent)+' 会话，保留原历史。'+
        (readDraft('mf-browser-turn:'+composer.dataset.key)==='on'?'接手首条消息不启用后台浏览器。':'');
    } else if (!issue) {
      message=ref?handoffNotice(source,host,node.agent)
        : missing ? host.label+' 未列出 '+node.model+'，请点击下方模型重新选择。'
        : signedOut ? '当前模型未登录。点击下方模型切换，或在 Orca 登录后刷新。'
        : unknown ? '登录状态未知，请先在 Orca 确认模型能正常对话。'
        : relay==='conversation' ? conversationRelayNote(node)
        : relay ? '将在 '+host.label+' 以新模型/强度新建会话接力。' : '';
    }
    const recover=model.direct && host.online && host.id && !selectionIssue &&
      (!nativePending(node) || !nativeSwitchIssue(node) && node.executionWorkerId===host.id) &&
      (warning || cliStatus==='signed-out' || cliStatus==='missing' ||
        issue && directMismatch(host,active.agent,active.model,active.effort)===issue);
    if (warning && (!issue || recover)) message=warning+message;
    note.modelNotice=message?null:modelNoticeFor(page,node,host);
    if (note.modelNotice) message='下条消息使用 '+model.cleanLabel+'。';
    note.hidden=!message;
    if (recover) renderModelRecovery(note,page,node,host,active.agent,message);
    else {
      note.recoveryKey=null;
      note.loginFallback=null;
      if (note.textContent!==message || note.childElementCount) note.textContent=message;
    }
    const destination = byId('target-project');
    const directory = byId('target-directory');
    const path = byId('target-workdir');
    destination.hidden = nativePending(node) || direct || !node.launchOptions?.needsProject;
    directory.hidden = !direct || !!locked || !node.launchOptions?.needsProject;
    const scope = JSON.stringify([page.id,node.id,host.id]);
    if (path.dataset.scope !== scope) {
      path.dataset.scope = scope;
      path.value = '';
    }
    if (!destination.hidden || !directory.hidden) {
      const projects = (ui.snap.catalog.projects || []).filter(p=>p.hostId===host.id && p.workDir);
      const signature = JSON.stringify([page.id,node.id,host.id,projects.map(p=>[p.title,p.workDir])]);
      if (direct) {
        directory.querySelector('label').textContent = host.label+' 上的工作目录 · 不会同步本机文件';
        const suggestions = byId('target-directories');
        if (suggestions.dataset.sig !== signature) {
          suggestions.dataset.sig = signature;
          suggestions.replaceChildren(...projects.map(p=>new Option(p.title,p.workDir)));
        }
      } else if (destination.dataset.sig !== signature) {
        destination.dataset.sig = signature;
        destination.replaceChildren(new Option('选择 '+host.label+' 的项目 · 不会同步本机文件',''),
          ...projects.map(p=>new Option(p.title+' · '+p.workDir,p.workDir)));
      }
    }
    const add = byId('add-chat-context');
    add.dataset.nodeId = node.id;
    if (!add.firstElementChild) add.innerHTML=ICONS.plus;
    byId('open-commands').hidden=!isDirectTask(node) || !!node.handoffFrom || !!node.planId;

    for (const [element,html] of [[byId('ins-meta'),controls],[byId('task-inputs'),inputsHtml]]) {
      if (element.dataset.sig !== html) { element.innerHTML = html; element.dataset.sig = html; }
    }
    if (typeof renderQueueTray === 'function') renderQueueTray(page, node);
    composer.placeholder = node.orcaSessionId
      ? '随心输入，@ 引用文件，支持粘贴或拖入任意文件/图片…'
      : '写下任务指令，@ 引用文件，支持粘贴或拖入任意文件…';
    ui.access?.sync();
    syncBrowserDraft(page,node);
    renderSendControls(node,host,relay,missing || signedOut || Boolean(issue));
  }

  function renderSendControls(node,host,relay,missing) {
    const isSessionActive=queueNextMessage(node,relay);
    const carry=relay==='conversation';
    const send = byId('ins-send-btn');
    const steerBtn = byId('ins-steer-btn');
    const launchBusyBlock = !node.orcaSessionId && ui.busyNodes.has(node.id);
    send.dataset.blocked = String(!!node.sessionBlocked || !!missing || launchBusyBlock || !host.online || !!ui.snap.remoteUnavailable);
    steerBtn.dataset.available=String(isSessionActive && !carry && !node.sessionBlocked);
    const steerIssue=isSessionActive && !carry && isDirectTask(node) && directTurnIssue(node);
    const historical=node.sessionBlocked && historicalQueue(node);
    const label=historical ? '历史暂停' : node.sessionBlocked ? '派发已暂停' : launchBusyBlock ? '启动中' : isSessionActive ? '加入待发队列' :
      carry ? '接续对话' : relay ? '新会话接力' : node.orcaSessionId ? '发送' : node.handoffFrom?'发送并接力':'启动任务';
    send.title = historical ? '请先核对原会话的历史暂停' : node.sessionBlocked ? '请先核对会话并手动恢复派发' :
      isSessionActive && hasPausedBacklog(node) ? '队列已暂停 · Enter 加入队尾，核对后点「继续」恢复派发' :
      isSessionActive && carry ? '加入待发队列 · 轮到时用新配置接续对话' :
      steerIssue ? '加入待发队列 (Enter) · '+steerIssue :
      isSessionActive
      ? '加入待发队列 (Enter) · 当前轮结束后自动发送；按 ⌘Enter 或点「插队」立即插入当前轮'
      : label + ' · Enter 发送，Shift + Enter 换行';
    send.setAttribute('aria-label', label);
    const icon=launchBusyBlock?'spinner':isSessionActive?'stack':relay?'relay':'arrowUp';
    if (send.dataset.icon!==icon) { send.innerHTML=ICONS[icon]; send.dataset.icon=icon; }
    send.queueAction=isSessionActive && node.agent==='codex' && isDirectTask(node) && !node.sessionBlocked
      ? {label,title:send.title} : null;
    updateSendAvailability();
  }

  function bindInspectorResizer(handle,stage,drawer) {
    let pointer = null, width, bounds, frame, desiredWidth;
    function update(value) {
      const max = Math.max(320,Math.floor((bounds || stage.getBoundingClientRect()).width-260));
      const next = Math.max(320,Math.min(max,Math.round(value ?? drawer.getBoundingClientRect().width)));
      handle.setAttribute('aria-valuemin','320');
      handle.setAttribute('aria-valuemax',String(max));
      handle.setAttribute('aria-valuenow',String(next));
      handle.setAttribute('aria-valuetext',next+' 像素');
      if (value!=null) {
        width = next;
        document.documentElement.style.setProperty('--user-chat-width',next+'px');
      }
    }
    function commit(value) {
      savePersistedChatWidth(value);
      update();
      requestAnimationFrame(drawEdges);
    }
    handle.onpointerdown = e=>{
      if (e.button!==0 || mobileMedia.matches || pointer!==null) return;
      e.preventDefault();
      e.stopPropagation();
      handle.setPointerCapture(e.pointerId);
      pointer=e.pointerId;
      width=null;
      bounds=stage.getBoundingClientRect();
      stage.classList.add('resizing-chat');
    };
    handle.onpointermove = e=>{
      if (pointer!==e.pointerId) return;
      desiredWidth=bounds.right-e.clientX;
      if (!frame) frame=requestAnimationFrame(()=>{ frame=0; update(desiredWidth); });
    };
    handle.onpointerup = handle.onpointercancel = handle.onlostpointercapture = e=>{
      if (pointer!==e.pointerId) return;
      if (frame) { cancelAnimationFrame(frame); frame=0; update(desiredWidth); }
      pointer=bounds=null;
      stage.classList.remove('resizing-chat');
      if (width!=null) commit(width);
    };
    handle.ondblclick = ()=>commit(null);
    handle.onkeydown = e=>{
      if (mobileMedia.matches || !['ArrowLeft','ArrowRight','0','Home','Backspace'].includes(e.key)) return;
      e.preventDefault();
      e.stopPropagation();
      if (!e.key.startsWith('Arrow')) return commit(null);
      const step = e.shiftKey?64:24;
      update(drawer.getBoundingClientRect().width+(e.key==='ArrowLeft'?step:-step));
      commit(width);
    };
    update();
    if (typeof ResizeObserver!=='undefined') {
      const observer = new ResizeObserver(()=>{ if (!bounds) update(); });
      observer.observe(stage);
      observer.observe(drawer);
    }
  }
  bindInspectorResizer(byId('inspector-resizer'),byId('stage'),byId('inspector'));
