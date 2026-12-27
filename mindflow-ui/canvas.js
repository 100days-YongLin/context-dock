  function activePage() {
    if (!ui.snap || !Array.isArray(ui.snap.pages)) return null;
    return ui.snap.pages.find(p => p.id === ui.viewPageId) ||
      ui.snap.pages.find((p) => p.id === ui.snap.activePageId) || ui.snap.pages[0] || null;
  }

  function resolveSelectedNodeInPage(page) {
    if (!page || !Array.isArray(page.nodes) || page.nodes.length === 0) return null;
    return (
      (ui.inspectorOpen && page.nodes.find(n => n.id === ui.inspectorNodeId)) ||
      page.nodes.find((n) => n.id === ui.snap?.selectedNodeId) ||
      page.nodes.find((n) => n.id === page.selectedNodeId) ||
      page.nodes.find(n=>n.kind!=='resource')
    );
  }

  function findHostMeta(hostId) {
    const hosts = ui.snap?.catalog?.hosts || [];
    if (ui.snap?.nativeOnly && (!hostId || ['auto','local'].includes(hostId))) hostId=ui.snap.defaultWorker;
    if (!hostId || hostId === 'auto') return hosts.find(h => h.online) || hosts[0] || {label:'等待接入', online:false};
    return hosts.find(h => h.id === hostId) || {id:hostId, label:hostId, online:false};
  }

  function findModelMeta(agent, model) {
    if (isLegacyCodex({agent})) return {agent,model,cleanLabel:'历史会话'};
    const models = ui.snap?.catalog?.models || [];
    const key = `${agent || 'antigravity'}::${model || ''}`;
    const hit = models.find((m) => m.value === key);
    if (hit) return { ...hit, cleanLabel: stripLeadingEmoji(hit.label) };
    const fallbackLabel = model
      ? (agent === 'codex' && !String(model).toLowerCase().startsWith('codex') ? `Codex · ${model}` : model)
      : (agent === 'codex' ? 'Codex' : 'Antigravity') + ' · 原会话模型';
    return {
      value: key,
      agent: agent || 'antigravity',
      model: model || 'gemini-4-neon',
      cleanLabel: stripLeadingEmoji(fallbackLabel)
    };
  }

  /* ================= 顶部栏与飞书胶囊架渲染 ================= */
  function renderChrome() {
    if (!ui.snap) return;
    const curPage = activePage();

    renderProjectTabs(curPage);


    renderDeviceStatus();
  }

  function renderDeviceStatus() {
    byId('mobile-pair-btn').hidden=!clientLocal(ui.snap);
    ui.access?.sync();
    ui.syncQuota?.();
    const button=byId('hub-status-btn');
    const {label,count,retrying,online}=deviceSummary(ui.snap,ui.snap.hubConfig);
    const title='运行设备 · '+label+' · '+count;
    const html=`<span class="dot ${retrying?'working':online?'online':'offline'}"></span><span class="hide-mobile-text">${label} · </span><span>${retrying?'重连中':count}</span>`;
    if (button.dataset.status===html) return;
    button.dataset.status=html;
    button.title=button.ariaLabel=title;
    button.innerHTML=html;
  }

  /* ================= 思维导图工作流树构建与渲染 ================= */
  function computeTreeSignature(page) {
    if (!page) return 'empty';
    const selNode = resolveSelectedNodeInPage(page);
    return JSON.stringify({
      pageId: page.id,client:ui.client?.signature(page),projectHost:page.projectHost,unreadRoots:[...unreadRootIds(page.id)],
      sel: selNode?.id || '',
      busy: [...ui.busyNodes].filter(id=>page.nodes.some(n=>n.id===id)),
      expIn: [...ui.expandedInputs],
      expOut: [...ui.expandedOutputs],
      hosts: (ui.snap.catalog?.hosts || []).map((h) => `${h.id}:${h.online}:${h.label}`),
      nodes: (page.nodes || []).map((n) => ({
        id: n.id,up:n.upstreamIds,down:n.downstreamIds,source:n.url || n.filePath,server:n.resourceType==='server'?[n.sshTarget,n.deployPath,n.deviceId,n.transport,serverStatus(ui.snap,n)]:null,bytes:n.size,
        plan:n.planId && [findNodePlan(n)?.rev,findNodePlan(n)?.state,findNodePlan(n)?.attention],planId:n.planId,offset:n.offset,free:n.freePosition,anchor:n.anchorTaskId,
        sub:n.subagent,psId:n.planStepId,psSt:n.planStepState,
        bot:n.botId?botById(n.botId):null,
        q:n.messageQueue?.length ? canvasQueueSummary(n) : null,
        p: n.parentId,extra:n.extraParentIds,
        t: displayTaskTitle(n),
        synced:Boolean(n.content),alias:n.manualTitle,sessionHost:n.sessionHost,
        note:n.note, duty:n.duty || '',
        a: n.agent,runtime:n.runtime,
        m: n.model,
        h: n.host,
        la: n.launchedAgent,
        lm: n.launchedModel,
        lh: n.launchedHost,
        s: n.liveState, pause:[n.sessionBlocked,n.sessionBlockReason,ui.hasUnconfirmedSend?.(page,n)], error:n.lastError, failure:n.failureKey, question:[n.pendingQuestionKey,needsAnswer(n)],
        sid: n.orcaSessionId,
        login:!isDirectTask(n) && !n.orcaSessionId && ui.client?.login(n.host,n.agent+'::'+n.model),
        in: (n.inputs || []).map((i) => `${i.id}:${i.title}`),
        turn:ui.turnFiles?.size(page,n),
        out: cleanNodeOutputs(n.outputs).map((o) => `${o.id || ''}:${o.title}`)
      }))
    });
  }

  function isUserEditingInCanvas() {
    const act = document.activeElement;
    if (!act) return false;
    return Boolean(act.closest && act.closest('#trees-root') && !act.closest('.canvas-question') && (act.tagName === 'INPUT' || act.tagName === 'TEXTAREA'));
  }

  function renderWorkflowTrees(force = false) {
    const page = activePage();
    if (draggingTask || ui.linkPreview?.dragging) return;
    const container = document.getElementById('trees-root');
    if (pendingProject) return;
    syncWorkspace(page);
    if (!page) {
      container.innerHTML = '';
      return;
    }

    byId('first-task').hidden=ui.activeOverview || Boolean(page.nodes.length);
    if (ui.activeOverview) return renderOverview(container,force);
    const sig = computeTreeSignature(page);
    if (!force && (sig === ui.lastTreeSig || isUserEditingInCanvas())) {
      return;
    }
    ui.lastTreeSig = sig;

    const restore=replaceQuestionTrees(container,taskTreeHtml(page,resolveSelectedNodeInPage(page)?.id || ''));
    bindNodeCardEvents(container,page,restore);
    requestAnimationFrame(drawEdges);
  }

  function taskTreeHtml(page,selectedId) {
    const nodes = page.nodes.filter(n=>n.kind!=='resource');
    const resources = resourceLayout(page);
    const byParent = new Map();
    const idSet = new Set(nodes.map((n) => n.id));
    for (const n of nodes) {
      const pid = n.parentId && idSet.has(n.parentId) ? n.parentId : '__root__';
      if (!byParent.has(pid)) byParent.set(pid, []);
      byParent.get(pid).push(n);
    }

    const relations=nodes.some(n=>n.extraParentIds?.length)?taskChildren(nodes):byParent;
    const roots = byParent.get('__root__') || [];
    // In a tree each child contributes once. Shared descendants still need per-root deduplication.
    const counts=relations===byParent ? new Map() : null;
    function countBelow(node) {
      let total=0;
      for (const child of byParent.get(node.id) || []) {
        if (selfNodeRunning(child,taskHost(child,page))) total++;
        total+=countBelow(child);
      }
      counts.set(node.id,total);
      return total;
    }
    if (counts) roots.forEach(countBelow);
    const unread=unreadRootIds(page.id);
    return roots.map((r) => renderBranchHtml(r, byParent, selectedId, resources.positions, page, unread.has(r.id), relations, counts)).join('') + resources.free + (ui.client?.cards(page) || '');
  }

  function shortNodeModel(node) {
    if (isDirectTask(node)) return directMeta(taskHost(node,activePage()),node.agent,node.model).cleanLabel;
    const agent = node.launchedAgent || node.agent || 'antigravity';
    const model = node.launchedModel || node.model || '';
    const meta = findModelMeta(agent, model);
    return String(meta.cleanLabel || model || agentLabel(agent)).replace(/^Codex\s*·\s*/i, '').trim();
  }

  function renderBranchHtml(node, byParent, selectedId, positions, page, unreadRoot=false, relations=byParent, counts) {
    const {upstream=[],downstream=[]} = positions.get(node.id) || {};
    const children = byParent.get(node.id) || [];
    const isSelected = selectedId === node.id;
    const isSubagent = Boolean(node.subagent || node.planStepId);
    const plan = findNodePlan(node);
    const host = taskHost(node,page);
    const hostLabel = stripLeadingEmoji(host.label);
    const device = /mini/i.test(host.id+' '+hostLabel) ? ICONS.mini : ICONS.laptop;
    const legacy=isLegacyCodex(node);
    const model = legacy?'Codex':shortNodeModel(node);
    const engine = legacy || (node.launchedAgent || node.agent)==='codex' ? 'codex' : 'ag';
    const {state,label,dot} = cardStatus(node,host,plan,page,relations,counts);
    const isWorking = executing(node,host,plan);
    const title=displayTaskTitle(node);
    const finished = unreadRoot && !isWorking && state==='done';
    const turn=ui.turnFiles?.size(page,node);
    const outputs=!legacy && node.outputs?.length ? cleanNodeOutputs(node.outputs).length : 0;
    const count=turn || outputs;
    const outputLabel=turn?'产出 · 本轮 '+turn:'产出 '+outputs;
    const signedOut=!legacy && !isDirectTask(node) && !node.orcaSessionId && ui.client?.login(node.host,node.agent+'::'+node.model)==='signed-out';
    const summary = node.note?.trim() || plan?.summary?.trim();
    const style = node.offset ? `transform:translate(${Number(node.offset.x)}px,${Number(node.offset.y)}px)` : '';
    const parents=taskParentIds(node);
    const isLinkSrc = ui.linkingFromId === node.id;
    return `<div class="tree-branch">
      ${upstream.length?'<div class="tree-upstreams">'+upstream.join('')+'</div>':''}
      <div class="wf-node ${finished ? 'is-finished' : ''} ${count?'has-outputs':''} ${isSelected ? 'selected' : ''} ${isSubagent ? 'subagent-node' : ''} ${isWorking ? 'working' : (state==='waiting-children' || state==='failed') ? state : ''} ${isLinkSrc ? 'linking-source' : ''}" id="wf-node-${esc(node.id)}"
        data-node-id="${esc(node.id)}" data-parent-id="${esc(node.parentId || '')}" style="${style}">
        ${isWorking?'<span class="beam-clip" aria-hidden="true"></span>':''}
        ${legacy?'':parents.length>1 ?
          `<button type="button" class="unlink-port shared-parents" data-action="task-parents" data-node-id="${esc(node.id)}" title="查看或断开上游任务" aria-label="查看 ${parents.length} 个上游任务">${parents.length}</button>` :
          node.parentId ? `<button type="button" class="unlink-port" data-action="unlink-parent" data-node-id="${esc(node.id)}" data-parent-id="${esc(node.parentId)}" title="断开与上级任务的连线" aria-label="断开连线">×</button>` : '<button type="button" class="in-port" title="拉线添加上游资料" aria-label="添加上游输入资料"></button>'}
        <button class="task-row" data-action="open-node-chat" data-node-id="${esc(node.id)}">
          ${finished?`<span class="finished-check" role="img" aria-label="新完成，点击查看">${ICONS.check}</span>`:''}
          <span class="row-head" data-title="${esc(title)}"><b class="card-title" title="${esc(title)}">${esc(title)}</b></span>
          ${summary?`<span class="row-summary" title="${esc(summary)}">${esc(summary)}</span>`:''}
          <span class="card-telemetry">
            <span class="tele-pill status ${state}">${finished?'✓ ':`<span class="dot ${dot}${isWorking?' run-orbit':''}"></span>`}${esc(label)}</span>
            <span class="tele-pill model ${engine}" title="${esc(model)}">${esc(model)}</span>
            <span class="tele-pill host">${device}${esc(hostLabel)}</span>
          </span>
        </button>
        ${count?`<button type="button" class="card-shortcut output-count" data-action="open-node-outputs" data-node-id="${esc(node.id)}"
          aria-label="${outputLabel}" title="查看${outputLabel}${turn && outputs?' · 历史 '+outputs:''}">${ICONS.file}${count}</button>`:''}
        ${signedOut?`<button type="button" class="card-shortcut login-warning" data-action="open-model-popover" data-node-id="${esc(node.id)}">模型未登录 · 切换模型 ${ICONS.chevDown}</button>`:''}
        <div class="card-hover-tools">
          ${legacy?`<button class="mini-tool danger" data-action="remove-node" data-node-id="${esc(node.id)}">移除</button>`:`
          ${node.orcaSessionId && !isDirectTask(node) ? `<button class="mini-tool row-copy-id" data-action="copy-orca-id" data-node-id="${esc(node.id)}" data-orca-sid="${esc(node.orcaSessionId)}" title="复制 Orca ID (orca_session_id:${esc(node.orcaSessionId.slice(0, 8))}…)" aria-label="复制 ${esc(title)} 的 Orca ID">${ICONS.copy}</button>` : ''}
          <button class="mini-tool row-edit" data-action="edit-task" data-node-id="${esc(node.id)}" title="编辑任务" aria-label="编辑任务 ${esc(title)}">${ICONS.pencil}</button>
          <button class="mini-tool new-child" data-action="spawn-child-branch" data-node-id="${esc(node.id)}" title="新建子任务，继承当前已有产出" aria-label="新建子任务">${ICONS.plus}</button>`}
        </div>
        ${legacy?'':`<button type="button" class="link-port" data-node-id="${esc(node.id)}" title="拖到任务卡或点击后选择任务，添加上游并保留已有连线" aria-label="从 ${esc(title)} 手动连线"></button>`}
      </div>
        ${children.length || downstream.length ? `
          <div class="tree-children">
            ${children.map((ch) => renderBranchHtml(ch, byParent, selectedId, positions, page, false, relations, counts)).join('')}
            ${downstream.join('')}
          </div>
        ` : ''}
      </div>
    `;
  }

  function highlightSelectedNodeDomOnly(nodeId) {
    if (!ui.snap) return;
    ui.snap.selectedNodeId = nodeId;
    const page = activePage();
    if (page) {
      const selected=page.selectedNodeId;
      page.selectedNodeId=nodeId;
      if (!pendingNodeCreates.has(nodeId)) persistNodeSelection(page,nodeId,selected);
    }
    document.querySelectorAll('.wf-node').forEach((el) => {
      el.classList.toggle('selected', el.dataset.nodeId === nodeId &&
        (!ui.activeOverview || el.closest('.overview-partition')?.dataset.pageId===page?.id));
    });
    drawEdges();
    if (typeof savePersistedNavState === 'function') savePersistedNavState();
  }

  // One writer per connection and page. A later click replaces the waiting
  // selection, never the inspector or the snapshot with an older receipt.
  const nodeSelections=new Map(), unsavedSelections=new WeakSet();
  function persistNodeSelection(page,nodeId,selected) {
    const pageId=page.id;
    const scope=()=>JSON.stringify([ui.snap?.hubMode,ui.snap?.hubConfig?.hubUrl,ui.snap?.hubConfig?.workerId,pageId]);
    const key=scope(), pending=nodeSelections.get(key);
    if (pending) { pending.latest=nodeId; return; }
    if (selected===nodeId && !unsavedSelections.has(page)) return;
    const write={latest:nodeId};
    nodeSelections.set(key,write);
    // Start the foreground history request before the selection write.
    queueMicrotask(async()=>{
      try {
        while (key===scope() && !ui.hubDisconnected && !ui.snap?.remoteUnavailable) {
          const target=write.latest;
          const current=ui.snap.pages.find(p=>p.id===pageId);
          if (!current?.nodes.some(n=>n.id===target)) return;
          try {
            await callHub('mindflow.mutate',{op:'selectNode',pageId,nodeId:target});
            unsavedSelections.delete(current);
          } catch {
            unsavedSelections.add(current);
          }
          if (write.latest===target) return;
        }
      } finally { nodeSelections.delete(key); }
    });
  }

  function cancelLinkMode() {
    if (!ui.linkingFromId && !ui.linkPreview) return;
    ui.linkingFromId = '';
    ui.linkingInput=false;
    ui.linkPreview = null;
    document.body.classList.remove('linking-mode','link-targeting');
    document.querySelectorAll('.wf-node.linking-source,.wf-node.link-target').forEach((el) => {
      el.classList.remove('linking-source', 'link-target');
    });
    const page = activePage();
    if (page && typeof syncWorkspace === 'function') syncWorkspace(page);
    queueLinkPreview();
  }

  async function finishManualLink(parentId, childId, targetPageId,input=ui.linkingInput) {
    const page = activePage();
    cancelLinkMode();
    if (!page || !parentId || !childId || parentId === childId) return;
    const child = page.nodes.find((n) => n.id === childId);
    const parent = page.nodes.find((n) => n.id === parentId);
    if (!child || !parent || (targetPageId && targetPageId!==page.id)) return showToast('请连接同一子项目内的节点');
    if (isLegacyCodex(child) || isLegacyCodex(parent)) return showToast('旧节点仅可查看历史或移除');
    if (parent.resourceType==='feishu-bot' && child.kind!=='resource') return changeResourceLink(child,parent,'downstream');
    if (child.resourceType==='feishu-bot' && parent.kind!=='resource') {
      if (!input) return changeResourceLink(parent,child,'downstream');
      if (botById(child.botId)?.mode!=='app') return showToast('Webhook 仅支持下游通知，请使用飞书应用机器人。');
      return publishFeishu(page,parent);
    }
    if (input) {
      if (child.kind!=='resource') return showToast('请从输入端点连接资料卡');
      return changeResourceLink(parent,child,'upstream');
    }
    if (parent.kind==='resource') return changeResourceLink(child,parent,'upstream');
    if (child.kind==='resource') return changeResourceLink(parent,child,'downstream');
    await editTaskLink('addParent',page.id,childId,parentId);
  }

  async function unlinkNodeParent(nodeId,pageId,parentId) {
    await editTaskLink('removeParent',pageId,nodeId,parentId);
  }

  // Serialize edge mutations so two fast drops cannot apply snapshots out of order.
  let linkTail=Promise.resolve();
  function editTaskLink(op,pageId,nodeId,parentId) {
    const result=linkTail.then(async()=>{
      const page=ui.snap.pages.find(p=>p.id===pageId);
      const nodes=new Map(page?.nodes.map(n=>[n.id,n]));
      const child=nodes.get(nodeId), parent=nodes.get(parentId);
      if (!parent || !child || parent===child || child.kind==='resource' || parent.kind==='resource') return;
      const parents=taskParentIds(child);
      const add=op==='addParent';
      if (parents.includes(parentId)===add) return showToast(add?'这两个任务已连接':'这条连线已断开');
      if (add) {
        const stack=[parentId], seen=new Set();
        while (stack.length) {
          const id=stack.pop();
          if (id===nodeId) return showToast('这条连线会形成循环，请选择其他任务');
          if (seen.has(id) || !nodes.has(id)) continue;
          seen.add(id);
          stack.push(...taskParentIds(nodes.get(id)));
        }
      }
      ui.snap=await callHub('mindflow.mutate',{op,pageId,nodeId,parentId});
      renderAll(true);
      showToast(add && parents.length?'已添加上游，共用原对话，普通任务按顺序排队':
        `${add?'已连接':'已断开'}「${parent.title}」→「${child.title}」`);
    });
    linkTail=result.catch(()=>{});
    return result;
  }

  function openTaskParents(anchor,pageId,nodeId) {
    const page=ui.snap.pages.find(p=>p.id===pageId);
    const nodes=new Map(page?.nodes.map(n=>[n.id,n]));
    const child=nodes.get(nodeId);
    if (!child) return;
    const rows=taskParentIds(child).map((id,index)=>{
      const parent=nodes.get(id);
      if (!parent) return '';
      const label=(index+1)+' · '+parent.title;
      return `<div class="parent-link-row">
        <button class="pop-item" data-action="visit-parent" data-page-id="${esc(pageId)}" data-node-id="${esc(id)}">
          <span>${esc(label)}</span>${!index?'<small>主线</small>':''}</button>
        <button class="pop-item" data-action="unlink-parent" data-page-id="${esc(pageId)}" data-node-id="${esc(nodeId)}"
          data-parent-id="${esc(id)}" aria-label="断开 ${esc(label)}">断开</button></div>`;
    });
    openPopMenuAt(anchor,'task-parents:'+pageId+':'+nodeId,
      '<div class="pop-group-label">上游任务 · 共用一个对话</div>'+rows.join(''));
  }

  function bindLinkPort(card, nodeId) {
    for (const port of card.querySelectorAll('.link-port,.in-port')) bindPort(card,nodeId,port);
  }

  function bindPort(card,nodeId,port) {
    const input=port.classList.contains('in-port');
    port.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.stopPropagation();
      e.preventDefault();
      if (ui.linkingFromId === nodeId && !ui.linkPreview?.dragging) {
        cancelLinkMode();
        return;
      }
      cancelLinkMode();
      if (ui.activeOverview) useOverviewOwner(card.closest(".overview-partition").dataset.pageId);
      const startX = e.clientX;
      const startY = e.clientY;
      let dragged = false;
      startLinkPreview(card,input);
      ui.linkingInput=input;
      ui.linkingFromId = nodeId;
      ui.linkPreview = { fromId: nodeId, clientX: startX, clientY: startY, dragging: true };
      card.classList.add('linking-source');
      document.body.classList.add('linking-mode');

      const onMove = (mv) => {
        if (mv.pointerId !== e.pointerId) return;
        if (!dragged && Math.hypot(mv.clientX - startX, mv.clientY - startY) >= 5) {
          dragged = true;
        }
        ui.linkPreview = { fromId: nodeId, clientX: mv.clientX, clientY: mv.clientY, dragging: true };
        queueLinkPreview();
      };

      const onUp = (up) => {
        if (up.pointerId !== e.pointerId) return;
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
        if (ui.linkingFromId!==nodeId) return;
        if (up.type === 'pointercancel') {
          cancelLinkMode();
          return;
        }
        if (dragged) {
          const swallow=ev=>{ev.preventDefault();ev.stopImmediatePropagation();};
          document.addEventListener('click',swallow,{capture:true,once:true});
          setTimeout(()=>document.removeEventListener('click',swallow,true),0);
          const hit = document.elementFromPoint(up.clientX, up.clientY)?.closest('.wf-node');
          const targetId = hit?.dataset?.nodeId || '';
          cancelLinkMode();
          if (targetId && targetId !== nodeId) {
            void runUiTask(() => finishManualLink(nodeId, targetId, hit.closest('.overview-partition')?.dataset.pageId,input));
          } else if (!targetId) {
            const src = activePage()?.nodes.find(n=>n.id===nodeId);
            openDownstreamAt(src,document.elementFromPoint(up.clientX,up.clientY),up,input);
          }
          return;
        }
        // 单击锚点：进入点击目标卡片连线模式
        document.body.classList.add('link-targeting');
        ui.linkPreview = { fromId: nodeId, clientX: up.clientX, clientY: up.clientY, dragging: false };
        queueLinkPreview();
      };

      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    });
  }

  document.addEventListener('pointermove', (mv) => {
    if (!ui.linkingFromId || ui.linkPreview?.dragging) return;
    ui.linkPreview = { fromId: ui.linkingFromId, clientX: mv.clientX, clientY: mv.clientY, dragging: false };
    queueLinkPreview();
  });

  function bindNodeCardEvents(container, page, restore) {
    const nodes=new Map(page.nodes.map(n=>[n.id,n]));
    container.querySelectorAll('.wf-node').forEach((card) => {
      if (card.dataset.clientCard!==undefined) return;
      const nodeId = card.dataset.nodeId;
      restore(card,page,nodes.get(nodeId));
      if (!ui.activeOverview) { if (!isLegacyCodex(nodes.get(nodeId))) bindMove(card,page,nodes.get(nodeId)); }
      else card.addEventListener('click',ev=>{
        if (!ui.linkingFromId && !ev.target.closest('a,.unlink-port,[data-action=remove-resource]')) useOverviewOwner(page.id,{
          keepInspector:!card.classList.contains('resource-node') && !ev.target.closest('.card-hover-tools,.link-port')
        });
      },true);
      if (isLegacyCodex(nodes.get(nodeId))) {
        card.addEventListener('drop',ev=>{
          ev.preventDefault();
          ev.stopPropagation();
          document.body.classList.remove('dragging-context');
          byId('stage').classList.remove('dropping-resource');
          showToast('旧节点仅可查看历史或移除');
        });
        return;
      }
      bindLinkPort(card,nodeId);
      if (card.classList.contains('resource-node')) return;
      card.addEventListener('dragover', (ev) => {
        ev.preventDefault();
        card.classList.add('drop-hover');
      });
      card.addEventListener('dragleave', () => {
        card.classList.remove('drop-hover');
      });
      card.addEventListener('drop', (ev) => {
        ev.preventDefault();
        card.classList.remove('drop-hover');
        document.body.classList.remove('dragging-context');
        const raw = ev.dataTransfer.getData('application/x-mindflow-ctx');
        if (!raw) return;
        runUiTask(async () => {
          const item = JSON.parse(raw);
          ui.snap = await callHub('mindflow.mutate', {
            op: 'attachInput',
            pageId: page.id,
            nodeId,
            item
          });
          showToast(`已挂载「${item.title}」`);
          renderAll(true);
        });
      });
    });

  }

  function bindOutputs(page) {
    byId('task-details').querySelectorAll('.out-pill').forEach((pill) => {
      pill.addEventListener('dragstart', (ev) => {
        const node = page.nodes.find((n) => n.id === pill.dataset.nodeId);
        const out = cleanNodeOutputs(node?.outputs)[Number(pill.dataset.outIdx)];
        if (!out) return;
        document.body.classList.add('dragging-context');
        ev.dataTransfer.setData('application/x-mindflow-ctx', JSON.stringify({
          kind: 'output',
          title: out.title,
          filePath: out.filePath || '',
          content: out.summary || ''
        }));
      });
      pill.addEventListener('dragend', () => {
        document.body.classList.remove('dragging-context');
      });
    });
  }

  /* ================= 无边框胶囊浮层菜单（支持二次点击 Toggle 关闭 + 捕获阶段全局关闭） ================= */
  let menuAnchor=null;
  byId('pop-menu').addEventListener('keydown',e=>{
    const items=[...e.currentTarget.querySelectorAll('button:enabled')];
    const index=items.indexOf(e.target);
    if(e.key==='Tab')return closePopMenu();
    if(!items.length||!['ArrowDown','ArrowUp','Home','End'].includes(e.key))return;
    e.preventDefault();
    const next=e.key==='Home'?0:e.key==='End'?items.length-1:(index+(e.key==='ArrowDown'?1:-1)+items.length)%items.length;
    items[next].focus();
  });
  function openPopMenuAt(anchorEl, menuKey, html, point) {
    if (typeof closeNotifPopover === 'function') closeNotifPopover();
    const menu = document.getElementById('pop-menu');
    if (!point && ui.menuOpen && ui.menuKey === menuKey) {
      closePopMenu();
      return;
    }
    menuAnchor=anchorEl;
    menu.innerHTML = html || '<div class="pop-group-label">当前设备暂无可用模型</div>';
    menu.classList.add('open');
    menu.showPopover?.();
    ui.menuOpen = true;
    ui.menuKey = menuKey;

    const rect = point || anchorEl.getBoundingClientRect();
    const available=point ? window.innerHeight-16 : Math.max(rect.top,window.innerHeight-rect.bottom)-18;
    menu.style.maxHeight = Math.min(340,available)+'px';
    const mw = menu.offsetWidth;
    let left = rect.left;
    if (left + mw > window.innerWidth - 10) left = window.innerWidth - mw - 10;
    let top = rect.bottom + 6;
    if (top + menu.offsetHeight > window.innerHeight - 8) top = Math.max(8, rect.top - menu.offsetHeight - 6);

    menu.style.left = `${Math.max(10, Math.round(left))}px`;
    menu.style.top = `${Math.round(Math.min(top,window.innerHeight-menu.offsetHeight-8))}px`;
    (menu.querySelector('.active:enabled')||menu.querySelector('button:enabled'))?.focus({preventScroll:true});
  }

  function closePopMenu() {
    const menu = document.getElementById('pop-menu');
    if (menu.classList.contains('open')) {
      const restore=menu.contains(document.activeElement);
      menu.hidePopover?.();
      menu.classList.remove('open');
      if(restore)menuAnchor?.focus({preventScroll:true});
      menuAnchor=null;
      ui.menuOpen = false;
      ui.menuKey = '';
      renderWorkflowTrees(false);
    }
  }

  // 捕获阶段监听 pointerdown：即使节点内子元素调了 stopPropagation 也能立即关闭悬空菜单
  document.addEventListener('pointerdown', (e) => {
    if (ui.notifOpen && !e.target.closest('#notif-popover') && !e.target.closest('#notif-btn')) {
      closeNotifPopover();
    }
    if (!ui.menuOpen) return;
    if (e.target.closest('#pop-menu')) return;
    const pillTrigger = e.target.closest('[data-action="open-resource-unlink-menu"], [data-action="open-effort-popover"], [data-action="open-model-popover"], [data-action="open-host-popover"]');
    if (pillTrigger) return;
    closePopMenu();
  }, { capture: true });

  document.addEventListener('keydown', (e) => {
    if (e.defaultPrevented || e.isComposing || e.keyCode===229 || document.querySelector('dialog[open]')) return;
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k' && ui.snap) { e.preventDefault(); browseTasks(); return; }
    if (e.key === 'Escape') {
      if (!dropCreate.hidden) closeDropCreate();
      else if (ui.linkingFromId) cancelLinkMode();
      else if (ui.notifOpen) closeNotifPopover();
      else if (ui.menuOpen) closePopMenu();
      else if (document.getElementById('feishu-inline-form').classList.contains('open')) toggleFeishuForm(false);
      else if (ui.inspectorOpen) closeInspector();
    }
  });

  const effortLabels={minimal:'Minimal',low:'Low',medium:'Medium',high:'High',xhigh:'XHigh',max:'Max'};
  function effortRelay(node) {
    return node.effort && node.effort!==(node.launchedEffort || findModelMeta(node.agent,node.model).defaultEffort || '');
  }

  function openEffortPopover(anchor,nodeId) {
    const node=activePage()?.nodes.find(n=>n.id===nodeId);
    if (!node || isLegacyCodex(node)) return;
    const active=composerEngine(node);
    const host=nativePending(node)?findHostMeta(node.executionWorkerId):taskHost(node,activePage());
    const model=isDirectTask(node) || nativePending(node)?directMeta(host,active.agent,active.model):findModelMeta(node.agent,node.model);
    const {levels:values,defaultEffort}=taskEffortOptions(model);
    const current=active.effort || defaultEffort || (model.direct?'':'medium');
    const tips={minimal:'最少推理',low:'快速响应',medium:'均衡推理',high:'深度思考',xhigh:'超高推演',max:'极限推理'};
    const stale=model.direct && active.effort && !values.includes(active.effort);
    const rows=(stale?['',...values]:values).map(value=>{
      return `<button class="pop-item ${value===current?'active':''}" data-action="pick-node-effort" data-node-id="${esc(nodeId)}" data-effort="${esc(value)}">
        <span>${esc(value?effortName(value):'跟随模型')}${Object.hasOwn(tips,value)?' · '+tips[value]:''}${defaultEffort===value?' <small>默认</small>':''}</span>
        ${value===current?ICONS.check:''}</button>`;
    }).join('');
    const hint=model.direct && persistentHint(host,active.agent,model);
    const refresh=model.direct?`<button class="pop-item" data-action="refresh-models" data-host="${esc(host.id)}" data-node-id="${esc(nodeId)}">刷新直连模型</button>`:'';
    openPopMenuAt(anchor,'effort:'+nodeId,'<div class="pop-group-label">思考强度 · '+esc(model.cleanLabel)+'</div>'+
      (hint?'<div class="direct-login-hint">'+esc(hint)+'</div>':'')+rows+refresh);
    const button=byId('pop-menu').querySelector('[data-action=refresh-models]');
    if (button && ui.menuOpen) watchDirectCatalog(button,()=>[findHostMeta(host.id)],()=>reopenModelMenu(nodeId));
    if (ui.snap.nativeOnly && node.orcaSessionId) byId('pop-menu').engineBinding=engineBinding(activePage(),node);
  }

  function openModelPopover(anchorEl, nodeId) {
    const page = activePage();
    const node = page?.nodes?.find((n) => n.id === nodeId);
    if (!node || isLegacyCodex(node)) return;
    const host=isDirectTask(node) && !nativePending(node)?taskHost(node,page):findHostMeta(relayTargetHost(node));
    const {id:hostId,modelKeys:keys}=host;
    const direct=directMenu(host,node);
    function openPicker(html) {
      openPopMenuAt(anchorEl,'model:'+nodeId,html);
      if (ui.snap.nativeOnly && node.orcaSessionId) byId('pop-menu').engineBinding=engineBinding(page,node);
      const refresh=byId('pop-menu').querySelector('[data-action=refresh-models]');
      if (refresh && ui.menuOpen) watchDirectCatalog(refresh,()=>[findHostMeta(hostId)],()=>reopenModelMenu(nodeId));
    }
    if (nativePending(node) || isDirectTask(node) && (node.orcaSessionId || node.handoffFrom)) return openPicker(direct);
    const models = (host.orcaAvailable===false?[]:ui.snap?.catalog?.models || []).filter(m=>!keys?.length || keys.includes(m.value)).map(m=>{
      const [agent,model]=(m.value||'').split('::');
      return {...m,agent:m.agent||agent,model:m.model??model};
    });
    const curVal = `${node.agent || 'antigravity'}::${node.model || ''}`;

    const agModels = models.filter((m) => m.agent === 'antigravity');
    const cxModels = models.filter((m) => m.agent === 'codex');

    const renderGroup = (title, list, icon) => list.length === 0 ? '' : `
      <div class="pop-group-label">${esc(title)}</div>
      ${list.map((m) => {
        const active = !isDirectTask(node) && m.value === curVal;
        const login=!node.orcaSessionId && ui.client?.login(hostId,m.value);
        return `
          <button class="pop-item ${active ? 'active' : ''}"
                  data-action="pick-node-model"
                  data-node-id="${esc(nodeId)}"
                  data-agent="${esc(m.agent)}"
                  data-model="${esc(m.model)}">
            <span class="pop-item-left">${icon}<span>${esc(stripLeadingEmoji(m.label))}${login && login!=='unknown'?' · '+clientLogin(login):''}</span></span>
            ${active ? ICONS.check : ''}
          </button>
        `;
      }).join('')}
    `;

    openPicker(direct + renderGroup('Antigravity · Gemini & Claude', agModels, ICONS.spark) +
      (agModels.length && cxModels.length ? '<div class="pop-divider"></div>' : '') +
      renderGroup('Codex · OpenAI', cxModels, ICONS.bolt)
    );
  }

  function openHostPopover(anchorEl, nodeId) {
    const page = activePage();
    const node = page?.nodes?.find((n) => n.id === nodeId);
    if (node?.handoffFrom) return showToast('接力已指定接收设备，换设备请重新创建接力。');
    if (!node || isLegacyCodex(node)) return;
    const hosts = ui.snap?.catalog?.hosts || [];

    const itemsHtml = hosts.map((h) => {
      const active = h.id === relayTargetHost(node);
      const online = h.online !== false && h.kind !== 'placeholder';
      const unsupported=ui.snap.nativeOnly && node.orcaSessionId ? nativeSwitchIssue(node) :
        isDirectTask(node) && online && directIssue(node,h);
      return `
        <button class="pop-item ${active ? 'active' : ''}"
                data-action="pick-node-host" ${online && !unsupported ? '' : 'disabled'}
                data-node-id="${esc(nodeId)}"
                data-host-id="${esc(h.id)}">
          <span class="pop-item-left">
            <span class="dot ${online ? 'online' : 'offline'}"></span>
            <span>${esc(stripLeadingEmoji(h.label))}</span>
          </span>
          <span class="pop-item-sub">${!online?'离线':unsupported?esc(unsupported):'在线'}</span>
        </button>
      `;
    }).join('');

    openPopMenuAt(
      anchorEl,
      `host:${nodeId}`,
      `<div class="pop-group-label">运行设备</div>
       ${itemsHtml}
       <div class="pop-divider"></div>
       <button class="pop-item" data-action="open-hub-modal">
         <span class="pop-item-left">${ICONS.server}<span>管理设备…</span></span>
       </button>`
    );
  }

  /* ================= 核心业务交互动作 ================= */
  async function removePage(pageId) {
    closePopMenu();
    ui.snap = await callHub('mindflow.mutate', { op: 'removePage', pageId });
    const cur = activePage();
    if (ui.inspectorOpen && (!cur || !cur.nodes.some((n) => n.id === ui.inspectorNodeId))) {
      closeInspector();
    }
    renderAll(true);
  }

  const addRootTask = () => spawnChildBranch(null);

  // Keep unacknowledged nodes and field edits visible across polling and SSE snapshots.
  const pendingNodeCreates = new Map();
  const pendingNodeEdits = new Map();
  function overlayPendingNodes() {
    for (const page of ui.snap.pages || []) {
      for (const [id,entry] of pendingNodeCreates) {
        if (entry.pageId===page.id && !page.nodes.some(n=>n.id===id)) page.nodes.push(entry.node);
      }
      for (const entry of pendingNodeEdits.values()) {
        if (entry.pageId!==page.id) continue;
        const node=page.nodes.find(n=>n.id===entry.id);
        if (node) for (const patch of entry.patches) Object.assign(node,patch);
      }
    }
  }

  function updateTaskOptimistically(page,id,patch,{modelPick=false}={}) {
    const node=page?.nodes.find(n=>n.id===id);
    if (isLegacyCodex(node) || isLegacyCodex(patch)) return;
    if (!node) return showToast('任务已移除');
    if ('model' in patch || 'effort' in patch) clearModelNotice();
    const picked=modelPick && modelChangeTarget(page,node,patch);
    const entry=pendingNodeEdits.get(id) || {id,pageId:page.id,base:{...node},patches:[],tail:pendingNodeCreates.get(id)?.promise};
    const before=entry.tail;
    entry.patches.push(patch);
    pendingNodeEdits.set(id,entry);
    Object.assign(node,patch);
    renderAll(true);
    entry.tail=(async()=>{
      try {
        if (before) await before;
        const result=await requestHub('mindflow.mutate',{op:'updateNode',pageId:page.id,nodeId:id,...patch});
        const saved=result.pages.find(p=>p.id===page.id)?.nodes.find(n=>n.id===id);
        if (patch.runtime==='direct' && !confirmedDirectSelection(saved,patch))
          throw Error('设备未确认直连配置，已保留原设置');
        if (picked && entry.patches.length===1) confirmModelNotice(page,saved,picked);
        if (saved && 'model' in patch) {
          const current=ui.snap.pages.find(p=>p.id===page.id)?.nodes.find(n=>n.id===id);
          if (current) current.launchOptions=saved.launchOptions;
        }
        for (const key of Object.keys(patch)) entry.base[key]=saved ? saved[key] : patch[key];
      } catch (err) {
        showToast(err.message);
        throw err;
      } finally {
        entry.patches.shift();
        if (!entry.patches.length) pendingNodeEdits.delete(id);
        const current=ui.snap.pages.find(p=>p.id===page.id)?.nodes.find(n=>n.id===id);
        if (current) for (const key of Object.keys(patch)) current[key]=entry.base[key];
        renderAll(true);
      }
    })();
    // The UI already reports this error. Dependent sends still await the rejecting promise.
    entry.tail.catch(()=>{});
  }

  async function removeNode(nodeId) {
    const page = activePage();
    if (!page) return;
    const node = page.nodes.find((n) => n.id === nodeId);
    const hasChildren = page.nodes.some(n=>taskParentIds(n).includes(nodeId));
    if (!node || !await askAction('移除「'+node.title+'」？',
      (hasChildren?'将移除此任务和失去全部上游的子任务。仍有其他上游的共享任务及其分支会保留。':'这项任务会从 MindFlow 移除。')+
        (node.planId || hasChildren?'关联派活将停止后续派发，已启动的 Orca 会话保留。':''),
      '移除任务',true)) return;
    closePopMenu();
    ui.snap = await callHub('mindflow.mutate', {
      op: 'deleteNode',
      pageId: page.id,
      nodeId
    });
    const nextPage = activePage();
    if (ui.inspectorOpen && (!nextPage || !nextPage.nodes.some((n) => n.id === ui.inspectorNodeId))) {
      closeInspector();
    }
    renderAll(true);
  }

  async function quickMountShelfItem(item, target) {
    const page = activePage();
    if (!item || !page) return;
    const targetNode = target;
    if (isLegacyCodex(targetNode)) return showToast('旧节点仅可查看历史或移除');
    if (!targetNode) {
      showToast('当前页面暂无可挂载节点');
      return;
    }
    ui.snap = await callHub('mindflow.mutate', {
      op: 'attachInput',
      pageId: page.id,
      nodeId: targetNode.id,
      item: {
        kind: item.kind,
        title: item.title,
        url: item.url || '',
        filePath: item.filePath || '',
        content: item.content || '',
        sourceKey: item.key
      }
    });
    showToast(`已挂载至「${targetNode.title}」`);
    renderAll(true);
  }
