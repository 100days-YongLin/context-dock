  function toggleFeishuForm(force) {
    const form = document.getElementById('feishu-inline-form');
    const next = typeof force === 'boolean' ? force : !form.classList.contains('open');
    form.classList.toggle('open', next);
    if (next) document.getElementById('feishu-url-input').focus();
  }

  async function submitFeishuUrl() {
    if (ui.feishuBusy) return;
    const inp = document.getElementById('feishu-url-input');
    const btn = document.getElementById('feishu-submit-btn');
    const url = inp.value.trim();
    if (!url) {
      inp.focus();
      return;
    }
    ui.feishuBusy = true;
    btn.disabled = true;
    btn.innerHTML = `${ICONS.spinner}<span>同步中</span>`;
    try {
      showToast('正在同步飞书文档至 PromptRules 素材架…');
      const res = await callHub('feishu.addUrl', { nodeId: '_global', url });
      inp.value = '';
      toggleFeishuForm(false);
      if (res && Array.isArray(res.pages)) {
        ui.snap = res;
        renderAll(true);
      } else {
        await reloadSnapshot(true);
      }
      showToast('已加入素材库，请从「添加资料」选择挂载');
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      ui.feishuBusy = false;
      btn.disabled = false;
      btn.textContent = '接入';
    }
  }

  document.getElementById('feishu-url-input').addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && !ev.isComposing) {
      ev.preventDefault();
      void submitFeishuUrl();
    } else if (ev.key === 'Escape') {
      toggleFeishuForm(false);
    }
  });

  /* ================= 模态框：工作区与设备选择 ================= */
  function openAddWorkspaceModal(preselectedGroup = '') {
    if (!ui.snap?.pages || !ui.snap.catalog) return showToast('正在读取工作区，请稍后再试');
    const sorted = projectGroups(ui.snap).flatMap(group => group.items.map(item => ({...item,group:group.label})));
    window._sortedModalProjects = sorted;
    const current = !ui.activeOverview && sorted.find(item=>item.page?.id === activePage()?.id);
    const currentLabel = current?.label || activePage()?.title;
    const hostOptionsHtml = workspaceHosts(ui.snap.nativeOnly?ui.snap.defaultWorker:undefined);
    const selectedGroup = preselectedGroup || current?.currentGroupKey || 'custom';

    openModal(`
      ${formHead('打开工作区','flow')}
      <div class="mf-body workspace-picker">
        <section class="mf-section">
          <input data-autofocus id="project-query" class="finder" placeholder="搜索项目、子项目或路径" aria-label="搜索项目" />
          ${!sorted.some(item=>item.dir)?'<small>暂无项目目录。请在下方指定已有的项目目录。</small>':''}
          <small id="project-more" hidden></small>
          <div class="proj-grid">
            ${sorted.map((item,idx) => `
              <button class="proj-item" data-action="create-page-from-project" data-proj-idx="${idx}">
                <span style="min-width:0;text-align:left">
                  <b>${esc(item.label)}</b><span class="host-chip">${esc(item.group)}</span>
                  <small>${esc(item.project?.displayWorkDir || item.dir || '未指定目录 · 将使用默认目录')}</small>
                </span>
                <span style="white-space:nowrap;color:var(--accent-fg)">${item===current ? '当前' : item.page ? '切换' : '打开'}</span>
              </button>`).join('')}
          </div>
        </section>
        ${current && ui.snap.pages.length>1 ? `<section class="mf-section">
          <div class="mf-secondary">
            <strong>当前工作区 · ${esc(currentLabel)}</strong>
            <button class="icon-pill-btn" data-action="merge-page" data-page-id="${esc(current.page.id)}">合并到…</button>
            <button class="mf-danger-btn" data-action="remove-page" data-page-id="${esc(current.page.id)}">移除当前工作区</button>
          </div>
        </section>` : ''}
        <section class="mf-section">
          <strong>新建子项目工作区</strong>
          <div class="mf-compute">
            <label>工作目录<input aria-describedby="ws-dir-hint" id="custom-ws-dir" class="field-input" placeholder="已有目录的完整路径"></label>
            ${hostOptionsHtml ? `<label>运行设备<select id="custom-ws-host" class="field-input">${hostOptionsHtml}</select></label>` : ''}
          </div>
          <div class="client-bar">
            <button type="button" class="icon-pill-btn" id="ws-pick-dir" hidden>选择文件夹…</button>
            <label><input type="checkbox" id="ws-default-dir"> 使用默认目录</label>
          </div>
          <small id="ws-dir-hint" role="status"></small>
          <div class="mf-compute">
            ${groupFields('custom-ws-group','custom-ws-new-group',selectedGroup)}
            <label>标签名称<input maxlength="100" id="custom-ws-title" class="field-input" placeholder="如：论文实验"></label>
          </div>
        </section>
      </div>
      <footer class="mf-foot">
        ${formCancel}<button class="icon-pill-btn primary" data-action="create-custom-page">新建</button>
      </footer>
    `);

    bindGroupFields('custom-ws-group','custom-ws-new-group');
    const dir=byId('custom-ws-dir'), host=byId('custom-ws-host'), title=byId('custom-ws-title');
    const pick=byId('ws-pick-dir'), fallback=byId('ws-default-dir'), hint=byId('ws-dir-hint');
    const create=byId('modal-panel').querySelector('[data-action="create-custom-page"]');
    const localTarget=()=>attachmentTarget({projectHost:host?.value}).native &&
      (ui.snap.hubMode!=='remote-bridged' || host?.value===ui.snap.hubConfig?.workerId);
    let suggestedTitle='';
    function updateDirectory() {
      const path=directoryKey(dir.value);
      const native=localTarget();
      pick.hidden=!native;
      if (dir.value.trim()) fallback.checked=false;
      fallback.disabled=pick.disabled || Boolean(dir.value.trim());
      hint.textContent=fallback.checked?'任务将在默认目录运行，可能读不到项目文件。':
        path?'请确认该目录在运行设备上存在，且包含要处理的项目文件。':
        native?'选择包含项目文件的文件夹，或粘贴完整路径。':'填写运行设备上的完整路径。项目文件不会自动同步。';
    }
    create.onclick=event=>{
      if (!pick.disabled && (directoryKey(dir.value) || fallback.checked)) return;
      event.stopPropagation();
      dir.focus();
      hint.textContent='请先指定项目目录，或勾选「使用默认目录」。';
    };
    dir.oninput=fallback.onchange=updateDirectory;
    if (host) host.onchange=()=>{
      dir.value='';
      if (title.value===suggestedTitle) title.value='';
      fallback.checked=false;
      updateDirectory();
    };
    pick.onclick=async()=>{
      if (!localTarget() || pick.disabled || create.disabled) return;
      pick.disabled=dir.disabled=fallback.disabled=true;
      updateDirectory();
      if (host) host.disabled=true;
      hint.textContent='请在本机选择项目文件夹…';
      let failed=false;
      try {
        const result=await callHub('vault.pickFolder',{mode:'folder',prompt:'选择包含项目文件的工作目录'});
        if (!pick.isConnected || !localTarget() || result?.cancelled || !result?.path) return;
        dir.value=result.path;
        if (!title.value.trim() || title.value===suggestedTitle) {
          suggestedTitle=directoryKey(result.path).split('/').pop().slice(0,title.maxLength);
          title.value=suggestedTitle;
        }
      } catch { failed=true; }
      finally {
        if (pick.isConnected) {
          pick.disabled=dir.disabled=false;
          if (host) host.disabled=false;
          updateDirectory();
          if (failed) hint.textContent='未能获取目录，请重试或手动粘贴完整路径。';
        }
      }
    };
    updateDirectory();
    const query = byId('project-query');
    const grid=byId('modal-panel').querySelector('.proj-grid'), more=byId('project-more');
    function updateHint() {
      const count=grid.querySelectorAll('.proj-item:not([hidden])').length;
      more.hidden=count>0 && grid.scrollHeight<=grid.clientHeight;
      more.textContent=count?'共 '+count+' 个工作区，可滚动查看':'没有匹配的工作区，请换个关键词。';
    }
    updateHint();
    query.oninput = () => {
      const key = query.value.trim().normalize('NFC').toLowerCase();
      document.querySelectorAll('[data-proj-idx]').forEach((button,i) => {
        const item = sorted[i];
        button.hidden = ![item.group,item.label,item.original,item.dir,item.project?.fullName,item.page?.title]
          .join(' ').normalize('NFC').toLowerCase().includes(key);
      });
      updateHint();
    };
    document.querySelectorAll('#custom-ws-title, #custom-ws-dir, #custom-ws-new-group').forEach((el) => {
      el.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' && !ev.isComposing) {
          ev.preventDefault();
          create.click();
        }
      });
    });
  }

  async function createCustomPage() {
    const title = document.getElementById('custom-ws-title')?.value.trim() || '新工作区';
    const workDir = document.getElementById('custom-ws-dir')?.value.trim() || '';
    const host = document.getElementById('custom-ws-host')?.value || '';
    const target = groupSelection('custom-ws-group','custom-ws-new-group');
    const create = document.querySelector('[data-action="create-custom-page"]');
    if (create.disabled) return;
    create.disabled = true;
    try {
      ui.snap = await callHub('mindflow.mutate', { op: 'addPage', title, workDir, host, ...target });
      if (create.isConnected) closeModal();
      displayPage(ui.snap.activePageId);
    } finally { create.disabled = false; }
  }

  async function openHubModal() {
    let cfg=ui.snap?.hubConfig || {};
    try { cfg=await callHub('mindflow.getHubConfig',{}) || cfg; }
    catch {
      if (!ui.snap) return showToast('暂时无法获取设备设置，请稍后重试');
    }
    showDeviceManager(cfg);
  }

  /* ================= 统一事件委托中枢（零行内 onclick 字符串拼接） ================= */
  function bindQueueReorder(tray) {
    tray.addEventListener('keydown',e=>{
      if (!e.altKey || !['ArrowUp','ArrowDown'].includes(e.key) || !e.target.matches('.queue-card')) return;
      e.preventDefault();
      if (tray.classList.contains('reordering-queue')) return;
      const page = activePage(), node = page?.nodes.find(n=>n.id===ui.inspectorNodeId);
      const id = e.target.dataset.qid;
      const from = node?.messageQueue?.findIndex(q=>q.id===id);
      if (from>=0) void moveQueueItem(page,node,id,from+(e.key==='ArrowUp'?-1:1));
    });

    tray.addEventListener('pointerdown',e=>{
      const card = e.target.closest('.queue-card.movable');
      if (!card || e.button!==0 || !e.isPrimary || e.target.closest('.queue-ops')) return;
      if (e.pointerType==='touch' && !e.target.closest('.queue-idx')) return;
      const list=card.closest('.queue-scroll');
      const cards = [...tray.querySelectorAll('.queue-card')];
      const from = cards.indexOf(card), key = tray.dataset.key;
      let y = e.clientY, to = from, marker, frame, dragging = false;
      function indicate() {
        marker?.classList.remove('drop-before','drop-after');
        const slot = cards.findIndex(row=>{
          const rect = row.getBoundingClientRect();
          return y < rect.top+rect.height/2;
        });
        const index = slot<0 ? cards.length : slot;
        to = index>from ? index-1 : index;
        marker = cards[index] || cards.at(-1);
        if (to!==from) marker.classList.add(slot<0?'drop-after':'drop-before');
      }
      function scroll() {
        if (!card.isConnected || key!==tray.dataset.key || !ui.inspectorOpen) return finish();
        const {top,bottom} = list.getBoundingClientRect();
        const speed = y<top+24 ? y-top-24 : y>bottom-24 ? y-bottom+24 : 0;
        const before = list.scrollTop;
        list.scrollTop += Math.max(-10,Math.min(10,speed/3));
        if (list.scrollTop!==before) indicate();
        frame = requestAnimationFrame(scroll);
      }
      function move(ev) {
        if (ev.pointerId!==e.pointerId) return;
        y = ev.clientY;
        if (!dragging) {
          if (Math.abs(y-e.clientY)<5) return;
          dragging = true;
          tray.classList.add('reordering-queue');
          card.classList.add('dragging');
          frame = requestAnimationFrame(scroll);
        }
        indicate();
      }
      function finish(ev) {
        if (ev && ev.pointerId!==e.pointerId) return;
        card.onpointermove = card.onpointerup = card.onpointercancel = card.onlostpointercapture = null;
        if (!dragging) return;
        cancelAnimationFrame(frame);
        if (ev?.type==='pointerup') { y=ev.clientY; indicate(); }
        marker?.classList.remove('drop-before','drop-after');
        card.classList.remove('dragging');
        tray.classList.remove('reordering-queue');
        const page = activePage(), node = page?.nodes.find(n=>n.id===ui.inspectorNodeId);
        if (!node || JSON.stringify([page.id,node.id])!==key) return;
        const unchanged = node.messageQueue?.length===cards.length &&
          cards.every((row,i)=>row.dataset.qid===node.messageQueue[i].id);
        if (ev?.type==='pointerup' && to!==from && unchanged) {
          void moveQueueItem(page,node,card.dataset.qid,to);
        } else {
          renderQueueTray(page,node);
          if (!unchanged && ev?.type==='pointerup') showToast('待发队列已更新，请重新拖动');
        }
      }
      card.setPointerCapture(e.pointerId);
      card.onpointermove = move;
      card.onpointerup = card.onpointercancel = card.onlostpointercapture = finish;
    });
  }
  if (queueTray) bindQueueReorder(queueTray);

  document.addEventListener('contextmenu',ev=>{
    const card=ev.target.closest('#map-area .wf-node:not(.resource-node)');
    const row=card?.querySelector('.task-row[data-action="open-node-chat"]');
    if (!row || ev.defaultPrevented) return;
    const pageId=card.closest('.overview-partition')?.dataset.pageId || activePage()?.id;
    const task=ui.snap?.pages.find(p=>p.id===pageId)?.nodes.find(n=>n.id===row.dataset.nodeId);
    if (!task || task.kind==='resource') return;
    ev.preventDefault();
    if (ui.linkingFromId) cancelLinkMode();
    closeDropCreate();
    const rect=row.getBoundingClientRect();
    const point=ev.clientX || ev.clientY?{left:ev.clientX,top:ev.clientY,bottom:ev.clientY}:rect;
    openPopMenuAt(row,'task-menu:'+pageId+':'+task.id,
      `<div class="pop-group-label task-publish-title">${esc(displayTaskTitle(task))}</div>
       <button type="button" class="pop-item" data-action="publish-feishu" data-page-id="${esc(pageId)}" data-node-id="${esc(task.id)}">发布到飞书 ${ICONS.botBadge}</button>`,point);
  });

  let lastSendPointer;
  document.addEventListener('click', async (ev) => {
    if (ev.target.closest('[data-action="retry-hub-connect"]')) return void reloadSnapshot(true);
    if (ui.linkingFromId) {
      if (ev.target.closest('.link-port,.in-port')) return;
      const targetCard = ev.target.closest('.wf-node');
      if (targetCard && targetCard.dataset.nodeId && targetCard.dataset.nodeId !== ui.linkingFromId) {
        ev.preventDefault();
        ev.stopPropagation();
        return void runUiTask(() => finishManualLink(ui.linkingFromId, targetCard.dataset.nodeId, targetCard.closest('.overview-partition')?.dataset.pageId));
      }
      const src = activePage()?.nodes.find(n=>n.id===ui.linkingFromId);
      const input=ui.linkingInput;
      cancelLinkMode();
      if (!targetCard) return openDownstreamAt(src,ev.target,ev,input);
    }
    const webAnchor=ev.target.closest('a[data-web-link][href]');
    if (webAnchor && isOrcaFrame) {
      ev.preventDefault();
      return openExternalUrl(webAnchor.href);
    }
    const actionEl = ev.target.closest('[data-action]');
    if (actionEl) {
      const act = actionEl.dataset.action;
      if (act==='file-failure') return fileChildFailure(actionEl);
      if (act==='customize-client') return clientUI.open(actionEl.dataset.pageId,actionEl.dataset.sourceId);
      if (act==='add-target') return editDeployTarget();
      if (act==='edit-target') return editDeployTarget(resolveDeployTargets(ui.snap).find(t=>t.id===actionEl.dataset.targetId));
      if (act==='publish-feishu') {
        const page=ui.snap.pages.find(p=>p.id===actionEl.dataset.pageId);
        return publishFeishu(page,page?.nodes.find(n=>n.id===actionEl.dataset.nodeId));
      }
      if (act==='add-bot') return editBot();
      if (act==='edit-bot') return editBot(botById(actionEl.dataset.botId));
      if (act==='merge-page') return openPageMerge(actionEl.dataset.pageId);
      if (act==='enter-partition-page') return selectPage(actionEl.dataset.pageId);
      const targetPageId=actionEl.dataset.pageId || actionEl.closest('.overview-partition')?.dataset.pageId || activePage()?.id;
      if (act==='resource-details') {
        if (ui.activeOverview && targetPageId!==activePage()?.id) useOverviewOwner(targetPageId,{keepInspector:true});
        return resourceDetails(actionEl.dataset.nodeId);
      }
      if (act==='open-resource-unlink-menu') return openResourceUnlinkMenu(actionEl,targetPageId,actionEl.dataset.resourceId);
      if (act==='disconnect-resource' || act==='remove-resource') return void runUiTask(async()=>{
        const {nodeId,taskId,resourceId,direction} = actionEl.dataset;
        if (actionEl.closest('#pop-menu')) closePopMenu();
        if (act==='remove-resource' && !await askAction('移除资料节点？','仅移除卡片和连线，保留原文件、文档和所有任务。','移除',true)) return;
        await resourceMutation(targetPageId,act==='remove-resource'?'deleteNode':'unlinkResource',{nodeId,taskId,resourceId,direction});
        if (act==='disconnect-resource' && byId('res-links')) refreshResourceLinks(resourceId);
        else if (act==='remove-resource' && byId('res-links')) closeModal();
      });
      if (act === 'edit-plan') return void openPlans(actionEl.dataset.nodeId);
      if (act === 'toggle-notif-popover') return toggleNotifPopover();
      if (act === 'toggle-notif-group') {
        ev.stopPropagation();
        return toggleNotifGroup(actionEl.dataset.notifKey);
      }
      if (act === 'jump-notif') {
        ev.stopPropagation();
        return void runUiTask(() => jumpToNotification(actionEl.dataset.notifKey,actionEl.dataset.memberId));
      }
      if (act === 'dismiss-notif') {
        ev.stopPropagation();
        return dismissNotification(actionEl.dataset.notifKey);
      }
      if (act === 'clear-all-notifs') {
        ev.stopPropagation();
        return clearAllNotifications();
      }
      if (act === 'preview-inputs') {
        const node=activePage().nodes.find(n=>n.id===actionEl.dataset.nodeId);
        const text=contextHeader(node.inputs);
        const cjk=(text.match(/[\u3400-\u9fff]/g)||[]).length;
        const tokens=Math.ceil(cjk+(text.length-cjk)/3.5);
        return openModal(`<div class="picker-head"><strong>任务资料 · 约 ${tokens.toLocaleString()} tokens</strong>
          <button class="mini-tool" data-action="close-modal" aria-label="关闭">${ICONS.close}</button></div>
          <small>仅估算本任务挂载的摘要和引用，不含对话历史、全局规则及文件正文。跨设备不会自动复制文件。</small>
          <pre class="res-preview">${esc(text)}</pre>`);
      }
      if (act === 'browse-inputs') return browseInputs(actionEl.dataset.nodeId);
      if (act === 'toggle-theme') return toggleTheme();
      if (act === 'edit-session') {
        const {session,host} = actionEl.dataset;
        const hit = projectSessions(activePage()).find(s=>s.orcaSessionId===session && s.host===host);
        if (hit) editTask(null,hit);
        return;
      }
      if (act==='background-browser') return insertBrowserDraft(actionEl);
      if (act === 'edit-task') return editTask(actionEl.dataset.nodeId || ui.inspectorNodeId);
      if (act === 'open-spawn-subagent') return openSpawnSubagentModal(actionEl.dataset.nodeId || ui.inspectorNodeId);
      if (act === 'reset-layout') return void runUiTask(() => moveTask(activePage().id,{reset:true}));
      if (act === 'add-link') { closeModal(); return toggleFeishuForm(true); }
      if (act === 'open-add-workspace') return openAddWorkspaceModal();
      if (act === 'open-hub-modal') {
        if (byId('sync-note').open && modal.open) {
          modal.close();
          if (byId('hub-url-inp')) return modal.showModal();
        }
        return void runUiTask(openHubModal);
      }
      if (act === 'open-feishu-root') {
        const url = ui.snap?.feishuRootFolder?.url?.trim();
        if (!url) return showToast('尚未配置飞书知识库，可点击「＋ 飞书链接」添加资料');
        return openExternalUrl(url);
      }
      if (act === 'open-external-url') {
        ev.stopPropagation();
        return openExternalUrl(actionEl.dataset.url || '');
      }
      if (act === 'toggle-feishu-form') return toggleFeishuForm();
      if (act === 'close-feishu-form') return toggleFeishuForm(false);
      if (act === 'submit-feishu-url') return void submitFeishuUrl();
      if (act === 'add-root-task') return void runUiTask(addRootTask);
      if (act === 'zoom-out') return stepZoom(-0.12);
      if (act === 'zoom-in') return stepZoom(0.12);
      if (act === 'zoom-reset') return resetViewport();
      if (act === 'close-inspector') return closeInspector();
      if (act==='direct-handoff' || act==='new-handoff') {
        closePopMenu();
        const source=activePage()?.nodes.find(n=>n.id===actionEl.dataset.nodeId);
        if (ui.snap.nativeOnly && source?.orcaSessionId && !isDirectTask(source))
          return openHostPopover(byId('ins-meta').querySelector('[data-action=open-host-popover]') || actionEl,source.id);
        if (source?.orcaSessionId) openTaskModal(isDirectTask(source)?'new-handoff':'direct-handoff',source);
        return;
      }
      if (act === 'copy-orca-id') {
        ev.stopPropagation();
        const page = activePage();
        const targetNode = page?.nodes?.find(n => n.id === (actionEl.dataset.nodeId || ui.inspectorNodeId));
        const sid = String(actionEl.dataset.orcaSid || targetNode?.orcaSessionId || '').trim();
        if (isDirectTask(targetNode) || isDirectTask({orcaSessionId:sid})) return;
        if (!sid) return showToast('当前任务尚未绑定 Orca 会话，启动后即可复制');
        const token = sid.startsWith('orca_session_id:') ? sid : `orca_session_id:${sid}`;
        void copyText(token, `已复制 ${token.slice(0, 24)}…（可粘贴到其他对话引用）`);
        if (actionEl.id === 'ins-copy-sid-btn') {
          actionEl.innerHTML = `${ICONS.check}<span>已复制</span>`;
          clearTimeout(actionEl._copiedTimer);
          actionEl._copiedTimer = setTimeout(() => {
            if (actionEl.isConnected) actionEl.innerHTML = `${ICONS.copy}<span>Orca ID</span>`;
          }, 1400);
        }
        return;
      }
      if (act === 'focus-in-orca') return void runUiTask(focusInOrca);
      // Clearing the composer can put Stop directly under the pointer that sent the message.
      if (ev.detail>0 && (act==='send-inspector-prompt' || act==='steer-inspector-prompt')) {
        lastSendPointer={page:activePage()?.id,node:ui.inspectorNodeId,at:ev.timeStamp,rect:actionEl.getBoundingClientRect()};
      }
      if (act === 'stop-inspector-prompt') {
        const sent=lastSendPointer;
        if (ev.detail>0 && actionEl.id==='ins-stop-btn' && sent && sent.page===activePage()?.id &&
            sent.node===ui.inspectorNodeId && ev.timeStamp-sent.at<500 &&
            ev.clientX>=sent.rect.left && ev.clientX<=sent.rect.right &&
            ev.clientY>=sent.rect.top && ev.clientY<=sent.rect.bottom) {
          sent.at=ev.timeStamp;
          return showToast('已忽略发送后的连续点击，如需停止请稍后再点');
        }
        return void stopInspectorPrompt();
      }
      if (act === 'resume-message-queue') {
        const page=activePage(), node=page?.nodes.find(n=>n.id===ui.inspectorNodeId);
        if (actionEl.disabled) return;
        if (actionEl.hasAttribute('data-stopped-resume')) {
          const shown=queueTray.mergeTarget;
          if (!queueTray.contains(actionEl) || !node?.queuePaused || node.sessionBlocked || node.liveState!=='interrupted' ||
              shown?.key!==queueKey(page.id,node.id) || shown.sid!==node.orcaSessionId || shown.revision!==node.queueRevision)
            return showToast('会话或待发队列已变化，请重新核对');
        }
        if (node?.queuePaused || node?.sessionBlocked) void resumeMessageQueue(page,node);
        return;
      }
      if (act === 'send-inspector-prompt') return void sendInspectorPrompt({ steer: false });
      if (act === 'steer-inspector-prompt') return void sendInspectorPrompt({ steer: true });
      if (act === 'close-modal') return closeModal();

      if (act === 'select-page') return void runUiTask(() => selectPage(actionEl.dataset.pageId));
      if (act === 'remove-page') {
        ev.stopPropagation();
        if (!await askAction('移除此工作区？','工作区中的 MindFlow 任务会被移除。Orca 项目和原有会话会保留。','移除工作区',true)) return;
        closeModal();
        return void runUiTask(() => removePage(actionEl.dataset.pageId));
      }
      if (act === 'open-input-target') {
        ev.stopPropagation();
        return openInputTarget(actionEl.dataset.url || '', actionEl.dataset.filePath || '');
      }
      if (act === 'detach-node-input') {
        ev.stopPropagation();
        const page = activePage();
        if (!page) return;
        return void runUiTask(async () => {
          ui.snap = await callHub('mindflow.mutate', {
            op: 'detachInput',
            pageId: page.id,
            nodeId: actionEl.dataset.nodeId,
            inputId: actionEl.dataset.inputId
          });
          renderAll(true);
        });
      }
      if (act === 'toggle-expand-in') {
        ev.stopPropagation();
        const nid = actionEl.dataset.nodeId;
        if (ui.expandedInputs.has(nid)) ui.expandedInputs.delete(nid);
        else ui.expandedInputs.add(nid);
        return renderWorkflowTrees(true);
      }
      if (act==='toggle-turn-files' || act==='toggle-ins-meta') {
        const page = activePage(), node = page?.nodes.find(n=>n.id===ui.inspectorNodeId);
        if (!node) return;
        if (act==='toggle-turn-files') {
          turnFiles.flip(page,node);
          byId('task-details').querySelector('.turn-files-trigger')?.focus({preventScroll:true});
          return;
        }
        // The archive-only label may still be awaiting the first transcript.
        if (!turnFiles.size(page,node) && cleanNodeOutputs(node.outputs).length &&
            (!ui.insMetaOpen || turnFiles.active(page,node)) && turnFiles.flip(page,node)) return;
        saveInsMetaOpen(!ui.insMetaOpen);
        showTaskDetails(page,node);
        byId('task-details').querySelector('.ins-meta-toggle')?.focus({preventScroll:true});
        return;
      }
      if (act === 'toggle-expand-out') {
        ev.stopPropagation();
        const nid = actionEl.dataset.nodeId;
        if (ui.expandedOutputs.has(nid)) ui.expandedOutputs.delete(nid);
        else ui.expandedOutputs.add(nid);
        return renderWorkflowTrees(true);
      }
      if (act === 'open-node-chat' || act === 'open-node-outputs') {
        ev.stopPropagation();
        const id=actionEl.dataset.nodeId;
        if (act==='open-node-chat') return void runUiTask(()=>openNodeChat(id));
        const same=ui.inspectorOpen && ui.inspectorNodeId===id;
        if (!same) void runUiTask(()=>openNodeChat(id));
        const page=activePage(), node=page?.nodes.find(n=>n.id===id);
        if (node && ui.inspectorNodeId===id && !turnFiles.flip(page,node)) {
          saveInsMetaOpen(!same || !ui.insMetaOpen);
          showTaskDetails(page,node);
        }
        return;
      }
      if (act === 'spawn-child-branch') {
        ev.stopPropagation();
        return void runUiTask(() => spawnChildBranch(actionEl.dataset.nodeId));
      }
      if (act === 'remove-node') {
        ev.stopPropagation();
        return void runUiTask(() => removeNode(actionEl.dataset.nodeId));
      }
      if (act==='task-parents') return openTaskParents(actionEl,targetPageId,actionEl.dataset.nodeId);
      if (act==='visit-parent') {
        closePopMenu();
        if (ui.activeOverview) useOverviewOwner(targetPageId);
        return void runUiTask(()=>openNodeChat(actionEl.dataset.nodeId));
      }
      if (act === 'unlink-parent') {
        if (actionEl.closest('#pop-menu')) closePopMenu();
        ev.stopPropagation();
        return void runUiTask(() => unlinkNodeParent(actionEl.dataset.nodeId,targetPageId,actionEl.dataset.parentId));
      }
      if (act === 'open-effort-popover') return openEffortPopover(actionEl,actionEl.dataset.nodeId);
      if (act === 'pick-node-effort') {
        const {nodeId,effort}=actionEl.dataset;
        closePopMenu();
        const node=activePage()?.nodes.find(n=>n.id===nodeId);
        if (!node || changingHosts.has(nodeId)) return;
        if (ui.snap.nativeOnly && node.orcaSessionId && byId('pop-menu').engineBinding!==engineBinding(activePage(),node))
          return showToast('会话或模型已变化，请重新选择强度。');
        const hold=ui.snap.nativeOnly && uncheckedSelections.get(selectionKey(activePage().id,node));
        if (hold?.engine && (hold.sessionChanged || hold.sid!==node.orcaSessionId))
          return showToast('会话已变化，请核对当前会话并重新选择模型。');
        if (nativePending(node) || hold?.engine) {
          const {agent,model}=composerEngine(node);
          return void runUiTask(()=>selectComposerEngine(activePage(),node,agent,model,effort,byId('pop-menu').engineBinding));
        }
        if (isDirectTask(node)) {
          const issue=directIssue({...node,effort},taskHost(node,activePage()));
          if (issue) return showToast(issue);
          return updateTaskOptimistically(activePage(),nodeId,{runtime:'direct',agent:node.agent,model:node.model || 'default',effort});
        }
        return updateTaskOptimistically(activePage(),nodeId,{effort});
      }
      if (act==='refresh-models') {
        const id=actionEl.dataset.nodeId;
        actionEl.disabled=true;
        actionEl.textContent='正在刷新…';
        try {
          await refreshModelCatalog(actionEl.dataset.host);
          if (actionEl.isConnected) reopenModelMenu(id);
        } catch {actionEl.disabled=false;actionEl.textContent='刷新失败，点击重试';}
        return;
      }
      if (act === 'open-model-popover') {
        ev.stopPropagation();
        return openModelPopover(actionEl, actionEl.dataset.nodeId);
      }
      if (act === 'open-host-popover') {
        ev.stopPropagation();
        return openHostPopover(actionEl, actionEl.dataset.nodeId);
      }
      if (act === 'jump-direct-group') return jumpDirectGroup(actionEl);
      if (act === 'pick-node-model') {
        const { nodeId, agent, model } = actionEl.dataset;
        closePopMenu();
        const page = activePage();
        const node=page?.nodes.find(n=>n.id===nodeId);
        if (!node) return;
        const runtime=actionEl.dataset.runtime;
        if (changingHosts.has(nodeId) || ui.snap.nativeOnly && runtime!=='direct') return;
        if (runtime==='direct') {
          if (ui.snap.nativeOnly && node.orcaSessionId && byId('pop-menu').engineBinding!==engineBinding(page,node))
            return showToast('会话或设备已变化，请重新选择模型。');
          if (ui.snap.nativeOnly && node.orcaSessionId && (nativePending(node) || node.agent!==agent ||
              uncheckedSelections.get(selectionKey(page.id,node))?.engine))
            return void runUiTask(()=>selectComposerEngine(page,node,agent,model,undefined,byId('pop-menu').engineBinding));
          if (node.orcaSessionId && (!isDirectTask(node) || node.agent!==agent)) return;
          const host=taskHost(node,page);
          const effort=modelPickEffort(host,isDirectTask(node)?node:null,agent,model);
          const issue=directIssue({runtime,agent,model,effort},host);
          if (issue) return showToast(issue);
          return updateTaskOptimistically(page,nodeId,{runtime,agent,model,effort},{modelPick:true});
        }
        if (node.orcaSessionId && isDirectTask(node)) return;
        // Serialize rapid model/effort edits with the next send, including queued sends.
        const meta=findModelMeta(agent,model);
        const effort=node.effort ? taskEffortOptions(meta,node.effort).selected : '';
        return updateTaskOptimistically(page,nodeId,{agent,model,effort,...(isDirectTask(node)?{runtime:'orca'}:{})});
      }
      if (act === 'pick-node-host') {
        const { nodeId, hostId } = actionEl.dataset;
        closePopMenu();
        const page = activePage();
        const bound=page?.nodes.find(n=>n.id===nodeId);
        if (ui.snap.nativeOnly && bound?.orcaSessionId && !isLegacyCodex(bound))
          return void runUiTask(()=>selectNativeWorker(page,bound,hostId));
        if (!page || page.nodes.some(n=>n.id===nodeId && n.orcaSessionId && isDirectTask(n)) || changingHosts.has(nodeId) || isLegacyCodex(page.nodes.find(n=>n.id===nodeId))) return;
        changingHosts.add(nodeId);
        return void runUiTask(async () => {
          try {
            ui.snap = await callHub('mindflow.mutate', { op: 'updateNode', pageId: page.id, nodeId, host: hostId });
          } finally {
            changingHosts.delete(nodeId);
          }
          renderAll(true);
          if (ui.inspectorOpen) await refreshInspectorChat();
        });
      }
      if (act === 'pick-orca-session') return void runUiTask(() => continueSession(actionEl.dataset));
      if (act === 'create-page-from-project') {
        const p = window._sortedModalProjects?.[Number(actionEl.dataset.projIdx)];
        if (!p) return;
        closeModal();
        return void runUiTask(() => openProject(p));
      }
      if (act === 'create-custom-page') return void runUiTask(createCustomPage);
      if (act==='copy-setup') return void copyText(actionEl.closest('section').querySelector('pre').textContent);
      return;
    }

    // 点击节点卡片空白区域打开右侧对话检视器
    const nodeCard = ev.target.closest('.wf-node');
    if (nodeCard && !ev.target.closest('button, input, textarea, select, a')) {
      if (nodeCard.classList.contains('resource-node')) return resourceDetails(nodeCard.dataset.nodeId);
      void runUiTask(() => openNodeChat(nodeCard.dataset.nodeId));
    }
  });

  /* ================= 串行防重入主刷新循环与实时事件订阅 ================= */
  function syncConnectionOverlay() {
    const overlay=byId('sync-note');
    // Only startup has no trusted workspace to read. Never make a live drawer inert.
    const offline=!ui.hasLiveSnapshot && Boolean(ui.connecting || ui.snap?.remoteUnavailable || ui.hubDisconnected);
    overlay.hidden=!offline;
    if (!offline) {
      if (overlay.open) overlay.close();
      return;
    }
    const cfg=ui.snap?.hubConfig;
    byId('hub-reconnect-url').textContent=cfg?.hubUrl ? displayHubUrl(cfg.hubUrl) : '';
    overlay.querySelector('[data-action="open-hub-modal"]').hidden=!(isOrcaFrame || ui.snap?.hubMode==='remote-bridged' || cfg?.enabled);
    if (!overlay.open) {
      if (ui.linkingFromId) cancelLinkMode();
      closeDropCreate();
      byId('toast').hidePopover?.();
      overlay.oncancel=e=>e.preventDefault();
      overlay.showModal();
      ui.wakePoll?.();
    }
  }

  function renderAll(forceTree = false) {
    byId('add-ws-tab-btn').disabled=!ui.snap?.pages || !ui.snap.catalog;
    overlayPendingNodes();
    for (const page of ui.snap?.pages || []) for (const node of page.nodes) {
      if (node.queueRevision || clientQueueLedger.has(queueKey(page.id,node.id))) reconcileNodeQueue(page.id,node);
      if (uncheckedSelections.size && ui.snap.nativeOnly) verifyWorkerSelection(page,node);
    }
    syncConnectionOverlay();
    trackChanges();
    renderChrome();
    renderWorkflowTrees(forceTree);
    syncDirectCatalogs();
    document.querySelector('#modal-backdrop[open] #bot-inbox')?.syncInbox?.();
    welcomeUI.sync();
    if (!document.hidden && document.querySelector('[data-hzpj-scope]')) void refreshHzpj();
  }

  // After an ambiguous configuration write the old snapshot is unsafe.
  // Only a verified selection for this same card and SID clears the hold.
  const uncheckedSelections=new Map();
  // The send hold follows the card. The SID belongs to the proof, not the lookup.
  const selectionKey=(pageId,node)=>JSON.stringify([ui.snap.hubMode,ui.snap.hubConfig?.hubUrl,pageId,node.id]);

  // A lost write needs explicit re-selection. Only an acknowledged target can
  // be verified by a later snapshot (e.g. when a background read was in flight).
  function verifyWorkerSelection(page,node) {
    const key=selectionKey(page.id,node), pending=uncheckedSelections.get(key);
    if (!pending || ui.hubDisconnected || ui.snap.remoteUnavailable) return;
    if (pending.sid!==node.orcaSessionId) {
      if (pending.engine) pending.sessionChanged=true;
      return;
    }
    if (pending.sessionChanged || pending.unconfirmed || pending.before===node ||
        (pending.engine && !engineSnapshotMatches(page,node,pending)) ||
        nativeSwitchIssue(node) || !(nativePending(node) || isDirectTask(node)) ||
        relayTargetHost(node)!==pending.workerId) return;
    uncheckedSelections.delete(key);
  }

  // Bound cards require a Hub-issued target. A plain updateNode would
  // overwrite the source host without proving access to its project.
  async function selectNativeWorker(page,node,workerId,engine,binding) {
    if (changingHosts.has(node.id) || ui.busyNodes.has(node.id)) return;
    const key=selectionKey(page.id,node);
    const source=engine && engineSource(page,node);
    if (!engine && uncheckedSelections.get(key)?.engine) throw Error('请先在模型菜单核对原设备的引擎设置。');
    const target={pageId:page.id,nodeId:node.id,expectedSessionId:node.orcaSessionId};
    const current=()=>activePage()?.id===page.id && activePage().nodes.find(n=>n.id===node.id);
    const check=()=>{
      const n=current();
      if (!ui.snap.nativeOnly || ui.hubDisconnected || ui.snap.remoteUnavailable || !n || selectionKey(page.id,n)!==key ||
          n.orcaSessionId!==target.expectedSessionId ||
          (n.executionWorkerId!==node.executionWorkerId && n.executionWorkerId!==workerId) || ui.busyNodes.has(node.id))
        throw Error('会话或执行设备已变化，请刷新核对');
      const issue=nativeSwitchIssue(n);
      if (issue) throw Error(issue);
      if (engine) {
        const host=findHostMeta(workerId);
        if (engineBinding(activePage(),n)!==binding || ui.inspectorNodeId!==n.id) throw Error('会话或目录已变化，请重新选择。');
        const problem=engineSwitchIssue(activePage(),n,host,engine.agent) || directMismatch(host,engine.agent,engine.model,engine.effort);
        if (problem) throw Error(problem);
      }
      return n;
    };
    check();
    changingHosts.add(node.id);
    // Never silently fall back to a previously sendable device after a failed switch.
    if (!engine && (nativePending(node) || isDirectTask(node))) uncheckedSelections.set(key,null);
    try {
      if (ui.inspectorOpen && ui.inspectorNodeId===node.id) showTaskDetails(page,node);
      // The device picker may only list Codex. For same-host switches use
      // the snapshot checked below and let configureExecution authorize it.
      const catalog=engine?null:await callHub('mindflow.executionCatalog',target);
      const live=check();
      if (engine) {
        // A live read records the source history on the Hub. Do not replace
        // the inspector transcript or read an archived Orca session here.
        if (isDirectTask(live) && live.agent!==engine.agent) {
          const chat=await callHub('mindflow.readChat',{...target,sessionHost:workerId});
          check();
          verifyEngineHistory(chat,target,workerId,live.agent);
        }
      } else {
        const worker=catalog.workers?.find(w=>w.workerId===workerId);
        if (!worker) throw Error('目标设备未获当前项目授权');
        if (worker.online!==true || worker.ready!==true) throw Error(worker.reason || '目标设备未就绪');
        if (workerId===catalog.effective?.workerId && workerId===relayTargetHost(live) &&
            (nativePending(live) || isDirectTask(live))) {
          uncheckedSelections.delete(key);
          return;
        }
      }
      const hold={engine,sid:target.expectedSessionId,unconfirmed:true};
      uncheckedSelections.set(key,engine?hold:null);
      const result=await callHub('mindflow.configureExecution',{...target,workerId,
        ...(engine || {model:'default',effort:''}),backgroundBrowser:false,includeChildren:false});
      if (result?.effective?.workerId!==workerId || engine && !engineMatches(result.effective,engine))
        throw Error('执行配置未确认，请刷新核对。草稿已保留');
      uncheckedSelections.set(key,{...hold,unconfirmed:false,workerId,before:live,source});
      // Do not keep the selector locked while a history read completes.
      if (ui.reloadInFlight) ui.retryAfterReload=true;
      else void reloadSnapshot(true);
    } finally {
      changingHosts.delete(node.id);
      const fresh=current();
      if (fresh && ui.inspectorOpen && ui.inspectorNodeId===node.id) showTaskDetails(activePage(),fresh);
    }
  }

  function snapshotUnavailable(fallback) {
    if (!ui.hasLiveSnapshot && fallback) ui.snap=fallback;
    if (ui.hubDisconnected) {
      if (!ui.hasLiveSnapshot && fallback) syncConnectionOverlay();
      return;
    }
    ui.hubDisconnected=true;
    ui.wakePoll?.();
    if (ui.hasLiveSnapshot) {
      // Block writes immediately, but keep the last good graph and the reader's focus.
      ui.outageTimer=setTimeout(()=>{
        ui.outageVisible=true;
        byId('ins-connection').hidden=false;
        renderDeviceStatus();
      },6000);
      if (ui.inspectorOpen) updateSendAvailability();
    }
    syncConnectionOverlay();
    if (ui.snap) renderDeviceStatus();
  }

  let hiddenSnapDirty = false;
  async function refreshVisibleChat(resume=false) {
    if (document.hidden || !ui.inspectorOpen || ui.hubDisconnected || ui.snap?.remoteUnavailable) return;
    try {
      await refreshInspectorChat(false,false,false,resume);
    } catch (err) {
      console.warn('Chat refresh warning:',err);
    } finally {
      if (ui.afterFirstChat && !byId('ins-messages').reading) ui.afterFirstChat();
    }
  }

  async function reloadSnapshot(forceTree = false, reconcile = false) {
    if (ui.reloadInFlight) {
      if (reconcile==='focus') ui.retryAfterReload=true;
      else if (reconcile) ui.reconcileAfterReload=true;
      if (forceTree && (ui.hubDisconnected || ui.snap?.remoteUnavailable)) ui.retryAfterReload=true;
      return;
    }
    ui.reloadInFlight = true;
    try {
      const previous = ui.inspectorNodeId;
      const version = navigationVersion;
      const before=ui.snap;
      const owner=previous && activePage();
      const observed=owner?.nodes?.find(n=>n.id===previous);
      const state=observed?.liveState;
      const stale=()=>{
        if (version!==navigationVersion || hiddenSnapDirty || before!==ui.snap) return true;
        // History can update the active node in place while a snapshot is in transit.
        if (!observed || state===observed.liveState) return false;
        const incoming=snapshot?.pages?.find(p=>p.id===owner.id)?.nodes.find(n=>n.id===previous);
        if (incoming && incoming.orcaSessionId===observed.orcaSessionId && incoming.liveState===observed.liveState) return false;
        ui.reconcileAfterReload=true;
        return true;
      };
      let snapshot;
      try {
        snapshot=await callHub('mindflow.getSnapshot',{});
      } catch {
        if (stale()) return;
        return snapshotUnavailable();
      }
      if (stale()) return;
      if (snapshot?.remoteUnavailable || !Array.isArray(snapshot?.pages))
        return snapshotUnavailable(snapshot?.remoteUnavailable ? snapshot : null);
      const recovered=ui.hubDisconnected;
      clearTimeout(ui.outageTimer);
      ui.outageVisible=false;
      byId('ins-connection').hidden=true;
      ui.hasLiveSnapshot=true;
      ui.hubDisconnected=false;
      ui.connecting=false;
      ui.snap = snapshot;
      ui.snapshotReceived?.();
      restoreInitialNavFromSnapshot();
      renderAll(forceTree);
      if (previous === ui.inspectorNodeId || !previous) void refreshVisibleChat(recovered);
    } catch (err) {
      console.warn('Snapshot refresh warning:', err);
    } finally {
      ui.reloadInFlight = false;
      const retry=ui.retryAfterReload && (ui.hubDisconnected || ui.snap?.remoteUnavailable || uncheckedSelections.size);
      const followUp=ui.reconcileAfterReload && !document.hidden;
      ui.retryAfterReload=ui.reconcileAfterReload=false;
      if (retry || followUp) void reloadSnapshot(!!retry);
    }
  }

  let debounceReloadTimer = null;
  function scheduleDebouncedReload() {
    // A continuous stream of vault writes must not postpone the read forever.
    if (debounceReloadTimer) return;
    debounceReloadTimer = setTimeout(() => {
      debounceReloadTimer = null;
      if (!document.hidden) void reloadSnapshot(false,true);
    }, 180);
  }

  // Capture before chat, @ suggestions and dynamically mounted reply fields.
  function guardCompositionEnter() {
    const composing=new WeakSet();
    const committed=new WeakMap();
    document.addEventListener('compositionstart',e=>composing.add(e.target),true);
    document.addEventListener('compositionend',e=>{
      composing.delete(e.target);
      committed.set(e.target,performance.now());
    },true);
    document.addEventListener('blur',e=>{
      composing.delete(e.target);
      committed.delete(e.target);
    },true);
    document.addEventListener('keyup',e=>committed.delete(e.target),true);
    document.addEventListener('keydown',e=>{
      const field=e.target;
      if (!field.matches?.('textarea,input')) return;
      if (e.key!=='Enter') {
        committed.delete(field);
        return;
      }
      if (e.isComposing || e.keyCode===229 || composing.has(field)) {
        e.stopPropagation(); // Let the IME perform its native commit.
        return;
      }
      // WebKit can commit before keydown. Keyup releases even a fast second
      // Enter; bound the fallback for mouse selection or a missing keyup.
      const recent=performance.now()-committed.get(field)<80;
      if (recent || (e.repeat && !e.shiftKey && field.matches('#ins-input,.question-option input'))) {
        e.stopPropagation();
        e.preventDefault();
      }
    },true);
  }

  guardCompositionEnter();
  initStaticIcons();
  setupCanvasGestures();
  applyViewportTransform();
  async function startMindFlow() {
    bindQuotaPanel();
    const loading=setTimeout(()=>{
      if (ui.snap) return;
      ui.connecting=true;
      syncConnectionOverlay();
    },350);
    try {
      await loadPersistedTheme();
      await loadPersistedNotifs();
      await reloadSnapshot(true);
    } finally {
      clearTimeout(loading);
      ui.connecting=false;
      syncConnectionOverlay();
      startLiveUpdates();
    }
  }
  void startMindFlow();

  window.addEventListener('resize', () => {
    closePopMenu();
    closeNotifPopover();
    requestAnimationFrame(drawEdges);
  });

  function startLiveUpdates() {
    let eventsLive = false;
    let lastSnapshot=Date.now(), lastTick=lastSnapshot, lastWake=-Infinity;
    ui.snapshotReceived=()=>{
      lastSnapshot=Date.now();
      // A newly active card should not inherit the idle timer's deadline.
      if (!document.hidden && ui.snap?.pages?.some(p=>p.nodes?.some(n=>n.liveState==='working')))
        schedule(ui.inspectorOpen ? 1250 : 1800);
    };
    if (isOrcaFrame && window.orca?.plugin?.on) {
      try {
        window.orca.plugin.on('vault.changed', () => scheduleDebouncedReload());
      } catch {}
    } else if (!isOrcaFrame && typeof EventSource !== 'undefined') {
      try {
        const es = new EventSource('/api/events');
        es.onopen=()=>{ eventsLive=true; };
        es.onerror=()=>{ eventsLive=false; };
        es.addEventListener('mindflow.changed', (ev) => {
          try {
            const next = JSON.parse(ev.data);
            // 保留本地桥接信息（若当前为本地桥接入口）
            if (ui.snap?.hubMode === 'remote-bridged') {
              next.hubMode = 'remote-bridged';
              next.hubConfig = ui.snap.hubConfig;
            }
            // A local event is not proof that the remote Hub is reachable again.
            if (ui.hubDisconnected || next.remoteUnavailable) {
              scheduleDebouncedReload();
              return;
            }
            ui.snap = next;
            ui.snapshotReceived();
            if (document.hidden) { hiddenSnapDirty = true; return; }
            renderAll(false);
            void refreshVisibleChat();
          } catch {}
        });
        es.addEventListener('vault.changed', () => {
          scheduleDebouncedReload();
        });
      } catch {}
    }

    // Visible but unfocused windows still need updates. Each lane owns its
    // in-flight guard, so a slow snapshot cannot stall history or vice versa.
    function resume(event) {
      if (document.hidden) { lastWake=-Infinity; return; }
      const now=Date.now();
      if (hiddenSnapDirty) {
        hiddenSnapDirty=false;
        renderAll(false);
      }
      if (now-lastWake<500) return;
      lastWake=lastTick=lastSnapshot=now;
      const online=event?.type==='online';
      void reloadSnapshot(online,online || 'focus');
      if (ui.inspectorOpen) void refreshVisibleChat(online || 'focus');
    }
    document.addEventListener('visibilitychange',resume);
    for (const name of ['online','focus','pageshow']) window.addEventListener(name,resume);
    // Some hosts suspend timers without a visibility event.
    for (const name of ['pointerdown','keydown']) document.addEventListener(name,()=>{
      if (Date.now()-lastTick>3200) resume();
    },true);

    let timer, due=Infinity;
    function schedule(delay) {
      const at=Date.now()+delay;
      if (at>=due) return;
      if (timer!=null) clearTimeout(timer);
      due=at;
      timer=setTimeout(poll,delay);
    }
    ui.wakePoll=(transition=false)=>{
      if (document.hidden) return;
      if (transition) scheduleDebouncedReload();
      schedule(1250);
    };
    function poll() {
      timer=null; due=Infinity;
      lastTick=Date.now();
      let delay=3000;
      try {
        if (document.hidden) { lastSnapshot=lastTick; return; }
        const offline=ui.snap?.remoteUnavailable || ui.hubDisconnected;
        const current=ui.inspectorOpen && activePage()?.nodes.find(n=>n.id===ui.inspectorNodeId);
        const running=current && (chatBusy(current.liveState) || ui.busyNodes.has(current.id));
        // Dashboard SSE reports local vault changes, not every remote turn.
        // Even an idle card can be started by another device without a push.
        const pages=ui.snap?.pages;
        const watching=pages?.some(p=>p.nodes?.some(n=>n.kind!=='resource'));
        const busy=running || ui.busyNodes.size || pages?.some(p=>p.nodes?.some(n=>
          n.liveState==='working' || !n.orcaSessionId && ['running','sending'].includes(n.planStepState)));
        const interval=offline ? 1800 : busy ? 1800 : watching ? 3000 :
          ui.snap?.totalRunning ? (eventsLive ? 4500 : 3000) : (eventsLive ? 18000 : 9000);
        if (lastTick-lastSnapshot>=interval || lastTick<lastSnapshot) {
          lastSnapshot=lastTick;
          void reloadSnapshot();
        }
        // The snapshot lane refreshes changed bindings. Keep an independent
        // history tick for running turns even if the snapshot is slow.
        if (current && !offline) void refreshVisibleChat();
        delay=Math.min(running ? 1250 : 3000,interval-(lastTick-lastSnapshot));
      } finally {
        schedule(delay);
      }
    }
    poll();
  }
