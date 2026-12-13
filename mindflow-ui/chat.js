  function formatMessageBodyHtml(rawText) {
    const escaped = esc(rawText);
    return escaped.replace(/`([^`\n]+)`/g, '<code>$1</code>');
  }

  function renderChatStreamHtml(entries, modelLabel, chatState, offlineHostLabel) {
    if (chatState === 'offline') {
      return `
        <div class="sys-note-pill" style="margin:auto;padding:16px 18px">
          该会话所在的算力机器 <strong>${esc(offlineHostLabel || '算力节点')}</strong> 当前离线。<br/>开机或打开 Orca 后将自动恢复在线对话流。
        </div>`;
    }

    if (!Array.isArray(entries) || entries.length === 0) {
      return `<div style="margin:auto;color:var(--muted);font-size:12px">会话已启动，正在等待首条响应…</div>`;
    }

    const blocks = [];
    let toolBatch = [];

    const flushTools = () => {
      if (toolBatch.length === 0) return;
      const running = toolBatch.some((t) => t.state === 'running');
      const uniqueNames = [...new Set(toolBatch.map((t) => t.name || 'tool'))].slice(0, 4);
      blocks.push(`
        <div class="tool-group-pill">
          ${running ? ICONS.spinner : ICONS.tool}
          <span>${running ? '正在执行工具' : `已执行 ${toolBatch.length} 步工具调用`} · ${esc(uniqueNames.join(', '))}</span>
        </div>
      `);
      toolBatch = [];
    };

    for (const e of entries) {
      if (!e) continue;
      if (e.kind === 'tool') {
        toolBatch.push(e);
        continue;
      }

      const rawText = String(e.text || e.content || e.summary || '').trim();
      if (!rawText) continue;

      flushTools();

      const browserMatch = rawText.match(/^::browser-complete\{title="([^"]*)"\}$/);
      if (browserMatch) {
        blocks.push(`<div class="tool-group-pill">${ICONS.check}<span>${esc(browserMatch[1] || '完成浏览器验证')}</span></div>`);
        continue;
      }

      if (e.role === 'system' || e.kind === 'error') {
        blocks.push(`<div class="sys-note-pill">${esc(rawText.slice(0, 260))}</div>`);
        continue;
      }

      const isUser = e.role === 'user';
      blocks.push(`
        <div class="msg-card ${isUser ? 'user' : 'assistant'}">
          <div class="msg-role">${isUser ? '你' : esc(modelLabel)}</div>
          <div>${formatMessageBodyHtml(rawText)}</div>
        </div>
      `);
    }
    flushTools();

    if (blocks.length === 0) {
      return `<div class="tool-group-pill" style="margin:auto">${ICONS.spinner}<span>Agent 正在后台处理上下文…</span></div>`;
    }
    return blocks.join('');
  }

  async function openNodeChat(nodeId) {
    const page = activePage();
    if (!page) return;
    const isSwitchingNode = ui.inspectorNodeId !== nodeId;
    ui.inspectorNodeId = nodeId;
    ui.inspectorOpen = true;
    document.getElementById('inspector').classList.remove('closed');
    highlightSelectedNodeDomOnly(nodeId);
    await refreshInspectorChat(isSwitchingNode);
  }

  function closeInspector() {
    ui.inspectorOpen = false;
    ui.chatReqSeq++;
    document.getElementById('inspector').classList.add('closed');
  }

  async function refreshInspectorChat(forceScrollBottom = false) {
    if (!ui.inspectorOpen || !ui.inspectorNodeId) return;
    const page = activePage();
    const node = page?.nodes?.find((n) => n.id === ui.inspectorNodeId);
    if (!node) {
      closeInspector();
      return;
    }

    restoreComposer(node.id);
    document.getElementById('ins-title').textContent = node.title;
    const modelMeta = findModelMeta(node.agent, node.model);
    const sessionHostId = node.host;
    const hostMeta = findHostMeta(sessionHostId);
    const isWorking = ui.busyNodes.has(node.id) || node.liveState === 'working' || node.liveState === 'blocked' || node.liveState === 'waiting';

    document.getElementById('ins-meta').innerHTML = `
      <span class="dot ${isWorking ? 'working' : (node.liveState === 'offline' ? 'offline' : (node.orcaSessionId ? 'done' : 'idle'))}"></span>
      <span>${esc(modelMeta.cleanLabel)}</span>
      <span>·</span>
      <span>${esc(stripLeadingEmoji(hostMeta.label))}</span>
      ${node.orcaSessionId ? `<span>· #${esc(node.orcaSessionId.slice(0, 8))}</span>` : ''}
    `;

    if (hostMeta.online === false || (node.sessionHost && node.sessionHost !== node.host)) {
      byId('ins-meta').insertAdjacentHTML('beforeend', `<button class="mini-tool" data-action="open-host-popover" data-node-id="${esc(node.id)}">${hostMeta.online === false ? '离线 · 换机器' : '新会话接力'}</button>`);
    }
    const sendBtn = document.getElementById('ins-send-btn');
    sendBtn.disabled = ui.busyNodes.has(node.id) || findHostMeta(node.host).online === false;
    sendBtn.innerHTML = ui.busyNodes.has(node.id) ? `${ICONS.spinner}<span>发送中</span>` : '发送';

    const box = document.getElementById('ins-messages');
    if (!node.orcaSessionId) {
      box.innerHTML = `
        <div style="margin:auto;text-align:center;color:var(--muted);padding:30px 18px;font-size:12.5px">
          此节点尚未启动对话。<br/>在卡片内或下方输入框填写需求并发送，即可在 <strong>${esc(stripLeadingEmoji(findHostMeta(node.host).label))}</strong> 上启动。
        </div>`;
      return;
    }

    const reqSeq = ++ui.chatReqSeq;
    if (forceScrollBottom) {
      box.innerHTML = `<div style="margin:auto;color:var(--muted);font-size:12px;display:flex;align-items:center;gap:6px">${ICONS.spinner}<span>正在加载对话记录…</span></div>`;
    }

    try {
      const chat = await callHub('mindflow.readChat', {
        pageId: page.id,
        nodeId: node.id
      });
      if (reqSeq !== ui.chatReqSeq) return;
      const nearBottom = forceScrollBottom || (box.scrollHeight - box.scrollTop - box.clientHeight < 90);
      const html = renderChatStreamHtml(
        chat.entries || [],
        modelMeta.cleanLabel,
        chat.state,
        chat.offlineHostLabel
      );
      if (box.innerHTML !== html) box.innerHTML = html;
      if (nearBottom) box.scrollTop = box.scrollHeight;
    } catch (err) {
      if (reqSeq !== ui.chatReqSeq) return;
      box.innerHTML = `<div class="sys-note-pill" style="margin:auto">${esc(err instanceof Error ? err.message : String(err))}</div>`;
    }
  }

  async function sendInspectorPrompt() {
    const page = activePage();
    const targetNodeId = ui.inspectorNodeId;
    if (!page || !targetNodeId || ui.busyNodes.has(targetNodeId)) return;
    if (!page.nodes.some((n) => n.id === targetNodeId)) {
      showToast('当前抽屉节点不属于激活工作区，已自动收起');
      closeInspector();
      return;
    }
    const inp = document.getElementById('ins-input');
    const text = inp.value.trim();
    if (!text || !checkTarget(page.nodes.find(n => n.id === targetNodeId))) return;
    const key = inp.dataset.key;

    ui.busyNodes.add(targetNodeId);
    renderWorkflowTrees(true);
    const sendBtn = document.getElementById('ins-send-btn');
    sendBtn.disabled = true;
    sendBtn.innerHTML = `${ICONS.spinner}<span>发送中</span>`;

    try {
      const result = await callHub('mindflow.runNode', {
        pageId: page.id,
        nodeId: targetNodeId,
        promptOverride: text
      });
      if (activePage()?.id === page.id) ui.snap = result;
      if ((readDraft(key) || '').trim() === text) {
        storeDraft(key,null);
        if (inp.dataset.key === key) { inp.value = ''; resizeComposer(inp); }
      }
      renderAll(true);
      await refreshInspectorChat(true);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      ui.busyNodes.delete(targetNodeId);
      if (inp.dataset.key === key) { sendBtn.disabled = false; sendBtn.innerHTML = '发送'; }
      renderWorkflowTrees(true);
    }
  }

  document.getElementById('ins-input').addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && !ev.shiftKey && !mobileMedia.matches && !ev.isComposing) {
      ev.preventDefault();
      void sendInspectorPrompt();
    }
  });

  async function focusInOrca() {
    const page = activePage();
    if (!page || !ui.inspectorNodeId) return;
    const res = await callHub('mindflow.focusNative', {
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

  /* ================= 飞书链接、文件打开与剪贴板（完全兼容 isolated 沙箱） ================= */
  function openExternalUrl(url) {
    if (!url) return;
    if (isOrcaFrame && window.orca?.shell?.openExternal) {
      window.orca.shell.openExternal(url).catch(() => {
        callHub('feishu.openUrl', { url }).catch(() => {});
      });
    } else if (isOrcaFrame) {
      callHub('feishu.openUrl', { url }).catch(() => {});
    } else {
      window.open(url, '_blank', 'noopener');
    }
  }

  function openInputTarget(url, filePath) {
    if (url) {
      openExternalUrl(url);
      return;
    }
    if (!filePath) return;
    const isLocalHostWeb =
      window.location.hostname === '127.0.0.1' || window.location.hostname === 'localhost';
    if (isOrcaFrame || isLocalHostWeb) {
      runUiTask(async () => {
        await callHub('file.open', { filePath });
      });
    } else {
      void copyText(filePath, `已复制文件路径：${filePath}`);
    }
  }

  async function copyText(txt, customToast = '命令已复制到剪贴板') {
    if (!txt) return;
    try {
      if (!isOrcaFrame && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(txt);
        showToast(customToast);
        return;
      }
    } catch {}

    try {
      if (isOrcaFrame || window.location.hostname === '127.0.0.1' || window.location.hostname === 'localhost') {
        await callHub('clipboard.copy', { text: txt });
        showToast(customToast);
        return;
      }
    } catch {}

    try {
      const ta = document.createElement('textarea');
      ta.value = txt;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      if (ok) {
        showToast(customToast);
        return;
      }
    } catch {}

    showToast('请长按或选中上方文本框内容复制');
  }

