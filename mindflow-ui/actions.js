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

  /* ================= 模态框：多算力机工作区选择 & Ubuntu Hub 总控 ================= */
  function openAddWorkspaceModal(preselectedGroup = '') {
    const sorted = projectGroups(ui.snap).flatMap(group => group.items.map(item => ({...item,group:group.label})));
    window._sortedModalProjects = sorted;
    const current = !ui.activeOverview && sorted.find(item=>item.page?.id === activePage()?.id);
    const currentLabel = current?.label || activePage()?.title;
    const hostOptionsHtml = workspaceHosts();
    const selectedGroup = preselectedGroup || current?.currentGroupKey || 'custom';

    openModal(`
      ${formHead('打开工作区','flow')}
      <div class="mf-body workspace-picker">
        <section class="mf-section">
          <input data-autofocus id="project-query" class="finder" placeholder="搜索项目、子项目或路径" aria-label="搜索项目" />
          ${!sorted.some(item=>item.dir)?'<small>暂无项目目录。请在 Orca 打开项目后刷新，或在下方填写已有目录的完整路径。</small>':''}
          <small id="project-more" hidden></small>
          <div class="proj-grid">
            ${sorted.map((item,idx) => `
              <button class="proj-item" data-action="create-page-from-project" data-proj-idx="${idx}">
                <span style="min-width:0;text-align:left">
                  <b>${esc(item.label)}</b><span class="host-chip">${esc(item.group)}</span>
                  <small>${esc(item.project?.displayWorkDir || item.dir)}</small>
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
            ${groupFields('custom-ws-group','custom-ws-new-group',selectedGroup)}
            <label>标签名称<input maxlength="100" id="custom-ws-title" class="field-input" placeholder="如：论文实验"></label>
          </div>
          <div class="mf-compute">
            <label>工作目录（可选）<input id="custom-ws-dir" class="field-input" placeholder="已有目录的完整路径"></label>
            ${hostOptionsHtml ? `<label>运行设备<select id="custom-ws-host" class="field-input">${hostOptionsHtml}</select></label>` : ''}
          </div>
          <small>留空会使用默认目录。要读取项目文件，请填写项目所在目录。</small>
        </section>
      </div>
      <footer class="mf-foot">
        ${formCancel}<button class="icon-pill-btn primary" data-action="create-custom-page">新建</button>
      </footer>
    `);

    bindGroupFields('custom-ws-group','custom-ws-new-group');
    const query = byId('project-query');
    const grid=byId('modal-panel').querySelector('.proj-grid'), more=byId('project-more');
    function updateHint() {
      const count=grid.querySelectorAll('.proj-item:not([hidden])').length;
      more.hidden=count>0 && grid.scrollHeight<=grid.clientHeight;
      more.textContent=count?'共 '+count+' 个工作区，可滚动查看':'没有匹配的工作区，请换个关键词。';
    }
    updateHint();
    query.oninput = () => {
      const key = query.value.trim().toLowerCase();
      document.querySelectorAll('[data-proj-idx]').forEach((button,i) => {
        const item = sorted[i];
        button.hidden = ![item.group,item.label,item.dir,item.project?.fullName].join(' ').toLowerCase().includes(key);
      });
      updateHint();
    };
    document.querySelectorAll('#custom-ws-title, #custom-ws-dir, #custom-ws-new-group').forEach((el) => {
      el.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' && !ev.isComposing) {
          ev.preventDefault();
          void runUiTask(createCustomPage);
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
    let cfg = ui.snap?.hubConfig || {};
    try {
      cfg = await callHub('mindflow.getHubConfig', {});
    } catch {}

    const isStandaloneServer = cfg.mode === 'standalone';
    const hosts = ui.snap?.catalog?.hosts || [];
    const safeOrigin =
      window.location.origin && window.location.origin !== 'null'
        ? window.location.origin
        : (cfg.hubUrl || '');
    const workerHub=isStandaloneServer?safeOrigin:cfg.hubUrl;

    const hostsListHtml = hosts.map((h) => {
      const online = h.online !== false && h.kind !== 'placeholder';
      return `
        <div style="display:flex;align-items:center;justify-content:space-between;padding:7px 10px;border-radius:9px;background:var(--recessed);border:1px solid var(--border)">
          <span style="display:inline-flex;align-items:center;gap:7px;font-weight:550">
            <span class="dot ${online ? 'online' : 'offline'}"></span>
            <span>${esc(stripLeadingEmoji(h.label))}</span>
          </span>
          <span style="font-size:11.5px;color:${online ? 'var(--success)' : 'var(--muted)'}">${online ? '在线 · 随时可派发' : '离线'}</span>
        </div>
      `;
    }).join('');

    const ubuntuCmd = `git clone https://github.com/100days-YongLin/context-dock.git && cd context-dock\nbash mindflow-hub/deploy/install-ubuntu-hub.sh --port 18960`;
    const macMiniCmd = !workerHub ? '' : `bash mindflow-hub/deploy/install-mac-worker.sh \\\n  --hub ${workerHub} \\\n  --token ${cfg.token || '<MINDFLOW_TOKEN>'} \\\n  --id mac-mini --name "Mac Mini"`;
    window._copyUbuntuCmd = ubuntuCmd;
    window._copyMacMiniCmd = macMiniCmd;

    openModal(`
      <div style="display:flex;align-items:center;justify-content:space-between">
        <strong style="font-size:15px">设备、部署与机器人</strong>
        <button class="icon-pill-btn ghost" data-action="close-modal">${ICONS.close}</button>
      </div>

      ${deployManager()}${botManager()}
      <div style="display:flex;flex-direction:column;gap:6px">
        <span class="field-label">已接入的设备</span>
        ${hostsListHtml}
      </div>

      ${!isStandaloneServer ? `
        <div style="display:flex;flex-direction:column;gap:10px;padding:12px;border-radius:12px;background:var(--pill);border:1px solid var(--border)">
          <div style="font-weight:600;font-size:12.5px">将本机 Orca 接入你的 24/7 Ubuntu Hub</div>
          <div>
            <label class="field-label">Ubuntu Hub 访问地址（留空则保持纯本地直连模式）</label>
            <input id="hub-url-inp" class="field-input" placeholder="例如 http://hub.example.org:18960" value="${esc(cfg.hubUrl || '')}" />
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            <div style="flex:1;min-width:160px">
              <label class="field-label">访问密钥 (MINDFLOW_TOKEN)</label>
              <input id="hub-token-inp" type="password" class="field-input" placeholder="Ubuntu 部署输出的 Token" value="${esc(cfg.token || '')}" />
            </div>
            <div style="width:160px">
              <label class="field-label">本机算力显示名</label>
              <input id="hub-wname-inp" class="field-input" placeholder="MacBook Pro" value="${esc(cfg.workerName || 'MacBook Pro')}" />
            </div>
          </div>
          ${cfg.lastError ? `<div style="font-size:11.5px;color:var(--amber-fg)">上次连接提示：${esc(cfg.lastError)}</div>` : ''}
          </div><footer class="mf-foot">
            ${cfg.enabled ? `<button class="mf-danger-btn" data-action="disconnect-remote-hub">切回本地直连</button>` : ''}
            ${formCancel}<button class="icon-pill-btn primary" data-action="save-remote-hub">保存并接入 Ubuntu Hub</button>
          </footer>
      ` : `
        <div style="font-size:12px;color:var(--success);padding:8px 11px;border-radius:9px;background:var(--codex-soft)">
          当前页面直接运行于独立后端 Hub (${esc(cfg.hostname || safeOrigin)}) · 支持手机浏览器全天候访问
        </div>
      `}

      <details class="hub-setup"><summary>部署与接入命令</summary>
      <div style="display:flex;flex-direction:column;gap:6px">
        <div style="display:flex;align-items:center;justify-content:space-between">
          <span class="field-label" style="margin:0">1. Ubuntu 服务器一键常驻部署</span>
          <button class="mini-tool" data-action="copy-ubuntu-cmd">${ICONS.copy}<span>复制</span></button>
        </div>
        <div class="code-box">${esc(ubuntuCmd)}</div>
      </div>

      <div style="display:flex;flex-direction:column;gap:6px">
        <div style="display:flex;align-items:center;justify-content:space-between">
          <span class="field-label" style="margin:0">2. Mac Mini 24h 常驻算力接入 (launchd)</span>
          <button class="mini-tool" data-action="copy-macmini-cmd" ${macMiniCmd?'':'disabled'}>${ICONS.copy}<span>复制</span></button>
        </div>
        <div class="code-box">${macMiniCmd?esc(macMiniCmd):'请先配置并保存 Ubuntu Hub 访问地址，再复制接入命令。'}</div>
      </div></details>
    `,{icon:'tool'});
  }

  /* ================= 统一事件委托中枢（零行内 onclick 字符串拼接） ================= */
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
    const actionEl = ev.target.closest('[data-action]');
    if (actionEl) {
      const act = actionEl.dataset.action;
      if (act==='customize-client') return clientUI.open(actionEl.dataset.pageId,actionEl.dataset.sourceId);
      if (act==='add-target') return editDeployTarget();
      if (act==='edit-target') return editDeployTarget(resolveDeployTargets(ui.snap).find(t=>t.id===actionEl.dataset.targetId));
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
      if (act === 'copy-orca-id') {
        ev.stopPropagation();
        const page = activePage();
        const targetNode = page?.nodes?.find(n => n.id === (actionEl.dataset.nodeId || ui.inspectorNodeId));
        const sid = String(actionEl.dataset.orcaSid || targetNode?.orcaSessionId || '').trim();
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
      if (act === 'stop-inspector-prompt') return void stopInspectorPrompt();
      if (act === 'resume-message-queue') {
        const page=activePage(), node=page?.nodes.find(n=>n.id===ui.inspectorNodeId);
        if (node?.queuePaused) void writeQueue(page,node,{op:'resume'});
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
      if (act === 'unlink-parent') {
        ev.stopPropagation();
        return void runUiTask(() => unlinkNodeParent(actionEl.dataset.nodeId,targetPageId));
      }
      if (act === 'open-effort-popover') return openEffortPopover(actionEl,actionEl.dataset.nodeId);
      if (act === 'pick-node-effort') {
        const {nodeId,effort}=actionEl.dataset;
        closePopMenu();
        return updateTaskOptimistically(activePage(),nodeId,{effort});
      }
      if (act === 'open-model-popover') {
        ev.stopPropagation();
        return openModelPopover(actionEl, actionEl.dataset.nodeId);
      }
      if (act === 'open-host-popover') {
        ev.stopPropagation();
        return openHostPopover(actionEl, actionEl.dataset.nodeId);
      }
      if (act === 'pick-node-model') {
        const { nodeId, agent, model } = actionEl.dataset;
        closePopMenu();
        const page = activePage();
        const node=page?.nodes.find(n=>n.id===nodeId);
        if (!node) return;
        // Serialize rapid model/effort edits with the next send, including queued sends.
        const meta=findModelMeta(agent,model);
        const effort=node.effort ? taskEffortOptions(meta,node.effort).selected : '';
        return updateTaskOptimistically(page,nodeId,{agent,model,effort});
      }
      if (act === 'pick-node-host') {
        const { nodeId, hostId } = actionEl.dataset;
        closePopMenu();
        const page = activePage();
        if (!page || changingHosts.has(nodeId) || isLegacyCodex(page.nodes.find(n=>n.id===nodeId))) return;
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
      if (act === 'copy-ubuntu-cmd') return void copyText(window._copyUbuntuCmd || '');
      if (act === 'copy-macmini-cmd') return void copyText(window._copyMacMiniCmd || '');
      if (act === 'save-remote-hub') {
        return void runUiTask(async () => {
          const hubUrl = document.getElementById('hub-url-inp')?.value.trim() || '';
          const token = document.getElementById('hub-token-inp')?.value.trim() || '';
          const workerName = document.getElementById('hub-wname-inp')?.value.trim() || 'MacBook Pro';
          showToast('正在验证并接入 Ubuntu Hub…');
          await callHub('mindflow.setHubConfig', {
            enabled: Boolean(hubUrl),
            hubUrl,
            token,
            workerName
          });
          closeModal();
          await reloadSnapshot(true);
          showToast(hubUrl ? '已成功接入 Ubuntu Hub，本机已上线' : '已切回本地直连模式');
        });
      }
      if (act === 'disconnect-remote-hub') {
        return void runUiTask(async () => {
          await callHub('mindflow.setHubConfig', { enabled: false });
          closeModal();
          await reloadSnapshot(true);
          showToast('已切回纯本地直连模式');
        });
      }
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
    const offline=Boolean(ui.connecting || ui.snap?.remoteUnavailable || ui.hubDisconnected);
    overlay.hidden=!offline;
    if (!offline) {
      if (overlay.open) overlay.close();
      return;
    }
    const cfg=ui.snap?.hubConfig;
    byId('hub-reconnect-url').textContent=cfg?.hubUrl || '';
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
    overlayPendingNodes();
    for (const page of ui.snap?.pages || []) for (const node of page.nodes) {
      if (node.queueRevision || clientQueueLedger.has(queueKey(page.id,node.id))) reconcileNodeQueue(page.id,node);
    }
    syncConnectionOverlay();
    trackChanges();
    renderChrome();
    renderWorkflowTrees(forceTree);
    welcomeUI.sync();
    if (!document.hidden && document.querySelector('[data-hzpj-scope]')) void refreshHzpj();
  }

  let hiddenSnapDirty = false;
  async function reloadSnapshot(forceTree = false) {
    if (ui.reloadInFlight) {
      if (forceTree && (ui.hubDisconnected || ui.snap?.remoteUnavailable)) ui.retryAfterReload=true;
      return;
    }
    ui.reloadInFlight = true;
    try {
      const previous = ui.inspectorNodeId;
      const version = navigationVersion;
      const before=ui.snap;
      let snapshot;
      try {
        snapshot=await callHub('mindflow.getSnapshot',{});
      } catch {
        ui.hubDisconnected=true;
        syncConnectionOverlay();
        return;
      }
      ui.hubDisconnected=false;
      if (snapshot.remoteUnavailable) {
        // Never replace the user's active workspace with the read-only fallback.
        ui.snap=ui.snap ? {...ui.snap,remoteUnavailable:true,hubConfig:snapshot.hubConfig || ui.snap.hubConfig} : snapshot;
        syncConnectionOverlay();
        return;
      }
      if (version !== navigationVersion || hiddenSnapDirty || before!==ui.snap) return;
      ui.connecting=false;
      ui.snap = snapshot;
      restoreInitialNavFromSnapshot();
      renderAll(forceTree);
      if (ui.inspectorOpen && (previous === ui.inspectorNodeId || !previous)) await refreshInspectorChat(false);
    } catch (err) {
      console.warn('Snapshot refresh warning:', err);
    } finally {
      ui.reloadInFlight = false;
      if (ui.retryAfterReload) {
        ui.retryAfterReload=false;
        if (ui.hubDisconnected || ui.snap?.remoteUnavailable) void reloadSnapshot(true);
      }
    }
  }

  let debounceReloadTimer = null;
  function scheduleDebouncedReload() {
    if (debounceReloadTimer) clearTimeout(debounceReloadTimer);
    debounceReloadTimer = setTimeout(() => {
      debounceReloadTimer = null;
      void reloadSnapshot(false);
    }, 180);
  }

  initStaticIcons();
  setupCanvasGestures();
  applyViewportTransform();
  async function startMindFlow() {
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
            ui.hubDisconnected=false;
            ui.snap = next;
            if (document.hidden) { hiddenSnapDirty = true; return; }
            renderAll(false);
            if (ui.inspectorOpen) void refreshInspectorChat(false);
          } catch {}
        });
        es.addEventListener('vault.changed', () => {
          scheduleDebouncedReload();
        });
      } catch {}
    }

    // SSE keeps the catalog current. Poll the active stream independently.
    document.addEventListener('visibilitychange',()=>{
      if (document.hidden) return;
      if (hiddenSnapDirty) {
        hiddenSnapDirty = false;
        renderAll(false);
      }
      void reloadSnapshot();
    });
    window.addEventListener('online',()=>void reloadSnapshot(true));
    async function serialPollLoop() {
      let last = Date.now();
      while (true) {
        const busy = Boolean(ui.snap?.totalRunning || ui.busyNodes.size);
        const offline=ui.snap?.remoteUnavailable || ui.hubDisconnected;
        const interval = offline ? 1800 : busy ? (eventsLive ? 4500 : 3000) : (eventsLive ? 18000 : 9000);
        // Interrupt an idle sleep when a manual refresh detects an outage.
        const interrupted=await new Promise(resolve=>{
          const timer=setTimeout(()=>resolve(false),Math.min(3000,Math.max(0,interval-(Date.now()-last))));
          ui.wakePoll=()=>{ clearTimeout(timer); resolve(true); };
        });
        ui.wakePoll=null;
        if (interrupted) { last=Date.now(); continue; }
        if (document.hidden) { last=Date.now(); continue; }
        if (Date.now()-last >= interval) {
          last=Date.now();
          await reloadSnapshot();
        } else if (!offline && ui.inspectorOpen) await refreshInspectorChat();
      }
    }
    void serialPollLoop();
  }
