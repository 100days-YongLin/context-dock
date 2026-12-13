  function activePage() {
    if (!ui.snap || !Array.isArray(ui.snap.pages)) return null;
    return ui.snap.pages.find((p) => p.id === ui.snap.activePageId) || ui.snap.pages[0] || null;
  }

  function resolveSelectedNodeInPage(page) {
    if (!page || !Array.isArray(page.nodes) || page.nodes.length === 0) return null;
    return (
      (ui.inspectorOpen && page.nodes.find(n => n.id === ui.inspectorNodeId)) ||
      page.nodes.find((n) => n.id === ui.snap?.selectedNodeId) ||
      page.nodes.find((n) => n.id === page.selectedNodeId) ||
      page.nodes[0]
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
      : (agent === 'codex' ? 'Codex' : 'Gemini 4 Neon');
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

    // 1. 浏览器式工作区标签页
    const tabsEl = document.getElementById('ws-tabs');
    tabsEl.innerHTML = (ui.snap.pages || []).map((p) => {
      const isAct = curPage && p.id === curPage.id;
      const busy = p.runningCount > 0;
      return `
        <button class="ws-tab ${isAct ? 'active' : ''}" data-action="select-page" data-page-id="${esc(p.id)}" title="${esc(p.displayWorkDir || p.title)}">
          <span class="dot ${busy ? 'working' : (isAct ? 'done' : 'idle')}"></span>
          <span>${esc(p.title)}</span>
          ${busy ? `<span class="tab-count">${p.runningCount}</span>` : ''}
          ${ui.snap.pages.length > 1 ? `<span class="tab-close" data-action="remove-page" data-page-id="${esc(p.id)}" title="关闭标签">${ICONS.close}</span>` : ''}
        </button>
      `;
    }).join('');

    // 2. 活跃未绑定会话快捷接入胶囊
    const unbound = ui.snap.unboundLiveSessions || [];
    const sessBtn = document.getElementById('sessions-btn');
    if (unbound.length > 0) {
      sessBtn.style.display = 'inline-flex';
      sessBtn.innerHTML = `<span class="dot online"></span><span class="hide-mobile-text">活跃会话</span><span>(${unbound.length})</span>${ICONS.chevDown}`;
    } else {
      sessBtn.style.display = 'none';
    }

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
      pageId: page.id,
      sel: selNode?.id || '',
      busy: [...ui.busyNodes],
      expIn: [...ui.expandedInputs],
      expOut: [...ui.expandedOutputs],
      hosts: (ui.snap.catalog?.hosts || []).map((h) => `${h.id}:${h.online}`),
      nodes: (page.nodes || []).map((n) => ({
        id: n.id,
        offset:n.offset,
        p: n.parentId,
        t: n.title,
        prompt:n.prompt,
        a: n.agent,
        m: n.model,
        h: n.host,
        la: n.launchedAgent,
        lm: n.launchedModel,
        lh: n.launchedHost,
        s: n.liveState,
        sid: n.orcaSessionId,
        msg: (n.lastAssistantMessage || '').slice(0, 120),
        in: (n.inputs || []).map((i) => `${i.id}:${i.title}`),
        out: (n.outputs || []).map((o) => `${o.id || ''}:${o.title}`)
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
    syncWorkspace(page);
    if (!page) {
      container.innerHTML = '';
      return;
    }

    const sig = ui.listView + computeTreeSignature(page);
    if (!force && (sig === ui.lastTreeSig || isUserEditingInCanvas() || ui.menuOpen)) {
      requestAnimationFrame(drawEdges);
      return;
    }
    ui.lastTreeSig = sig;

    const selectedNode = resolveSelectedNodeInPage(page);
    const selectedId = selectedNode?.id || '';

    const nodes = page.nodes || [];
    const byParent = new Map();
    const idSet = new Set(nodes.map((n) => n.id));
    for (const n of nodes) {
      const pid = n.parentId && idSet.has(n.parentId) ? n.parentId : '__root__';
      if (!byParent.has(pid)) byParent.set(pid, []);
      byParent.get(pid).push(n);
    }

    const roots = byParent.get('__root__') || [];
    container.innerHTML = roots.map((r) => renderBranchHtml(r, byParent, selectedId)).join('');
    bindNodeCardEvents(container, page);
    requestAnimationFrame(drawEdges);
  }

  function renderBranchHtml(node, byParent, selectedId) {
    const children = byParent.get(node.id) || [];
    const isSelected = selectedId === node.id;
    const isBusy = ui.busyNodes.has(node.id);
    const isWorking = isBusy || node.liveState === 'working' || node.liveState === 'blocked' || node.liveState === 'waiting';
    const isOffline = node.liveState === 'offline';
    const dotClass = isWorking ? 'working' : (isOffline ? 'offline' : (node.orcaSessionId ? 'done' : 'idle'));

    const hostMeta = findHostMeta(node.host);
    const hostLabel = stripLeadingEmoji(hostMeta.label);

    const relation = node.parentId ? '子任务' : '主任务';
    const summary = node.prompt || node.lastAssistantMessage || (node.orcaSessionId ? '打开对话' : '填写指令后启动');
    const style = !ui.listView && node.offset ? `transform:translate(${Number(node.offset.x)}px,${Number(node.offset.y)}px)` : '';
    return `<div class="tree-branch">
      <div class="wf-node ${isSelected ? 'selected' : ''}" id="wf-node-${esc(node.id)}"
        data-node-id="${esc(node.id)}" data-parent-id="${esc(node.parentId || '')}" style="${style}">
        <button class="grip" title="${ui.listView ? '拖动调整同级顺序' : '拖动移动任务'}" aria-label="拖动 ${esc(node.title)}"><svg width="12" height="18" viewBox="0 0 12 18" fill="currentColor" aria-hidden="true"><circle cx="3" cy="3" r="1.5"/><circle cx="9" cy="3" r="1.5"/><circle cx="3" cy="9" r="1.5"/><circle cx="9" cy="9" r="1.5"/><circle cx="3" cy="15" r="1.5"/><circle cx="9" cy="15" r="1.5"/></svg></button>
        <button class="task-row" data-action="open-node-chat" data-node-id="${esc(node.id)}">
          <span class="row-head"><span class="dot ${dotClass}"></span><b>${esc(node.title)}</b></span>
          <span class="row-note">${relation} · ${activity(node)} · ${esc(hostLabel)}</span>
          <span class="row-summary">${esc(summary)}</span>
        </button>
        <button class="mini-tool new-child" data-action="spawn-child-branch" data-node-id="${esc(node.id)}" title="新建子任务，继承当前已有产出" aria-label="新建子任务">${ICONS.plus}</button>
      </div>
        ${children.length > 0 ? `
          <div class="tree-children">
            ${children.map((ch) => renderBranchHtml(ch, byParent, selectedId)).join('')}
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
    if (page) {
      callHub('mindflow.mutate', { op: 'selectNode', pageId: page.id, nodeId }).catch(() => {});
    }
  }

  function bindNodeCardEvents(container, page) {
    container.querySelectorAll('.wf-node').forEach((card) => {
      const nodeId = card.dataset.nodeId;
      bindMove(card, page);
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
        const out = node?.outputs?.[Number(pill.dataset.outIdx)];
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
    if (ui.listView) {
      svg.innerHTML = '';
      return;
    }
    const plane = document.getElementById('canvas-plane');
    const planeRect = plane.getBoundingClientRect();
    const scale = ui.zoom || 1;
    const page = activePage();
    if (!page) {
      svg.innerHTML = '';
      return;
    }

    const selId = resolveSelectedNodeInPage(page)?.id || '';
    const paths = [];
    for (const n of page.nodes || []) {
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

      const isWorking =
        ui.busyNodes.has(n.id) ||
        n.liveState === 'working' ||
        n.liveState === 'blocked' ||
        n.liveState === 'waiting';
      const isSel = selId === n.id || selId === n.parentId;
      const cls = isWorking ? 'edge-curve working' : (isSel ? 'edge-curve selected' : 'edge-curve');

      paths.push(`<path class="${cls}" d="M ${x1} ${y1} C ${x1+dx*bend} ${y1+dy*bend}, ${x2-dx*bend} ${y2-dy*bend}, ${x2} ${y2}" />`);
    }
    svg.innerHTML = paths.join('');
  }

  /* ================= 无边框胶囊浮层菜单（支持二次点击 Toggle 关闭 + 捕获阶段全局关闭） ================= */
  function openPopMenuAt(anchorEl, menuKey, html) {
    const menu = document.getElementById('pop-menu');
    if (ui.menuOpen && ui.menuKey === menuKey) {
      closePopMenu();
      return;
    }
    menu.innerHTML = html;
    menu.classList.add('open');
    ui.menuOpen = true;
    ui.menuKey = menuKey;

    const rect = anchorEl.getBoundingClientRect();
    const mw = Math.min(275, window.innerWidth - 20);
    let left = rect.left;
    if (left + mw > window.innerWidth - 10) left = window.innerWidth - mw - 10;
    let top = rect.bottom + 6;
    if (top + 280 > window.innerHeight) top = Math.max(12, rect.top - 260);

    menu.style.left = `${Math.max(10, Math.round(left))}px`;
    menu.style.top = `${Math.round(top)}px`;
  }

  function closePopMenu() {
    const menu = document.getElementById('pop-menu');
    if (menu.classList.contains('open')) {
      menu.classList.remove('open');
      ui.menuOpen = false;
      ui.menuKey = '';
      renderWorkflowTrees(false);
    }
  }

  // 捕获阶段监听 pointerdown：即使节点内子元素调了 stopPropagation 也能立即关闭悬空菜单
  document.addEventListener('pointerdown', (e) => {
    if (!ui.menuOpen) return;
    if (e.target.closest('#pop-menu')) return;
    const pillTrigger = e.target.closest('[data-action="open-model-popover"], [data-action="open-host-popover"], [data-action="open-live-sessions"]');
    if (pillTrigger) return;
    closePopMenu();
  }, { capture: true });

  document.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k' && ui.snap) { e.preventDefault(); browseTasks(); return; }
    if (e.key === 'Escape') {
      if (ui.menuOpen) closePopMenu();
      else if (document.getElementById('modal-backdrop').classList.contains('open')) closeModal();
      else if (document.getElementById('feishu-inline-form').classList.contains('open')) toggleFeishuForm(false);
      else if (ui.inspectorOpen && !fixedDetails()) closeInspector();
    }
  });

  function openModelPopover(anchorEl, nodeId) {
    const page = activePage();
    const node = page?.nodes?.find((n) => n.id === nodeId);
    if (!node) return;
    const models = ui.snap?.catalog?.models || [];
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
      `<div class="pop-group-label">运行算力机器</div>
       ${itemsHtml}
       <div class="pop-divider"></div>
       <button class="pop-item" data-action="open-hub-modal">
         <span class="pop-item-left">${ICONS.server}<span>配置 Ubuntu Hub / 新算力机…</span></span>
       </button>`
    );
  }

  function openLiveSessionsMenu(anchorEl) {
    const list = ui.snap?.unboundLiveSessions || [];
    if (list.length === 0) return;
    const html = `
      <div class="pop-group-label">一键导入活跃会话上画布</div>
      ${list.map((s, idx) => {
        const hostMeta = findHostMeta(s.host);
        const hostName = stripLeadingEmoji(s.hostLabel || hostMeta.label || s.host);
        return `
          <button class="pop-item" data-action="import-live-session" data-session-idx="${idx}">
            <span class="pop-item-left">
              <span class="dot ${s.state === 'working' ? 'working' : 'done'}"></span>
              <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:150px">${esc(s.title)}</span>
            </span>
            <span class="pop-item-sub">${esc(hostName)} · ${esc(s.agent)}</span>
          </button>
        `;
      }).join('')}
    `;
    openPopMenuAt(anchorEl, 'live-sessions', html);
  }

  /* ================= 核心业务交互动作 ================= */
  async function selectPage(pageId) {
    closePopMenu();
    ui.snap = await callHub('mindflow.mutate', { op: 'selectPage', pageId });
    ui.panX = 0;
    ui.panY = 0;
    ui.zoom = 1;
    applyViewportTransform();

    // 若抽屉处于打开状态，自动同步切换到新页面节点或收起，绝不残留旧页面节点
    const newPage = activePage();
    if (ui.inspectorOpen && newPage) {
      const sel = resolveSelectedNodeInPage(newPage);
      if (sel && sel.orcaSessionId) {
        ui.inspectorNodeId = sel.id;
        renderAll(true);
        await refreshInspectorChat(true);
        return;
      }
      closeInspector();
    }
    renderAll(true);
  }

  async function removePage(pageId) {
    closePopMenu();
    ui.snap = await callHub('mindflow.mutate', { op: 'removePage', pageId });
    const cur = activePage();
    if (ui.inspectorOpen && (!cur || !cur.nodes.some((n) => n.id === ui.inspectorNodeId))) {
      closeInspector();
    }
    renderAll(true);
  }

  async function addRootTask() {
    const page = activePage();
    if (!page) return;
    ui.snap = await callHub('mindflow.mutate', {
      op: 'addNode',
      pageId: page.id,
      parentId: null,
      title: '新任务'
    });
    renderAll(true);
    locateTask(ui.snap.selectedNodeId,true);
  }

  async function spawnChildBranch(parentId) {
    const page = activePage();
    if (!page) return;
    ui.snap = await callHub('mindflow.mutate', {
      op: 'addNode',
      pageId: page.id,
      parentId,
      title: '新子任务'
    });
    renderAll(true);
    locateTask(ui.snap.selectedNodeId,true);
  }

  async function removeNode(nodeId) {
    const page = activePage();
    if (!page) return;
    const node = page.nodes.find((n) => n.id === nodeId);
    const hasChildren = page.nodes.some((n) => n.parentId === nodeId);
    if (node) {
      const tip = hasChildren
        ? `确认删除「${node?.title || '该节点'}」及其下属全部子分支吗？`
        : `确认移除任务「${node?.title || ''}」吗？`;
      if (!window.confirm(tip)) return;
    }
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
