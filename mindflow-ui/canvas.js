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
    if (!hostId || hostId === 'auto') return hosts.find(h => h.online) || hosts[0] || {label:'等待接入', online:false};
    return hosts.find(h => h.id === hostId) || {id:hostId, label:hostId, online:false};
  }

  function findModelMeta(agent, model) {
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

    // 3. Ubuntu Hub 与在线算力机状态胶囊
    const hubBtn = document.getElementById('hub-status-btn');
    const hosts = ui.snap.catalog?.hosts || [];
    const onlineCount = hosts.filter((h) => h.online !== false && h.kind !== 'placeholder').length;
    const mode = ui.snap.hubMode || 'local';
    const hubCfg = ui.snap.hubConfig || {};
    if (mode === 'standalone') {
      hubBtn.innerHTML = `<span class="dot ${onlineCount > 0 ? 'online' : 'offline'}"></span><span class="hide-mobile-text">Ubuntu Hub · </span><span>${onlineCount}台</span>`;
    } else if (mode === 'remote-bridged' || (hubCfg.enabled && hubCfg.hubUrl)) {
      const ok = hubCfg.connected !== false && !hubCfg.lastError;
      hubBtn.innerHTML = `<span class="dot ${ok ? 'online' : 'working'}"></span><span class="hide-mobile-text">${ok ? 'Ubuntu Hub · ' : ''}</span><span>${ok ? `${onlineCount}台` : '重连中'}</span>`;
    } else {
      hubBtn.innerHTML = `<span class="dot online"></span>${ICONS.server}<span class="hide-mobile-text">本地直连</span>`;
    }

  }

  /* ================= 思维导图工作流树构建与渲染 ================= */
  function computeTreeSignature(page) {
    if (!page) return 'empty';
    const selNode = resolveSelectedNodeInPage(page);
    return JSON.stringify({
      pageId: page.id,projectHost:page.projectHost,
      sel: selNode?.id || '',
      busy: [...ui.busyNodes],
      expIn: [...ui.expandedInputs],
      expOut: [...ui.expandedOutputs],
      hosts: (ui.snap.catalog?.hosts || []).map((h) => `${h.id}:${h.online}:${h.label}`),
      nodes: (page.nodes || []).map((n) => ({
        id: n.id,up:n.upstreamIds,down:n.downstreamIds,source:n.url || n.filePath,bytes:n.size,
        plan:findNodePlan(n)?.rev,planId:n.planId,offset:n.offset,
        sub:n.subagent,psId:n.planStepId,psSt:n.planStepState,
        q:(n.messageQueue || []).length,
        p: n.parentId,
        t: n.title,
        synced:Boolean(n.content),alias:n.manualTitle,sessionHost:n.sessionHost,
        note:n.note,
        a: n.agent,
        m: n.model,
        h: n.host,
        la: n.launchedAgent,
        lm: n.launchedModel,
        lh: n.launchedHost,
        s: n.liveState, question:n.pendingQuestionKey,
        sid: n.orcaSessionId,
        in: (n.inputs || []).map((i) => `${i.id}:${i.title}`),
        out: cleanNodeOutputs(n.outputs).map((o) => `${o.id || ''}:${o.title}`)
      }))
    });
  }

  function isUserEditingInCanvas() {
    const act = document.activeElement;
    if (!act) return false;
    return Boolean(act.closest && act.closest('#trees-root') && (act.tagName === 'INPUT' || act.tagName === 'TEXTAREA'));
  }

  function renderWorkflowTrees(force = false) {
    const page = activePage();
    if (draggingTask) return;
    const container = document.getElementById('trees-root');
    if (pendingProject) return;
    syncWorkspace(page);
    if (!page) {
      container.innerHTML = '';
      return;
    }

    const sig = computeTreeSignature(page);
    if (!force && (sig === ui.lastTreeSig || isUserEditingInCanvas() || ui.menuOpen)) {
      requestAnimationFrame(drawEdges);
      return;
    }
    ui.lastTreeSig = sig;

    const selectedNode = resolveSelectedNodeInPage(page);
    const selectedId = selectedNode?.id || '';

    const nodes = page.nodes.filter(n=>n.kind!=='resource');
    const resources = resourceLayout(page);
    const byParent = new Map();
    const idSet = new Set(nodes.map((n) => n.id));
    for (const n of nodes) {
      const pid = n.parentId && idSet.has(n.parentId) ? n.parentId : '__root__';
      if (!byParent.has(pid)) byParent.set(pid, []);
      byParent.get(pid).push(n);
    }

    const roots = byParent.get('__root__') || [];
    container.innerHTML = roots.map((r) => renderBranchHtml(r, byParent, selectedId, resources.positions, page)).join('') + resources.free;
    bindNodeCardEvents(container, page);
    requestAnimationFrame(drawEdges);
  }

  function shortNodeModel(node) {
    const agent = node.launchedAgent || node.agent || 'antigravity';
    const model = node.launchedModel || node.model || '';
    const meta = findModelMeta(agent, model);
    return String(meta.cleanLabel || model || agentLabel(agent)).replace(/^Codex\s*·\s*/i, '').trim();
  }

  function renderBranchHtml(node, byParent, selectedId, positions, page) {
    const {upstream=[],downstream=[]} = positions.get(node.id) || {};
    const children = byParent.get(node.id) || [];
    const isSelected = selectedId === node.id;
    const isSubagent = Boolean(node.subagent || node.planStepId);
    const plan = findNodePlan(node);
    const host = taskHost(node,page);
    const hostLabel = stripLeadingEmoji(host.label);
    const device = /mini/i.test(host.id+' '+hostLabel) ? ICONS.mini : ICONS.laptop;
    const model = shortNodeModel(node);
    const engine = (node.launchedAgent || node.agent)==='codex' ? 'codex' : 'ag';
    const {state,label,dot} = cardStatus(node,host,plan,page,byParent);
    const isWorking = state==='working';
    const summary = node.note?.trim() || plan?.summary?.trim();
    const style = node.offset ? `transform:translate(${Number(node.offset.x)}px,${Number(node.offset.y)}px)` : '';
    const isLinkSrc = ui.linkingFromId === node.id;
    return `<div class="tree-branch">
      ${upstream.length?'<div class="tree-upstreams">'+upstream.join('')+'</div>':''}
      <div class="wf-node ${isSelected ? 'selected' : ''} ${isSubagent ? 'subagent-node' : ''} ${isWorking || state==='waiting-children' ? state : ''} ${isLinkSrc ? 'linking-source' : ''}" id="wf-node-${esc(node.id)}"
        data-node-id="${esc(node.id)}" data-parent-id="${esc(node.parentId || '')}" style="${style}">
        ${node.parentId ? `<button type="button" class="unlink-port" data-action="unlink-parent" data-node-id="${esc(node.id)}" title="断开与上级任务的连线" aria-label="断开连线">×</button>` : ''}
        <button class="task-row" data-action="open-node-chat" data-node-id="${esc(node.id)}">
          <span class="row-head"><b class="card-title" title="${esc(node.title)}">${esc(node.title)}</b></span>
          ${summary?`<span class="row-summary" title="${esc(summary)}">${esc(summary)}</span>`:''}
          <span class="card-telemetry">
            <span class="tele-pill status ${state}"><span class="dot ${dot}${isWorking?' run-orbit':''}"></span>${esc(label)}</span>
            <span class="tele-pill model ${engine}">${esc(model)}</span>
            <span class="tele-pill host">${device}${esc(hostLabel)}</span>
          </span>
        </button>
        <div class="card-hover-tools">
          ${node.orcaSessionId ? `<button class="mini-tool row-copy-id" data-action="copy-orca-id" data-node-id="${esc(node.id)}" data-orca-sid="${esc(node.orcaSessionId)}" title="复制 Orca ID (orca_session_id:${esc(node.orcaSessionId.slice(0, 8))}…)" aria-label="复制 ${esc(node.title)} 的 Orca ID">${ICONS.copy}</button>` : ''}
          <button class="mini-tool row-edit" data-action="edit-task" data-node-id="${esc(node.id)}" title="编辑任务" aria-label="编辑任务 ${esc(node.title)}">${ICONS.pencil}</button>
          <button class="mini-tool new-child" data-action="spawn-child-branch" data-node-id="${esc(node.id)}" title="新建子任务，继承当前已有产出" aria-label="新建子任务">${ICONS.plus}</button>
        </div>
        <button type="button" class="link-port" data-node-id="${esc(node.id)}" title="按住拖向目标卡片或点击后选择子任务以建立连线" aria-label="从 ${esc(node.title)} 手动连线"></button>
      </div>
        ${children.length || downstream.length ? `
          <div class="tree-children">
            ${children.map((ch) => renderBranchHtml(ch, byParent, selectedId, positions, page)).join('')}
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
    if (page) page.selectedNodeId = nodeId;
    document.querySelectorAll('.wf-node').forEach((el) => {
      el.classList.toggle('selected', el.dataset.nodeId === nodeId);
    });
    drawEdges();
    // 异步持久化选中节点到后端，杜绝 3.5s 轮询将选区跳回旧节点
    if (page && !pendingNodeCreates.has(nodeId)) {
      callHub('mindflow.mutate', { op: 'selectNode', pageId: page.id, nodeId }).catch(() => {});
    }
    if (typeof savePersistedNavState === 'function') savePersistedNavState();
  }

  function cancelLinkMode() {
    if (!ui.linkingFromId && !ui.linkPreview) return;
    ui.linkingFromId = '';
    ui.linkPreview = null;
    document.body.classList.remove('linking-mode');
    document.querySelectorAll('.wf-node.linking-source,.wf-node.link-target').forEach((el) => {
      el.classList.remove('linking-source', 'link-target');
    });
    const page = activePage();
    if (page && typeof syncWorkspace === 'function') syncWorkspace(page);
    requestAnimationFrame(drawEdges);
  }

  async function finishManualLink(parentId, childId) {
    const page = activePage();
    cancelLinkMode();
    if (!page || !parentId || !childId || parentId === childId) return;
    const child = page.nodes.find((n) => n.id === childId);
    const parent = page.nodes.find((n) => n.id === parentId);
    if (!child || !parent) return;
    if (parent.kind==='resource') return changeResourceLink(child,parent,'upstream');
    if (child.kind==='resource') return changeResourceLink(parent,child,'downstream');
    const disconnecting = child.parentId === parentId;
    ui.snap = await callHub('mindflow.mutate', {
      op: 'setParent',
      pageId: page.id,
      nodeId: child.id,
      parentId: disconnecting ? null : parent.id
    });
    renderAll(true);
    showToast(disconnecting ? `已断开「${child.title}」连线` : `已连线：${parent.title} → ${child.title}`);
  }

  async function unlinkNodeParent(nodeId) {
    const page = activePage();
    const child = page?.nodes?.find((n) => n.id === nodeId);
    if (!page || !child || !child.parentId) return;
    ui.snap = await callHub('mindflow.mutate', {
      op: 'setParent',
      pageId: page.id,
      nodeId: child.id,
      parentId: null
    });
    renderAll(true);
    showToast(`已断开「${child.title}」与上级的连线`);
  }

  const dropCreate=byId('drop-create-popover');
  let frozenLink=null;
  function closeDropCreate() {
    if (!frozenLink) return;
    frozenLink=null;
    dropCreate.hidden=true;
    requestAnimationFrame(drawEdges);
  }
  function openDownstreamAt(src,target,{clientX,clientY}) {
    if (!src || !target?.closest('#map-area') || target.closest('.work-tools,.zoom-hud,.wf-node')) return;
    if (src.kind==='resource') return openTaskModal('create-from-resource',src);
    frozenLink={fromId:src.id,clientX,clientY};
    dropCreate.innerHTML=`<small>从「${esc(src.title)}」继续</small>
      <button role="menuitem" data-drop-choice="agent"><span class="mf-symbol">${ICONS.spark}</span>
        <span>创建下游 Agent<small>选模型与强度 · 待命子任务或立即执行</small></span></button>
      <button role="menuitem" data-drop-choice="resource"><span class="mf-symbol feishu">${ICONS.feishu}</span>
        <span>连接下游资料<small>绑定飞书云文档或 GitHub 仓库输出</small></span></button>`;
    dropCreate.hidden=false;
    const right=Math.min(innerWidth,byId('map-area').getBoundingClientRect().right);
    const w=dropCreate.offsetWidth,h=dropCreate.offsetHeight;
    const x=clientX+w+16<=right?clientX+8:clientX-w-8;
    const y=clientY+h+16<=innerHeight?clientY+8:clientY-h-8;
    dropCreate.style.left=Math.max(8,Math.min(x,right-w-8))+'px';
    dropCreate.style.top=Math.max(8,y)+'px';
    const choices=[...dropCreate.querySelectorAll('button')];
    choices[0].focus({preventScroll:true});
    dropCreate.onkeydown=e=>{
      if (e.key==='Enter' && !e.isComposing) {e.preventDefault();e.target.click();return;}
      if (['ArrowDown','ArrowUp'].includes(e.key)) {
        e.preventDefault();
        choices[e.target===choices[0]?1:0].focus();
      }
      if (e.key==='Tab') closeDropCreate();
    };
    dropCreate.onclick=e=>{
      const choice=e.target.closest('button')?.dataset.dropChoice;
      if (!choice) return;
      closeDropCreate();
      const current=activePage()?.nodes.find(n=>n.id===src.id);
      if (current) choice==='agent'?openTaskModal('create-child',current):openResourceModal(current);
    };
    drawEdges();
  }
  document.addEventListener('pointerdown',e=>{
    if (frozenLink && !dropCreate.contains(e.target)) closeDropCreate();
  },true);
  window.addEventListener('resize',closeDropCreate);

  function bindLinkPort(card, nodeId) {
    const port = card.querySelector('.link-port');
    if (!port) return;
    port.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.stopPropagation();
      e.preventDefault();
      if (ui.linkingFromId === nodeId && !ui.linkPreview?.dragging) {
        cancelLinkMode();
        return;
      }
      cancelLinkMode();
      const startX = e.clientX;
      const startY = e.clientY;
      let dragged = false;
      let hoveredCard = null;
      ui.linkingFromId = nodeId;
      ui.linkPreview = { fromId: nodeId, clientX: startX, clientY: startY, dragging: true };
      card.classList.add('linking-source');
      document.body.classList.add('linking-mode');

      const clearHover = () => {
        if (hoveredCard) {
          hoveredCard.classList.remove('link-target');
          hoveredCard = null;
        }
      };

      const onMove = (mv) => {
        if (mv.pointerId !== e.pointerId) return;
        if (!dragged && Math.hypot(mv.clientX - startX, mv.clientY - startY) >= 5) {
          dragged = true;
        }
        ui.linkPreview = { fromId: nodeId, clientX: mv.clientX, clientY: mv.clientY, dragging: true };
        clearHover();
        const hit = document.elementFromPoint(mv.clientX, mv.clientY)?.closest('.wf-node');
        if (hit && hit.dataset.nodeId !== nodeId) {
          hoveredCard = hit;
          hoveredCard.classList.add('link-target');
        }
        drawEdges();
      };

      const onUp = (up) => {
        if (up.pointerId !== e.pointerId) return;
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
        clearHover();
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
            void runUiTask(() => finishManualLink(nodeId, targetId));
          } else if (!targetId) {
            const src = activePage()?.nodes.find(n=>n.id===nodeId);
            openDownstreamAt(src,document.elementFromPoint(up.clientX,up.clientY),up);
          }
          return;
        }
        // 单击锚点：进入点击目标卡片连线模式
        ui.linkPreview = { fromId: nodeId, clientX: up.clientX, clientY: up.clientY, dragging: false };
        const hint = document.querySelector('.work-hint');
        const srcNode = activePage()?.nodes?.find((n) => n.id === nodeId);
        if (hint && srcNode) {
          hint.textContent = srcNode.kind==='resource' ? '点击任务卡片添加输入资料，或点空白画布新建 Agent（Esc 取消）' :
            '点击目标卡片连接，或点空白画布直接新建 Agent / 资料（Esc 取消）';
        }
        drawEdges();
      };

      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    });
  }

  document.addEventListener('pointermove', (mv) => {
    if (!ui.linkingFromId || ui.linkPreview?.dragging) return;
    ui.linkPreview = { fromId: ui.linkingFromId, clientX: mv.clientX, clientY: mv.clientY, dragging: false };
    document.querySelectorAll('.wf-node.link-target').forEach((el) => el.classList.remove('link-target'));
    const hit = mv.target?.closest?.('.wf-node');
    if (hit && hit.dataset.nodeId !== ui.linkingFromId) {
      hit.classList.add('link-target');
    }
    requestAnimationFrame(drawEdges);
  });

  function bindNodeCardEvents(container, page) {
    container.querySelectorAll('.wf-node').forEach((card) => {
      const nodeId = card.dataset.nodeId;
      bindMove(card, page);
      bindLinkPort(card, nodeId);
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

  /* ================= 丝滑三次贝塞尔连线绘制 ================= */
  function drawEdges() {
    const svg = document.getElementById('edges-svg');
    const plane = document.getElementById('canvas-plane');
    const planeRect = plane.getBoundingClientRect();
    const scale = ui.zoom || 1;
    const page = activePage();
    if (!page) {
      svg.innerHTML = '';
      return;
    }

    const selId = resolveSelectedNodeInPage(page)?.id || '';
    const paths = [`<defs>${['upstream','downstream'].map(direction=>`
      <marker id="mf-arrow-${direction}" markerWidth="7" markerHeight="7" refX="8" refY="3.5" orient="auto">
        <path d="M0 0 L7 3.5 L0 7 L1.8 3.5 Z"/>
      </marker>`).join('')}</defs>`];
    const {edges} = resourceLayout(page,false);
    for (const n of [...page.nodes,...edges]) {
      if (!n.parentId) continue;
      const parentEl = document.getElementById(`wf-node-${n.parentId}`);
      const childEl = document.getElementById(`wf-node-${n.id}`);
      if (!parentEl || !childEl) continue;

      const pr = parentEl.getBoundingClientRect();
      const cr = childEl.getBoundingClientRect();

      const vertical = Math.abs(cr.left-pr.left) < pr.width && Math.abs(cr.top-pr.top) > pr.height;
      const dir = vertical ? Math.sign(cr.top-pr.top) : (cr.left >= pr.left ? 1 : -1);
      const dx = vertical ? 0 : dir, dy = vertical ? dir : 0;
      const x1 = (pr.left + pr.width*(1+dx)/2 - planeRect.left)/scale;
      const y1 = (pr.top + pr.height*(1+dy)/2 - planeRect.top)/scale;
      const x2 = (cr.left + cr.width*(1-dx)/2 - planeRect.left)/scale;
      const y2 = (cr.top + cr.height*(1-dy)/2 - planeRect.top)/scale;
      const bend = Math.max(28,Math.abs(vertical ? y2-y1 : x2-x1)*0.48);

      const isSub = Boolean(n.subagent || n.planStepId);
      const isStepWorking = n.planStepState === 'sending' || n.planStepState === 'running';
      const isWorking = !n.direction && (
        ui.busyNodes.has(n.id) ||
        isStepWorking ||
        n.liveState === 'working' ||
        n.liveState === 'blocked' ||
        n.liveState === 'waiting');
      const isSel = selId === n.id || selId === n.parentId;
      const cls = n.direction ? 'edge-curve data-flow '+n.direction : isWorking ? 'edge-curve working' : (isSel ? 'edge-curve selected' : (isSub ? 'edge-curve subagent' : 'edge-curve'));

      const marker = n.direction ? ` marker-end="url(#mf-arrow-${n.direction})"` : '';
      paths.push(`<path class="${cls}"${marker} d="M ${x1} ${y1} C ${x1+dx*bend} ${y1+dy*bend}, ${x2-dx*bend} ${y2-dy*bend}, ${x2} ${y2}" />`);
      const wireModel = n.direction ? n.label : shortNodeModel(n);
      if (wireModel) {
        const mx = Math.round((x1 + x2) / 2);
        const my = Math.round((y1 + y2) / 2);
        const agentCls = n.direction || ((n.launchedAgent || n.agent) === 'codex' ? 'codex' : 'ag');
        paths.push(`<foreignObject x="${mx - 84}" y="${my - 23}" width="168" height="20" class="edge-fo"><div xmlns="http://www.w3.org/1999/xhtml" class="edge-above-label ${isWorking ? 'working' : ''} ${agentCls}">${esc(wireModel)}</div></foreignObject>`);
      }
    }
    const preview=frozenLink || ui.linkPreview;
    if (preview) {
      const srcEl = document.getElementById(`wf-node-${preview.fromId}`);
      if (srcEl) {
        const sr = srcEl.getBoundingClientRect();
        const px1 = (sr.right - planeRect.left) / scale;
        const py1 = (sr.top + sr.height / 2 - planeRect.top) / scale;
        const px2 = (preview.clientX - planeRect.left) / scale;
        const py2 = (preview.clientY - planeRect.top) / scale;
        if (frozenLink) paths.push(`<circle cx="${px2}" cy="${py2}" r="4" fill="var(--accent)"/>`);
        const dir = px2 >= px1 ? 1 : -1;
        const pbend = Math.max(28, Math.abs(px2 - px1) * 0.45);
        paths.push(`<path class="edge-curve preview" d="M ${px1} ${py1} C ${px1 + dir * pbend} ${py1}, ${px2 - dir * pbend} ${py2}, ${px2} ${py2}" />`);
      }
    }
    svg.innerHTML = paths.join('');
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
  function openPopMenuAt(anchorEl, menuKey, html) {
    if (typeof closeNotifPopover === 'function') closeNotifPopover();
    const menu = document.getElementById('pop-menu');
    if (ui.menuOpen && ui.menuKey === menuKey) {
      closePopMenu();
      return;
    }
    menuAnchor=anchorEl;
    menu.innerHTML = html || '<div class="pop-group-label">当前设备暂无可用模型</div>';
    menu.classList.add('open');
    menu.showPopover?.();
    ui.menuOpen = true;
    ui.menuKey = menuKey;

    const rect = anchorEl.getBoundingClientRect();
    menu.style.maxHeight = Math.min(340,Math.max(rect.top,window.innerHeight-rect.bottom)-18)+'px';
    const mw = menu.offsetWidth;
    let left = rect.left;
    if (left + mw > window.innerWidth - 10) left = window.innerWidth - mw - 10;
    let top = rect.bottom + 6;
    if (top + menu.offsetHeight > window.innerHeight - 8) top = Math.max(8, rect.top - menu.offsetHeight - 6);

    menu.style.left = `${Math.max(10, Math.round(left))}px`;
    menu.style.top = `${Math.round(top)}px`;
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
    const pillTrigger = e.target.closest('[data-action="open-effort-popover"], [data-action="open-model-popover"], [data-action="open-host-popover"]');
    if (pillTrigger) return;
    closePopMenu();
  }, { capture: true });

  document.addEventListener('keydown', (e) => {
    if (document.querySelector('dialog[open]')) return;
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k' && ui.snap) { e.preventDefault(); browseTasks(); return; }
    if (e.key === 'Escape') {
      if (frozenLink) closeDropCreate();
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
    if (!node) return;
    const model=findModelMeta(node.agent,node.model);
    const current=node.effort || model.defaultEffort || 'medium';
    const tips={minimal:'最少推理',low:'快速响应',medium:'均衡推理',high:'深度思考',xhigh:'超高推演',max:'极限推理'};
    const rows=(model.efforts || []).map(option=>{
      const value=option.value || option;
      if (!Object.hasOwn(effortLabels,value)) return '';
      return `<button class="pop-item ${value===current?'active':''}" data-action="pick-node-effort" data-node-id="${esc(nodeId)}" data-effort="${value}">
        <span>${effortLabels[value]} · ${tips[value]}${model.defaultEffort===value?' <small>默认</small>':''}</span>
        ${value===current?ICONS.check:''}</button>`;
    }).join('');
    openPopMenuAt(anchor,'effort:'+nodeId,'<div class="pop-group-label">思考强度 · '+esc(model.cleanLabel)+'</div>'+rows);
  }

  function openModelPopover(anchorEl, nodeId) {
    const page = activePage();
    const node = page?.nodes?.find((n) => n.id === nodeId);
    if (!node) return;
    const keys = findHostMeta(node.host).modelKeys;
    const models = (ui.snap?.catalog?.models || []).filter(m=>!keys?.length || keys.includes(m.value)).map(m=>{
      const [agent,model]=(m.value||'').split('::');
      return {...m,agent:m.agent||agent,model:m.model??model};
    });
    const curVal = `${node.agent || 'antigravity'}::${node.model || ''}`;

    const agModels = models.filter((m) => m.agent === 'antigravity');
    const cxModels = models.filter((m) => m.agent === 'codex');

    const renderGroup = (title, list, icon) => list.length === 0 ? '' : `
      <div class="pop-group-label">${esc(title)}</div>
      ${list.map((m) => {
        const active = m.value === curVal;
        return `
          <button class="pop-item ${active ? 'active' : ''}"
                  data-action="pick-node-model"
                  data-node-id="${esc(nodeId)}"
                  data-agent="${esc(m.agent)}"
                  data-model="${esc(m.model)}">
            <span class="pop-item-left">${icon}<span>${esc(stripLeadingEmoji(m.label))}</span></span>
            ${active ? ICONS.check : ''}
          </button>
        `;
      }).join('')}
    `;

    openPopMenuAt(
      anchorEl,
      `model:${nodeId}`,
      renderGroup('Antigravity · Gemini & Claude', agModels, ICONS.spark) +
      (agModels.length && cxModels.length ? '<div class="pop-divider"></div>' : '') +
      renderGroup('Codex · OpenAI', cxModels, ICONS.bolt)
    );
  }

  function openHostPopover(anchorEl, nodeId) {
    const page = activePage();
    const node = page?.nodes?.find((n) => n.id === nodeId);
    if (!node) return;
    const hosts = ui.snap?.catalog?.hosts || [];

    const itemsHtml = hosts.map((h) => {
      const active = h.id === node.host;
      const online = h.online !== false && h.kind !== 'placeholder';
      return `
        <button class="pop-item ${active ? 'active' : ''}"
                data-action="pick-node-host" ${online ? '' : 'disabled'}
                data-node-id="${esc(nodeId)}"
                data-host-id="${esc(h.id)}">
          <span class="pop-item-left">
            <span class="dot ${online ? 'online' : 'offline'}"></span>
            <span>${esc(stripLeadingEmoji(h.label))}</span>
          </span>
          <span class="pop-item-sub">${online ? '在线' : '离线'}</span>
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
         <span class="pop-item-left">${ICONS.server}<span>Hub 与设备…</span></span>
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

  function updateTaskOptimistically(page,id,patch) {
    const node=page?.nodes.find(n=>n.id===id);
    if (!node) return showToast('任务已移除');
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
    const hasChildren = page.nodes.some((n) => n.parentId === nodeId);
    if (!node || !await askAction('移除「'+node.title+'」？',
      (hasChildren?'这项任务和全部子任务都会从 MindFlow 移除。':'这项任务会从 MindFlow 移除。')+
        (node.planId || hasChildren?'关联派活将停止后续派发，已启动的 Orca 会话保留。':''),
      hasChildren?'移除全部':'移除任务',true)) return;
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
