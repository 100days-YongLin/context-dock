  let draggingTask = false;

  function syncWorkspace(page) {
    if (!page) return;
    byId('ins-close-btn').setAttribute('aria-label','返回任务');
    if (!ui.linkingFromId) {
      byId('stage').querySelector('.work-hint').textContent = '拖动卡片调整位置，拖入文件、飞书或 GitHub 链接作输入，右端圆点拉线连接子任务或下游目标';
    }
    if (ui.inspectorOpen && !page.nodes.some(n => n.id === ui.inspectorNodeId)) closeInspector();
    const current = page.nodes.find(n => n.id === ui.inspectorNodeId);
    if (ui.inspectorOpen && current) showTaskDetails(page,current);
  }

  function editTask(id,session = null) {
    const page = activePage();
    const node = session || page?.nodes.find(n => n.id === id);
    if (!node) return;
    const key = draftKey(id,'chat');
    const host = session ? session.host : node.sessionHost;
    const chat = node.orcaSessionId && ui.snap.orcaSessions?.find(s =>
      s.host === host && s.orcaSessionId === node.orcaSessionId && s.kind === 'chat');
    const original = session ? '' : readDraft(key) ?? (node.orcaSessionId ? '' : node.prompt || '');
    openModal(`<div class="picker-head"><strong>编辑任务</strong><button class="mini-tool" data-action="close-modal" aria-label="关闭">${ICONS.close}</button></div>
      <label for="task-name">任务名称</label><input class="finder" id="task-name" value="${esc(node.title)}">
      ${node.orcaSessionId ? renameOption(chat?.host,'会话') : ''}
      <label for="task-note">任务备注 · 不发送给 AI</label>
      <input id="task-note" class="finder" maxlength="500" placeholder="可选，显示在卡片标题下方" value="${esc(node.note || '')}">
      ${node.planId ? '' : session ? '<small>保存后将此对话关联到 MindFlow 任务，不会发送消息。</small>' : `
      <label for="task-text">${node.orcaSessionId ? '下一条指令草稿' : '启动指令'}</label>
      <textarea class="finder" rows="4" id="task-text">${esc(original)}</textarea>
      ${node.orcaSessionId && node.prompt ? '<button id="reuse-prompt" class="mini-tool">填入上次指令</button>' : ''}
      <small>${node.orcaSessionId ? '草稿只保存在本标签页。' : '启动指令随任务保存。'}保存后不会自动发送。</small>`}
      <div class="picker-head"><button class="icon-pill-btn" data-action="close-modal">取消</button>
      <button class="icon-pill-btn primary" id="save-task">保存</button></div>`);
    const name = byId('task-name');
    const sync = byId('sync-orca');
    // Existing task aliases may predate sync. A note-only edit must never push one.
    if (sync) {
      sync.checked = false;
      let chosen = false;
      sync.onchange = () => { chosen = true; };
      name.oninput = () => { if (!chosen) sync.checked = name.value.trim() !== node.title; };
    }
    const text = byId('task-text');
    const save = byId('save-task');
    if (byId('reuse-prompt')) byId('reuse-prompt').onclick = () => {
      text.value = node.prompt;
      text.focus();
    };
    name.focus();
    name.select();
    name.onkeydown = e => { if (e.key === 'Enter' && !e.isComposing) save.click(); };
    save.onclick = () => runUiTask(async () => {
      if (!name.value.trim()) { name.focus(); return showToast('请填写任务名称'); }
      const prompt = text?.value ?? original;
      const note = byId('task-note').value.trim();
      save.disabled = true;
      try {
        const changes = {title:name.value.trim(),note};
        if (sync?.checked && changes.title !== chat.title) {
          Object.assign(changes,{syncOrca:true,expectedSessionId:node.orcaSessionId,expectedHost:host});
          save.textContent = '同步中…';
        }
        const input = session
          ? {op:'importSession',orcaSessionId:session.orcaSessionId,host:session.host,agent:session.agent,
            model:session.model || '',workDir:session.workDir,editLabel:true}
          : {op:'updateNode',nodeId:id,...(!node.orcaSessionId && prompt !== original ? {prompt} : {})};
        if (!session && !changes.syncOrca) {
          closeModal();
          updateTaskOptimistically(ui.snap.pages.find(p=>p.id===page.id),id,{...changes,...('prompt' in input ? {prompt} : {})});
        } else {
          const result = await callHub('mindflow.mutate',{pageId:page.id,...input,...changes});
          if (activePage()?.id === page.id) ui.snap = result;
          if (changes.syncOrca) showToast('已同步到 Orca');
          if (save.isConnected) closeModal();
          renderAll(true);
        }
        if (prompt !== original) {
          storeDraft(key,prompt);
          if (composer.dataset.key === key) { composer.value = prompt; resizeComposer(composer);updateSendAvailability(); }
        }
      } finally { save.textContent = '保存'; save.disabled = false; }
    });
  }

  function openSpawnSubagentModal(nodeId) {
    const page = activePage();
    const parent = page?.nodes.find((n) => n.id === nodeId);
    if (!page || !parent) return;
    const hostId = parent.sessionHost || parent.host || page.projectHost || 'auto';
    const hostMeta = findHostMeta(hostId);
    const keys = hostMeta.modelKeys;
    const models = (ui.snap?.catalog?.models || []).filter((m) => !keys?.length || keys.includes(m.value));
    const preferred =
      models.find((m) => m.value === 'codex::gpt-6.3-astra')?.value ||
      models.find((m) => m.agent === 'codex')?.value ||
      models[0]?.value ||
      'codex::gpt-6.3-astra';
    const defaultTitle = `执行 · ${String(parent.title || '子任务').slice(0, 32)}`;
    const defaultPrompt = parent.lastAssistantMessage
      ? '请按上级任务已确认的规划方案直接执行实现，并进行完整自测，完成后归档改动文件与验证结论。'
      : '';

    openModal(`<div class="picker-head"><strong>从「${esc(parent.title)}」派生子代理执行</strong><button class="mini-tool" data-action="close-modal" aria-label="关闭">${ICONS.close}</button></div>
      <small>将在画布右侧自动引出一条标注子代理模型的分支连线，继承当前任务上下文与产出并立即启动。</small>
      <label for="subagent-model">执行子代理模型</label>
      <select class="finder" id="subagent-model">
        ${models.map((m) => `<option value="${esc(m.value)}" ${m.value === preferred ? 'selected' : ''}>${esc(stripLeadingEmoji(m.label))}</option>`).join('')}
      </select>
      <label for="subagent-title">子代理任务标题</label>
      <input class="finder" id="subagent-title" maxlength="100" value="${esc(defaultTitle)}">
      <label for="subagent-prompt">执行指令</label>
      <textarea class="finder" rows="4" id="subagent-prompt" placeholder="例如：按上级规划方案完成代码实现与测试验证">${esc(defaultPrompt)}</textarea>
      <div class="picker-head"><button class="icon-pill-btn" data-action="close-modal">取消</button>
      <button class="icon-pill-btn primary" id="launch-subagent-btn">${ICONS.bolt} 立即派生执行</button></div>`);

    const btn = byId('launch-subagent-btn');
    const promptEl = byId('subagent-prompt');
    const titleEl = byId('subagent-title');
    const modelEl = byId('subagent-model');
    promptEl.focus();
    btn.onclick = () => runUiTask(async () => {
      const prompt = promptEl.value.trim();
      if (!prompt) {
        promptEl.focus();
        return showToast('请填写子代理执行指令');
      }
      const title = titleEl.value.trim() || defaultTitle;
      const modelVal = modelEl.value || preferred;
      btn.disabled = true;
      btn.textContent = '正在派生…';
      try {
        const res = await callHub('mindflow.spawnSubagent', {
          pageId: page.id,
          parentNodeId: parent.id,
          parentSessionId: parent.orcaSessionId || '',
          workDir: parent.workDir || page.workDir || '',
          host: hostMeta.id || parent.host,
          modelQuery: modelVal,
          title,
          prompt
        });
        if (res?.snapshot) ui.snap = res.snapshot;
        else await reloadSnapshot(true);
        if (btn.isConnected) closeModal();
        renderAll(true);
        if (res?.childNodeId && activePage()?.id === page.id) {
          locateTask(res.childNodeId);
        }
        showToast(`已引出子代理「${res?.modelLabel || modelVal}」开始执行`);
      } finally {
        btn.disabled = false;
        btn.innerHTML = `${ICONS.bolt} 立即派生执行`;
      }
    });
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

  function bindMove(card,page) {
    const node = page.nodes.find(n => n.id === card.dataset.nodeId);
    card.addEventListener('pointerdown',e => {
      if (e.button !== 0 || !e.isPrimary || draggingTask) return;
      if (e.target.closest('.resource-tools,.card-hover-tools,.link-port,.unlink-port')) return;
      const start = (node.freePosition && !card.classList.contains('free-resource') ? null : node.offset) || {x:0,y:0};
      let position, moved = false;
      const oldTransform = card.style.transform;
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
        card.style.transform = `translate(${position.x}px,${position.y}px)`;
        drawEdges();
      };
      const finish = ev => {
        if (ev.pointerId !== e.pointerId) return;
        window.removeEventListener('pointermove',move);
        window.removeEventListener('pointerup',finish);
        window.removeEventListener('pointercancel',finish);
        if (!moved) return;
        draggingTask = false;
        card.classList.remove('moving');
        card.addEventListener('click',stopClick,true);
        function stopClick(event) { event.preventDefault(); event.stopImmediatePropagation(); }
        setTimeout(() => card.removeEventListener('click',stopClick,true),0);
        if (ev.type === 'pointercancel') {
          card.style.transform = oldTransform;
          drawEdges();
          return;
        }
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
          ${hiddenOutCount > 0 ? `<button class="rail-more-btn" data-action="toggle-expand-out" data-node-id="${esc(node.id)}">+${hiddenOutCount} 项</button>` : ''}
          ${outExpanded && outputs.length > 4 ? `<button class="rail-more-btn" data-action="toggle-expand-out" data-node-id="${esc(node.id)}">收起</button>` : ''}
        </div>`
      : '';
  }

  function showTaskDetails(page,node) {
    const id = esc(node.id);
    const host = findHostMeta(node.host);
    const model = findModelMeta(node.agent,node.model);
    const parent = page.nodes.find(n => n.id === node.parentId);
    const relay = node.orcaSessionId && (effortRelay(node) || Boolean(node.launchedModel && node.model && node.launchedModel !== node.model)
      || (node.launchedAgent && node.launchedAgent !== node.agent)
      || (node.sessionHost && node.sessionHost !== node.host)
      || (node.launchedHost && !['auto','local',node.host].includes(node.launchedHost)));
    const inputs = node.inputs || [];
    const inExpanded = ui.expandedInputs.has(node.id);
    const inherited = inputs.filter(i=>i.kind==='output');
    const grouped = inherited.length>1;
    const direct = grouped && !inExpanded ? inputs.filter(i=>i.kind!=='output') : inputs;
    const shownInputs = inExpanded ? inputs : direct.slice(0, 4);
    const hiddenInCount = direct.length - shownInputs.length;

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
    byId('ins-title').textContent = node.title;
    document.querySelector('.compose').hidden=Boolean(node.planId);
    byId('ins-orca-btn').hidden=Boolean(node.planId);
    const copySidBtn = byId('ins-copy-sid-btn');
    if (copySidBtn) {
      copySidBtn.hidden = !node.orcaSessionId;
      copySidBtn.dataset.nodeId = node.id;
      copySidBtn.dataset.orcaSid = node.orcaSessionId || '';
      copySidBtn.title = node.orcaSessionId
        ? `复制 orca_session_id:${node.orcaSessionId}（粘贴到其他对话即可让 AI 自动去读）`
        : '';
    }
    const children = page.nodes.filter(c=>c.kind!=='resource' && c.parentId === node.id);
    const countResources = ids=>page.nodes.filter(r=>r.kind==='resource' && ids?.includes(r.id)).length;
    const summary = [['下属',children.length],['输入',countResources(node.upstreamIds)],
      ['输出',countResources(node.downstreamIds)],['产出',outputs.length]]
      .filter(([,count])=>count).map(([label,count])=>label+' '+count).join(' · ');
    const roles = ui.insMetaOpen && children.length ? `<span class="ins-meta-key">下属 · ${children.length}</span>
      <div class="ins-meta-vals child-roles">
      ${children.map(c=>{
        const state = cardStatus(c,taskHost(c,page),findNodePlan(c),page).dot;
        const info = [c.agent,c.model || '默认',c.sessionHost || c.host || page.projectHost || 'local'].filter(Boolean).join(' · ');
        return `<button class="mini-tool" data-action="open-node-chat" data-node-id="${esc(c.id)}" title="${esc(info)}">
          <span class="dot ${state}"></span><span>${esc(c.title || '子任务')}</span></button>`;
      }).join('')}
    </div>` : '';
    const rows = !ui.insMetaOpen ? '' : roles + resourceChips(page,node) + renderOutputRail(node,outputs);
    const status=cardStatus(node,taskHost(node,page),findNodePlan(node),page);
    const detail = `<div class="detail-actions">
      <span class="ins-state-badge ${status.state}"><span class="dot ${status.dot}${status.state==='working'?' run-orbit':''}"></span>${esc(status.label)}</span>
      ${parent ? `<button class="mini-tool parent-task" data-action="open-node-chat" data-node-id="${esc(parent.id)}">↑ ${esc(parent.title)}</button><button class="mini-tool" data-action="unlink-parent" data-node-id="${id}" title="断开与上级任务的连线">断开</button>` : ''}
      ${node.planId?`<button class="mini-tool" data-action="edit-plan" data-node-id="${id}">编辑派活</button>`:''}
      <button class="mini-tool" data-action="open-spawn-subagent" data-node-id="${id}" title="从当前任务引出子代理连线并立即执行（默认 GPT-6.3-Astra）">${ICONS.bolt} 派生子代理</button>
      <button class="mini-tool" data-action="spawn-child-branch" data-node-id="${id}" title="继承当前已有产出，不会自动执行">${ICONS.branch} 新建子任务</button>
      ${summary ? `<button class="mini-tool ins-meta-toggle" data-action="toggle-ins-meta" aria-expanded="${ui.insMetaOpen}" title="${summary}"><span>${summary}</span>${ui.insMetaOpen?'▾':'▸'}</button>` : ''}
      ${page.nodes.length > 1 || node.planId ? `<button class="mini-tool danger" data-action="remove-node" data-node-id="${id}">删除</button>` : ''}
    </div>${rows?`<div class="ins-meta-grid">${rows}</div>`:''}`;
    if (byId('task-details').dataset.sig !== detail) {
      byId('task-details').innerHTML = detail;
      byId('task-details').dataset.sig = detail;
      bindOutputs(page);
    }
    const controls = `<button class="tactile-pill" data-action="open-model-popover" data-node-id="${id}" title="${esc(model.cleanLabel)}">${ICONS.spark}<span>${esc(model.cleanLabel)}</span>${ICONS.chevDown}</button>
      ${model.efforts?.length?`<button class="tactile-pill effort-pill" data-action="open-effort-popover" data-node-id="${id}" title="调节模型思考强度 (Reasoning Effort)">${ICONS.gauge}<span>${effortLabels[node.effort || model.defaultEffort] || 'Medium'}</span>${ICONS.chevDown}</button>`:''}
      <button class="tactile-pill" data-action="open-host-popover" data-node-id="${id}"><i class="dot ${host.online ? 'online':'offline'}"></i><span>${esc(stripLeadingEmoji(host.label))}${host.online ? '' : ' · 离线'}</span>${ICONS.chevDown}</button>`;
    const missing = node.launchOptions?.modelMissing && (!node.orcaSessionId || relay);
    const note = byId('relay-note');
    note.hidden = !relay && !missing;
    note.textContent = missing ? host.label+' 未列出 '+node.model+'，请点击下方模型重新选择。'
      : '将在 '+host.label+' 以新模型/强度新建会话接力。';
    const destination = byId('target-project');
    destination.hidden = !node.launchOptions?.needsProject;
    if (!destination.hidden) {
      const projects = ui.snap.catalog.projects.filter(p=>p.hostId===host.id);
      const signature = JSON.stringify([page.id,node.id,host.id,projects.map(p=>[p.title,p.workDir])]);
      if (destination.dataset.sig !== signature) {
        destination.dataset.sig = signature;
        destination.replaceChildren(new Option('选择 '+host.label+' 的项目 · 不会同步本机文件',''),
          ...projects.map(p=>new Option(p.title+' · '+p.workDir,p.workDir)));
      }
    }
    const add = byId('add-chat-context');
    add.dataset.nodeId = node.id;
    add.innerHTML = ICONS.plus;

    for (const [element,html] of [[byId('ins-meta'),controls],[byId('task-inputs'),inputsHtml]]) {
      if (element.dataset.sig !== html) { element.innerHTML = html; element.dataset.sig = html; }
    }
    if (typeof renderQueueTray === 'function') renderQueueTray(page, node);
    composer.placeholder = node.orcaSessionId
      ? '随心输入，@ 引用文件，支持粘贴或拖入任意文件/图片…'
      : '写下任务指令，@ 引用文件，支持粘贴或拖入任意文件…';
    const isSessionActive = Boolean(
      node.orcaSessionId &&
      !relay &&
      (['working', 'waiting', 'blocked'].includes(node.liveState) || ui.busyNodes.has(node.id))
    );
    const send = byId('ins-send-btn');
    const steerBtn = byId('ins-steer-btn');
    const launchBusyBlock = !node.orcaSessionId && ui.busyNodes.has(node.id);
    send.dataset.blocked = String(!!missing || launchBusyBlock || !host.online || !!ui.snap.remoteUnavailable);
    if (steerBtn) {
      steerBtn.hidden = !isSessionActive;
    }
    updateSendAvailability();
    const label = launchBusyBlock
      ? '启动中'
      : relay
        ? '新会话接力'
        : isSessionActive
          ? '加入待发队列'
          : node.orcaSessionId
            ? '发送'
            : '启动任务';
    send.title = isSessionActive
      ? '加入待发队列 (Enter) · 当前轮结束后自动发送；按 ⌘Enter 或点「插队」立即插入当前轮'
      : label + ' · Enter 发送，Shift + Enter 换行';
    send.setAttribute('aria-label', label);
    send.innerHTML = launchBusyBlock ? ICONS.spinner : relay ? ICONS.relay : isSessionActive ? ICONS.stack : ICONS.arrowUp;
  }

  function bindInspectorResizer(handle,stage,drawer) {
    let pointer = null, width;
    function update(value) {
      const max = Math.max(320,Math.floor(stage.getBoundingClientRect().width-260));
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
      stage.classList.add('resizing-chat');
    };
    handle.onpointermove = e=>{
      if (pointer===e.pointerId) update(stage.getBoundingClientRect().right-e.clientX);
    };
    handle.onpointerup = handle.onpointercancel = handle.onlostpointercapture = e=>{
      if (pointer!==e.pointerId) return;
      pointer=null;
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
      const observer = new ResizeObserver(()=>update());
      observer.observe(stage);
      observer.observe(drawer);
    }
  }
  bindInspectorResizer(byId('inspector-resizer'),byId('stage'),byId('inspector'));
