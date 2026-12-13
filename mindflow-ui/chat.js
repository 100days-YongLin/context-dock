  function renderChatStreamHtml(entries, modelLabel, chatState, offlineHostLabel) {
    if (chatState === 'offline') {
      return `
        <div class="sys-note-pill" style="margin:auto;padding:16px 18px">
          该会话所在的算力机器 <strong>${esc(offlineHostLabel || '算力节点')}</strong> 当前离线。<br/>开机或打开 Orca 后将自动恢复在线对话流。
        </div>`;
    }

    if (!Array.isArray(entries) || entries.length === 0) {
      return `<div style="margin:auto;color:var(--muted);font-size:12px">暂无消息，可在下方输入指令。</div>`;
    }

    const blocks = [];
    let toolBatch = [];

    const flushTools = () => {
      if (toolBatch.length === 0) return;
      const running = toolBatch.some((t) => t.state === 'running');
      const uniqueNames = [...new Set(toolBatch.map((t) => t.name || 'tool'))].slice(0, 4);
      blocks.push(`<details class="tool-steps"><summary>
        ${running ? ICONS.spinner : ICONS.tool} ${running ? '正在执行' : '已执行'} ${toolBatch.length} 步 · ${esc(uniqueNames.join('、'))}
        </summary>${toolBatch.map(t=>'<div>'+esc(t.name || '工具')+' · '+esc(t.summary || t.state || '已调用')+'</div>').join('')}</details>`);
      toolBatch = [];
    };

    for (const [index,e] of entries.entries()) {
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
      const text = isUser ? unpackPrompt(rawText) : rawText;
      blocks.push(`<article data-index="${index}" class="msg-card ${isUser ? 'user' : 'assistant'}" aria-label="${isUser ? '你' : esc(modelLabel)}">
        <div class="msg-body">${isUser ? esc(text) : formatMessageBodyHtml(text)}</div>
        ${text === rawText ? '' : '<details class="prompt-source"><summary>附加上下文 · 查看原文</summary><pre>'+esc(rawText)+'</pre></details>'}
        <div class="msg-actions">
          <button class="mini-tool" data-chat="copy" title="复制消息" aria-label="复制消息">${ICONS.copy}</button>
          ${isUser ? '<button class="mini-tool" data-chat="reuse">重新编辑</button>' : ''}
        </div>
      </article>`);
    }
    flushTools();

    if (blocks.length === 0) {
      return `<div class="tool-group-pill" style="margin:auto">${ICONS.spinner}<span>Agent 正在后台处理上下文…</span></div>`;
    }
    if (chatState === 'working') blocks.push(`<div class="chat-progress">${ICONS.spinner} 正在处理…</div>`);
    return blocks.join('');
  }

  // Keep recent conversations in this panel only. Always revalidate on return.
  const recentChats = new Map();
  function paintChat(box, html, messages, follow) {
    if (box.lastHtml !== html) {
      const opened = [...box.querySelectorAll('details[open]')].map(d=>d.textContent);
      box.innerHTML = html;
      box.lastHtml = html;
      for (const d of box.querySelectorAll('details')) d.open = opened.includes(d.textContent);
    }
    box.messages = messages;
    if (follow) box.scrollTop = box.scrollHeight;
  }

  async function openNodeChat(nodeId) {
    const page = activePage();
    if (!page) return;
    if (!page.nodes.some(n => n.id === nodeId)) return;
    sessionIntent++;
    const isSwitchingNode = ui.inspectorNodeId !== nodeId || !ui.inspectorOpen;
    ui.inspectorNodeId = nodeId;
    ui.inspectorOpen = true;
    document.getElementById('inspector').classList.remove('closed');
    highlightSelectedNodeDomOnly(nodeId);
    if (!ui.listView && !mobileMedia.matches) {
      const bounds = byId('map-area').getBoundingClientRect();
      const card = byId('wf-node-'+nodeId)?.getBoundingClientRect();
      if (card && card.right > bounds.right - 16) {
        ui.panX += Math.max(bounds.left + 12 - card.left,bounds.right - 16 - card.right);
        applyViewportTransform();
      }
    }
    await refreshInspectorChat(isSwitchingNode);
  }

  function closeInspector() {
    sessionIntent++;
    ui.inspectorOpen = false;
    ui.inspectorNodeId = '';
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
    const modelMeta = findModelMeta(node.agent,node.model);
    showTaskDetails(page,node);
    const box = document.getElementById('ins-messages');
    const stream = JSON.stringify([page.id,node.id,node.sessionHost || node.host,node.orcaSessionId]);
    const switching = box.dataset.stream !== stream;
    if (switching) {
      ui.chatReqSeq++;
      box.dataset.stream = stream;
      box.lastHtml = null;
      box.messages = [];
    }
    if (!node.orcaSessionId) {
      box.innerHTML = `
        <div style="margin:auto;text-align:center;color:var(--muted);padding:30px 18px;font-size:12.5px">
          <strong>准备开始任务</strong><br/>在下方填写指令，按需添加资料，点击「启动任务」即可在 <strong>${esc(stripLeadingEmoji(findHostMeta(node.host).label))}</strong> 上执行。
        </div>`;
      return;
    }

    if (!switching && !forceScrollBottom && box.reading === ui.chatReqSeq) return;
    const version = JSON.stringify([node.liveState,node.lastAssistantMessage,node.agent,node.model]);
    const busy = ['working','waiting','blocked'].includes(node.liveState) || ui.busyNodes.has(node.id);
    if (!forceScrollBottom && !switching && box.version===version &&
        Date.now()-box.checkedAt < (busy ? 2000 : 15000)) return;
    const reqSeq = ++ui.chatReqSeq;
    box.reading = reqSeq;
    const cached = recentChats.get(stream);
    if (switching && cached) {
      paintChat(box,cached.html,cached.messages,true);
    } else if (switching) {
      box.innerHTML = `<div style="margin:auto;color:var(--muted);font-size:12px;display:flex;align-items:center;gap:6px">${ICONS.spinner}<span>正在加载对话记录…</span></div>`;
    }

    try {
      const chat = await callHub('mindflow.readChat', {
        pageId: page.id,
        nodeId: node.id
      });
      if (reqSeq !== ui.chatReqSeq) return;
      const nearBottom = (switching && !cached) || (!switching && forceScrollBottom) || (box.scrollHeight - box.scrollTop - box.clientHeight < 90);
      box.version=version;
      box.checkedAt=Date.now();
      const signature=JSON.stringify([modelMeta.cleanLabel,chat.state,chat.entries]);
      if (chat.state!=='offline' && cached?.signature===signature) {
        paintChat(box,cached.html,cached.messages,nearBottom);
        trackChanges();
        return;
      }
      if (chat.state==='offline' && cached) {
        paintChat(box,cached.html+'<div class="sys-note-pill">设备离线 · 显示上次读取的记录</div>',cached.messages,nearBottom);
        return;
      }
      trackChanges();
      const html = renderChatStreamHtml(
        chat.entries || [],
        modelMeta.cleanLabel,
        chat.state,
        chat.offlineHostLabel
      );
      const messages = chat.entries || [];
      paintChat(box,html,messages,nearBottom);
      recentChats.delete(stream);
      if (chat.state !== 'offline' && html.length < 500000) {
        recentChats.set(stream,{html,messages,signature});
        if (recentChats.size > 8) recentChats.delete(recentChats.keys().next().value);
      }
    } catch (err) {
      if (reqSeq !== ui.chatReqSeq) return;
      if (cached) {
        paintChat(box,cached.html+'<div class="sys-note-pill">刷新失败 · 正在重试</div>',cached.messages,false);
        return;
      }
      box.lastHtml = null;
      box.innerHTML = `<div class="sys-note-pill"  style="margin:auto">${esc(err instanceof Error ? err.message : String(err))}</div>`;
    } finally {
      if (box.reading === reqSeq) box.reading = null;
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
    if (byId('ins-send-btn').disabled) return showToast(byId('relay-note').textContent);
    const project = byId('target-project');
    if (!project.hidden && !project.value) {
      project.focus();
      return showToast('请先选择目标机器的 Orca 项目');
    }
    const key = inp.dataset.key;

    ui.busyNodes.add(targetNodeId);
    renderWorkflowTrees(true);
    if (!mobileMedia.matches) inp.focus();

    try {
      const result = await callHub('mindflow.runNode', {
        pageId: page.id,
        nodeId: targetNodeId,
        ...(!project.hidden ? {targetWorkDir:project.value} : {}),
        promptOverride: text
      });
      if (activePage()?.id === page.id) ui.snap = result;
      if ((readDraft(key) || '').trim() === text) {
        storeDraft(key,null);
        if (inp.dataset.key === key) { inp.value = ''; resizeComposer(inp); }
      }
      renderAll(true);
      if (inp.dataset.key === key) await refreshInspectorChat(true);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      ui.busyNodes.delete(targetNodeId);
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

  byId('ins-messages').addEventListener('click',ev=>{
    const button = ev.target.closest('[data-chat]');
    if (!button) return;
    const action = button.dataset.chat;
    if (action === 'code') return void copyText(button.closest('.code-block').querySelector('code').textContent,'代码已复制');
    const entry = ev.currentTarget.messages[button.closest('article').dataset.index];
    const raw = String(entry.text || entry.content || entry.summary || '').trim();
    const text = entry.role === 'user' ? unpackPrompt(raw) : raw;
    if (action === 'copy') return void copyText(text,'消息已复制');
    if (action === 'reuse') {
      if (composer.value.trim() && !confirm('用这条消息替换当前草稿？')) return;
      composer.value = text;
      composer.oninput();
      composer.focus();
    }
  });
