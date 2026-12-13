  function activePage() {
    if (!ui.snap || !Array.isArray(ui.snap.pages)) return null;
    return ui.snap.pages.find((p) => p.id === ui.snap.activePageId) || ui.snap.pages[0] || null;
  }

  function resolveSelectedNodeInPage(page) {
    if (!page || !Array.isArray(page.nodes) || page.nodes.length === 0) return null;
    return (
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

    // 4. 飞书 PromptRules 悬浮上下文胶囊架
    const shelfEl = document.getElementById('shelf-list');
    const shelf = ui.snap.shelf || [];
    if (shelf.length === 0) {
      shelfEl.innerHTML = `<span style="font-size:11.5px;color:var(--muted);padding:0 4px;white-space:nowrap">暂无规则，点右侧 + 接入飞书文档</span>`;
    } else {
      shelfEl.innerHTML = shelf.map((item, idx) => {
        const ico = item.isGlobal ? ICONS.globe : (item.kind === 'feishu' ? ICONS.wiki : ICONS.file);
        return `
          <div class="ctx-capsule"
               draggable="true"
               data-action="quick-mount-shelf"
               data-shelf-idx="${idx}"
               title="拖拽到任意节点，或单击挂载到当前选中节点">
            ${ico}
            <span class="cap-tag">${esc(item.scope)}</span>
            <span>${esc(item.title)}</span>
            ${item.url ? `<span class="cap-action" data-action="open-external-url" data-url="${esc(item.url)}" title="打开飞书原文档">${ICONS.external}</span>` : ''}
          </div>
        `;
      }).join('');

      shelfEl.querySelectorAll('.ctx-capsule').forEach((el) => {
        el.addEventListener('dragstart', (ev) => {
          const item = shelf[Number(el.dataset.shelfIdx)];
          if (!item) return;
          document.body.classList.add('dragging-context');
          ev.dataTransfer.setData('application/x-mindflow-ctx', JSON.stringify({
            kind: item.kind,
            title: item.title,
            url: item.url || '',
            filePath: item.filePath || '',
            content: item.content || '',
            sourceKey: item.key
          }));
        });
        el.addEventListener('dragend', () => {
          document.body.classList.remove('dragging-context');
        });
      });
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
        p: n.parentId,
        t: n.title,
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
    const container = document.getElementById('trees-root');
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

    const nodes = page.nodes || [];
    const byParent = new Map();
    const idSet = new Set(nodes.map((n) => n.id));
    for (const n of nodes) {
      const pid = n.parentId && idSet.has(n.parentId) ? n.parentId : '__root__';
      if (!byParent.has(pid)) byParent.set(pid, []);
      byParent.get(pid).push(n);
    }

    const roots = byParent.get('__root__') || [];
    container.innerHTML = roots.map((r) => renderBranchHtml(r, byParent, roots.length === 1, selectedId)).join('');
    bindNodeCardEvents(container, page);
    requestAnimationFrame(drawEdges);
  }

  function renderBranchHtml(node, byParent, isSoleRoot, selectedId) {
    const children = byParent.get(node.id) || [];
    const isSelected = selectedId === node.id;
    const isBusy = ui.busyNodes.has(node.id);
    const isWorking = isBusy || node.liveState === 'working' || node.liveState === 'blocked' || node.liveState === 'waiting';
    const isOffline = node.liveState === 'offline';
    const dotClass = isWorking ? 'working' : (isOffline ? 'offline' : (node.orcaSessionId ? 'done' : 'idle'));

    const modelMeta = findModelMeta(node.agent, node.model);
    const hostMeta = findHostMeta(node.host);
    const hostLabel = stripLeadingEmoji(hostMeta.label);
    const hostOnline = hostMeta.online !== false && hostMeta.kind !== 'placeholder';

    const modelChanged = Boolean(node.orcaSessionId) && (
      (node.launchedAgent && node.launchedAgent !== node.agent) ||
      (node.launchedModel && node.model && node.launchedModel !== node.model) ||
      (node.launchedHost && node.launchedHost !== 'local' && node.launchedHost !== 'auto' && node.launchedHost !== node.host)
    );

    const draftTitle = ui.draftTitles.has(node.id) ? ui.draftTitles.get(node.id) : node.title;
    const draftPrompt = readDraft(draftKey(node.id,'card')) ?? (node.orcaSessionId ? '' : (node.prompt || ''));

    let placeholder = mobileMedia.matches ? '输入任务，点击右侧启动…' : '输入任务，回车启动 · Shift + 回车换行';
    let btnClass = '';
    let btnIcon = isBusy ? ICONS.spinner : ICONS.play;
    let btnTitle = '在此节点启动任务';
    if (modelChanged) {
      placeholder = `输入接力指令，切至 ${modelMeta.cleanLabel} 执行…`;
      btnClass = 'relay';
      btnIcon = isBusy ? ICONS.spinner : ICONS.relay;
      btnTitle = '切换新模型/新机器接力运行';
    } else if (isWorking && !isBusy) {
      placeholder = '运行中 · 输入补充指令实时纠偏…';
      btnClass = 'steer';
      btnIcon = ICONS.arrowUp;
      btnTitle = '向运行中的会话实时发送纠偏指令';
    } else if (node.orcaSessionId) {
      placeholder = '继续追问或补充下一步要求…';
      btnIcon = isBusy ? ICONS.spinner : ICONS.arrowUp;
      btnTitle = '在当前会话继续发送';
    }

    const inputs = node.inputs || [];
    const inExpanded = ui.expandedInputs.has(node.id);
    const shownInputs = inExpanded ? inputs : inputs.slice(0, 4);
    const hiddenInCount = inputs.length - shownInputs.length;

    const inputsHtml = inputs.length > 0
      ? `<div class="mount-rail">
          ${shownInputs.map((inp) => `
            <span class="in-pill ${inp.kind === 'output' ? 'output-ref' : ''}">
              ${inp.kind === 'output' ? ICONS.file : (inp.url ? ICONS.wiki : ICONS.file)}
              <span class="pill-txt" data-action="open-input-target" data-url="${esc(inp.url || '')}" data-file-path="${esc(inp.filePath || '')}" title="${esc(inp.title)}">${esc(inp.title)}</span>
              <span class="pill-rm" data-action="detach-node-input" data-node-id="${esc(node.id)}" data-input-id="${esc(inp.id)}" title="移除">×</span>
            </span>
          `).join('')}
          ${hiddenInCount > 0 ? `<button class="rail-more-btn" data-action="toggle-expand-in" data-node-id="${esc(node.id)}">+${hiddenInCount} 展开</button>` : ''}
          ${inExpanded && inputs.length > 4 ? `<button class="rail-more-btn" data-action="toggle-expand-in" data-node-id="${esc(node.id)}">收起</button>` : ''}
        </div>`
      : `<div class="mount-rail empty-hint">
          <span class="rail-placeholder">${ICONS.plus} 拖入或单击顶部规则挂载</span>
        </div>`;

    const outputs = node.outputs || [];
    const outExpanded = ui.expandedOutputs.has(node.id);
    const shownOutputs = outExpanded ? outputs : outputs.slice(0, 4);
    const hiddenOutCount = outputs.length - shownOutputs.length;

    const outputsHtml = outputs.length > 0
      ? `<div class="out-rail">
          ${shownOutputs.map((out, oIdx) => `
            <span class="out-pill"
                  draggable="true"
                  data-action="open-input-target"
                  data-url=""
                  data-file-path="${esc(out.filePath || '')}"
                  data-node-id="${esc(node.id)}"
                  data-out-idx="${oIdx}"
                  title="可拖拽至下游子节点 · ${esc(out.summary || out.filePath || out.title)}">
              ${ICONS.file}
              <span>${esc(out.title)}</span>
            </span>
          `).join('')}
          ${hiddenOutCount > 0 ? `<button class="rail-more-btn" data-action="toggle-expand-out" data-node-id="${esc(node.id)}">+${hiddenOutCount} 项产出</button>` : ''}
          ${outExpanded && outputs.length > 4 ? `<button class="rail-more-btn" data-action="toggle-expand-out" data-node-id="${esc(node.id)}">收起</button>` : ''}
        </div>`
      : '';

    const digestText = node.lastAssistantMessage
      ? node.lastAssistantMessage.replace(/::browser-complete\{[^}]*\}/g, '').replace(/\s+/g, ' ').trim()
      : (node.orcaSessionId ? (isOffline ? '所在算力机当前离线 · 点击查看状态' : '会话已就绪 · 点击查看完整对话流') : '');

    return `
      <div class="tree-branch">
        <div class="wf-node ${isSelected ? 'selected' : ''} ${isWorking ? 'working' : ''}"
             id="wf-node-${esc(node.id)}"
             data-node-id="${esc(node.id)}"
             data-parent-id="${esc(node.parentId || '')}">

          <div class="task-line"><span class="task-state ${esc(node.liveState)}">${activity(node)}</span>
            <button class="mini-tool" data-action="browse-inputs" data-node-id="${esc(node.id)}">${ICONS.plus} 上下文${inputs.length ? ' · '+inputs.length : ''}</button>
          </div>
          ${inputs.length ? inputsHtml : ''}

          <div class="node-head">
            <div class="node-title-group">
              <span class="dot ${dotClass}"></span>
              <input class="node-title-input"
                     data-title-node="${esc(node.id)}"
                     value="${esc(draftTitle)}" />
            </div>
            <div class="node-head-tools">
              <button class="mini-tool" data-action="open-node-chat" data-node-id="${esc(node.id)}" title="打开对话检视器">
                ${ICONS.chat}
              </button>
              <button class="mini-tool" data-action="spawn-child-branch" data-node-id="${esc(node.id)}" title="新增子分支事项（自动继承本节点产出）">
                ${ICONS.branch}<span>分支</span>
              </button>
              ${!isSoleRoot ? `
                <button class="mini-tool danger" data-action="remove-node" data-node-id="${esc(node.id)}" title="删除此节点">
                  ${ICONS.close}
                </button>` : ''}
            </div>
          </div>

          <div class="node-pills-row">
            <button class="tactile-pill agent-${esc(node.agent || 'antigravity')}"
                    data-action="open-model-popover"
                    data-node-id="${esc(node.id)}"
                    title="在此节点切换执行模型 (Antigravity / Codex)">
              <span class="agent-mark">${node.agent === 'codex' ? ICONS.bolt : ICONS.spark}</span>
              <span class="pill-label">${esc(modelMeta.cleanLabel)}</span>
              ${ICONS.chevDown}
            </button>

            <button class="tactile-pill"
                    data-action="open-host-popover"
                    data-node-id="${esc(node.id)}"
                    title="在此节点切换运行算力机器 (${hostOnline ? '当前在线' : '当前离线'})">
              <span class="dot ${hostOnline ? 'online' : 'offline'}"></span>
              <span class="pill-label">${esc(hostLabel)}</span>
              ${ICONS.chevDown}
            </button>

            ${modelChanged ? `<span class="relay-hint-tag">新会话接力</span>` : ''}
          </div>

          ${!hostOnline ? `<button class="switch-host" data-action="open-host-popover" data-node-id="${esc(node.id)}">执行机器离线 · 选择在线机器 →</button>` : ''}
          ${digestText && (!isOffline || node.lastAssistantMessage) ? `
            <div class="ai-digest" data-action="open-node-chat" data-node-id="${esc(node.id)}" title="点击展开右侧完整对话">
              ${esc(digestText)}
            </div>
          ` : ''}

          <div class="prompt-dock">
            <textarea class="prompt-input" rows="1" aria-label="任务指令" data-prompt-node="${esc(node.id)}" placeholder="${esc(placeholder)}">${esc(draftPrompt)}</textarea>
            <button class="run-circle-btn ${btnClass}"
                    data-action="trigger-run-node"
                    data-node-id="${esc(node.id)}"
                    ${isBusy || !hostOnline ? 'disabled' : ''}
                    title="${esc(btnTitle)}">
              ${btnIcon}
            </button>
          </div>

          ${outputsHtml}
        </div>

        ${children.length > 0 ? `
          <div class="tree-children">
            ${children.map((ch) => renderBranchHtml(ch, byParent, false, selectedId)).join('')}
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
    container.querySelectorAll('[data-title-node]').forEach((inp) => {
      const nodeId = inp.dataset.titleNode;
      inp.addEventListener('focus', () => highlightSelectedNodeDomOnly(nodeId));
      inp.addEventListener('input', () => {
        ui.draftTitles.set(nodeId, inp.value);
      });
      inp.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' && !ev.isComposing) inp.blur();
      });
      inp.addEventListener('blur', () => {
        const val = inp.value.trim();
        ui.draftTitles.delete(nodeId);
        const node = page.nodes.find((n) => n.id === nodeId);
        if (!val) {
          if (node) inp.value = node.title;
          return;
        }
        if (node && node.title !== val) {
          runUiTask(async () => {
            ui.snap = await callHub('mindflow.mutate', { op: 'updateNode', pageId: page.id, nodeId, title: val });
            renderAll(true);
          });
        }
      });
    });

    container.querySelectorAll('[data-prompt-node]').forEach((inp) => {
      const nodeId = inp.dataset.promptNode;
      if (inp.value) resizeComposer(inp);
      inp.addEventListener('focus', () => highlightSelectedNodeDomOnly(nodeId));
      inp.addEventListener('input', () => {
        storeDraft(draftKey(nodeId,'card'), inp.value);
        resizeComposer(inp);
      });
      inp.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' && !ev.shiftKey && !mobileMedia.matches && !ev.isComposing) {
          ev.preventDefault();
          void triggerRunNode(nodeId);
        }
      });
    });

    container.querySelectorAll('.wf-node').forEach((card) => {
      const nodeId = card.dataset.nodeId;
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

    container.querySelectorAll('.out-pill').forEach((pill) => {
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
    if (ui.mobileStack && mobileMedia.matches) {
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

      const x1 = (pr.right - planeRect.left) / scale;
      const y1 = (pr.top + pr.height / 2 - planeRect.top) / scale;
      const x2 = (cr.left - planeRect.left) / scale;
      const y2 = (cr.top + cr.height / 2 - planeRect.top) / scale;
      const dx = Math.max(34, (x2 - x1) * 0.48);

      const isWorking =
        ui.busyNodes.has(n.id) ||
        n.liveState === 'working' ||
        n.liveState === 'blocked' ||
        n.liveState === 'waiting';
      const isSel = selId === n.id || selId === n.parentId;
      const cls = isWorking ? 'edge-curve working' : (isSel ? 'edge-curve selected' : 'edge-curve');

      paths.push(`<path class="${cls}" d="M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${(x1 + dx).toFixed(1)} ${y1.toFixed(1)}, ${(x2 - dx).toFixed(1)} ${y2.toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}" />`);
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
      else if (ui.inspectorOpen) closeInspector();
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
      title: '新并行主事项'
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
      title: '子分支事项'
    });
    renderAll(true);
    locateTask(ui.snap.selectedNodeId,true);
  }

  async function removeNode(nodeId) {
    const page = activePage();
    if (!page) return;
    const node = page.nodes.find((n) => n.id === nodeId);
    const hasChildren = page.nodes.some((n) => n.parentId === nodeId);
    if (hasChildren || node?.orcaSessionId) {
      const tip = hasChildren
        ? `确认删除「${node?.title || '该节点'}」及其下属全部子分支吗？`
        : `确认从画布移除已关联会话的节点「${node?.title || ''}」吗？`;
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

  async function quickMountShelfItem(idx, item = ui.snap?.shelf?.[idx], target = null) {
    const page = activePage();
    if (!item || !page) return;
    const targetNode = target || resolveSelectedNodeInPage(page);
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

  async function triggerRunNode(nodeId) {
    if (ui.busyNodes.has(nodeId)) return;
    const page = activePage();
    if (!page) return;
    const previousInspector = ui.inspectorNodeId;
    const inp = document.querySelector(`[data-prompt-node="${CSS.escape(nodeId)}"]`);
    const key = draftKey(nodeId,'card');
    const typedText = (inp?.value ?? readDraft(key) ?? '').trim();
    const node = page.nodes.find((n) => n.id === nodeId);
    if (!checkTarget(node)) return;
    const finalPrompt = typedText;
    if (!finalPrompt) {
      showToast('请先输入该节点的任务指令');
      inp?.focus();
      return;
    }

    ui.busyNodes.add(nodeId);
    renderWorkflowTrees(true);
    try {
      showToast('正在派发至算力机器…');
      const result = await callHub('mindflow.runNode', {
        pageId: page.id,
        nodeId,
        promptOverride: finalPrompt
      });
      if (activePage()?.id === page.id) ui.snap = result;
      // 仅在后端确认派发成功后才清空草稿，失败时完整保留用户已输入文本
      if ((readDraft(key) ?? finalPrompt).trim() === finalPrompt) storeDraft(key,null);
      const afterInp = document.querySelector(`[data-prompt-node="${CSS.escape(nodeId)}"]`);
      if (afterInp && !readDraft(key)) afterInp.value = '';
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
      return;
    } finally {
      ui.busyNodes.delete(nodeId);
      renderAll(true);
    }
    if (activePage()?.id === page.id && ui.inspectorNodeId === previousInspector) await openNodeChat(nodeId);
  }

  /* ================= 右侧悬浮对话检视器（支持工具聚合、系统条区分、竞态保护） ================= */
