  function renderChatStreamHtml(entries, modelLabel, chatState, offlineHostLabel, allowStop=false, {atStart=true,modelId='',models=[]}={}) {
    if (chatState === 'offline') {
      return `
        <div class="sys-note-pill" style="margin:auto;padding:16px 18px">
          该会话所在的算力机器 <strong>${esc(offlineHostLabel || '算力节点')}</strong> 当前离线。<br/>开机或打开 Orca 后将自动恢复在线对话流。
        </div>`;
    }

    const progress=['working','waiting'].includes(chatState);
    if (!Array.isArray(entries) || (!entries.length && !progress)) {
      return `<div style="margin:auto;color:var(--muted);font-size:12px">暂无消息，可在下方输入指令。</div>`;
    }

    const blocks = [];
    const firstUser=atStart ? entries.findIndex(e=>e?.role==='user') : -1;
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

    const latestFailure=chatState==='failed' ? entries.findLast(e=>e.kind==='error') : null;
    function errorCard(e) {
      const seconds=Math.round((e.durationMs || 0)/1000);
      const duration=seconds ? (seconds>=60?Math.floor(seconds/60)+' 分 ':'')+seconds%60+' 秒' : '';
      return `<div class="turn-error" role="group" aria-label="执行失败">
        <strong><span aria-hidden="true">!</span>执行失败<small>${duration}</small></strong>
        <div>${esc(e.text || '未能完成此回复')}</div>
        ${e.detail?'<details><summary>详情</summary><pre>'+esc(e.detail)+'</pre></details>':''}
        ${allowStop && e===latestFailure?'<footer><button type="button" data-turn-op="retry">重试上一条</button><button type="button" data-turn-op="edit">编辑/换模型重发</button></footer>':''}
      </div>`;
    }
    for (const [index,e] of entries.entries()) {
      if (!e) continue;
      if (e.kind==='error') {
        flushTools();
        if (e!==latestFailure) blocks.push(errorCard(e));
        continue;
      }
      if (e.kind === 'tool') {
        toolBatch.push(e);
        continue;
      }

      const rawText = String(e.text || e.content || e.summary || '').trim();
      if (!rawText && !e.images?.length) continue;

      flushTools();

      const browserMatch = rawText.match(/^::browser-complete\{title="([^"]*)"\}$/);
      if (browserMatch) {
        blocks.push(`<div class="tool-group-pill">${ICONS.check}<span>${esc(browserMatch[1] || '完成浏览器验证')}</span></div>`);
        continue;
      }

      if (e.role === 'system') {
        blocks.push(`<div class="sys-note-pill">${esc(rawText.slice(0, 260))}</div>`);
        continue;
      }

      const isUser = e.role === 'user';
      const unpacked=isUser?extractMessageImages(rawText):{text:rawText,images:[],files:[]};
      const text=isUser?unpackPrompt(rawText):rawText;
      const relayEnvelope=isUser && unpacked.text.startsWith('【上游/前序节点接力背景】\n') &&
        unpacked.text.includes('\n【MindFlow 对话接力】\n') && text!==unpacked.text;
      if (relayEnvelope && index===firstUser) blocks.push(renderRelayHistory(unpacked.text,modelLabel,modelId,models));
      const seenImgPaths=new Set();
      const images=[];
      for (const candidate of [...unpacked.images,...(e.images || [])]) {
        if (typeof candidate?.path!=='string' || !candidate.path || seenImgPaths.has(candidate.path)) continue;
        seenImgPaths.add(candidate.path);
        images.push(candidate);
      }
      const files=[...(e.files || []),...(unpacked.files || [])].filter(f=>typeof f?.path==='string');
      const visibleText = isUser && images.length && text.trim() === '请查看附图。' ? '' : text;
      blocks.push(`<article data-index="${index}" class="msg-card ${isUser ? 'user' : 'assistant'}${images.length && !visibleText.trim() ? ' media-only' : ''}" aria-label="${isUser ? '你' : esc(modelLabel)}">
        ${visibleText.trim() ? `<div class="msg-body">${isUser && !visibleText.includes('](') ? esc(visibleText) : formatMessageBodyHtml(visibleText)}</div>` : ''}
        ${imageMarkup(images)}
        ${typeof fileAttachmentMarkup === 'function' ? fileAttachmentMarkup(files) : ''}
        ${relayEnvelope || text === unpacked.text || images.length || files.length ? '' : '<details class="prompt-source"><summary>附加上下文 · 查看原文</summary><pre>'+esc(rawText)+'</pre></details>'}
        <div class="msg-actions">
          <button class="mini-tool" data-chat="copy" title="复制消息" aria-label="复制消息">${ICONS.copy}</button>
          ${isUser ? '<button class="mini-tool" data-chat="reuse">重新编辑</button>' : ''}
        </div>
      </article>`);
    }
    flushTools();

    if (latestFailure) blocks.push(errorCard(latestFailure));
    if (blocks.length === 0) {
      return `<div class="tool-group-pill" style="margin:auto">${ICONS.spinner}<span>Agent 正在后台处理上下文…</span></div>`;
    }
    if (progress) blocks.push(`<div class="chat-progress">${ICONS.spinner} 正在处理…
      ${allowStop ? `<button type="button" class="chat-stop-inline" data-action="stop-inspector-prompt">${ICONS.stop}<span>停止</span></button>` : ''}
    </div>`);
    return blocks.join('');
  }

  // History is a read-only excerpt, never a journal entry or a source of chat actions.
  function renderRelayHistory(envelope,currentModel,modelId,models) {
    const header=envelope.split(/\n【(?:本节点挂载的输入上下文|当前节点团队拓扑|当前节点任务：[^\n]+)】\n/,1)[0];
    const line=header.match(/\n【MindFlow 对话接力】\n([^\n]+)/)?.[1];
    if (!line) return '';
    let history;
    try { history=JSON.parse(line); } catch { return ''; }
    if (typeof history?.model!=='string' || typeof history.truncated!=='boolean' ||
        !Array.isArray(history.entries) || !history.entries.every(e=>
          (e?.role==='user' || e?.role==='assistant') && typeof e.text==='string')) return '';
    const id=history.model.trim();
    const matches=models.filter(m=>m.value===id || m.model===id || m.value?.split('::')[1]===id);
    const previous=matches.length===1 && matches[0].label ? stripLeadingEmoji(matches[0].label) : id;
    const title=previous && currentModel && previous!==currentModel && id!==modelId ?
      esc(previous)+' → '+esc(currentModel) : '已用新配置接续对话';
    return '<div class="relay-divider">此前对话 · 只读'+(history.truncated?' · 部分前文已省略':'')+'</div>'+
      history.entries.map(({role,text})=>{
        const body=role==='user' ? unpackPrompt(text) : text;
        if (!body.trim()) return '';
        return '<div class="msg-card relay-excerpt '+role+'" role="group" aria-label="前文 · '+
          (role==='user'?'你':'助手')+'"><div class="msg-body">'+esc(body)+'</div></div>';
      }).join('')+'<div class="relay-divider relay-change">'+title+'</div>';
  }

  // Keep recent conversations in this panel only. Always revalidate on return.
  const recentChats = new Map();
  const optimisticSends = new Map();

  function getNodeOptimisticSends(nodeId) {
    return (nodeId && optimisticSends.get(nodeId)) || [];
  }

  function reconcileOptimisticSends(nodeId, entries) {
    const list = optimisticSends.get(nodeId);
    if (!list?.length || !Array.isArray(entries)) return;
    const userEntries = entries.filter(e => e && e.role === 'user');
    const now = Date.now();
    const kept = list.filter(opt => {
      if (opt.state === 'failed') return true;
      const tailUsers = userEntries.slice(Math.max(0, opt.baselineUserCount || 0));
      const normOpt = String(opt.text || '').trim();
      const matched = tailUsers.some(e => {
        const raw = String(e.text || e.content || e.summary || '').trim();
        const unpackedText = unpackPrompt(raw).trim();
        const normalizedUnpacked = (unpackedText === '请查看附图。' || unpackedText === '请查看并处理所附文件。') ? '' : unpackedText;
        if (normOpt && (unpackedText === normOpt || (!raw.includes('【MindFlow 对话接力】') && raw.includes(normOpt)))) return true;
        if (!normOpt && !normalizedUnpacked) return true;
        return false;
      });
      if (matched) return false;
      if (opt.state === 'sent' && opt.sentAt && now - opt.sentAt > 25000 && userEntries.length > (opt.baselineUserCount || 0)) {
        return false;
      }
      return true;
    });
    if (kept.length) optimisticSends.set(nodeId, kept);
    else optimisticSends.delete(nodeId);
  }

  function renderOptimisticBubblesHtml(nodeId) {
    const list = getNodeOptimisticSends(nodeId);
    if (!list.length) return '';
    return list.map(opt => {
      const hasMediaOnly = (opt.images?.length || 0) > 0 && !String(opt.text || '').trim();
      const galleryHtml = opt.images?.length ? `<div class="msg-gallery" data-count="${Math.min(opt.images.length, 4)}">${
        opt.images.map((img, idx) => {
          const friendly = typeof cleanImageDisplayName === 'function' ? cleanImageDisplayName(img.name, idx) : (img.name || `附图 ${idx + 1}`);
          return `<button type="button" class="image-thumb" data-opt-img="${esc(opt.id)}" data-opt-idx="${idx}" aria-label="${esc(friendly)}">
            <img src="${esc(img.dataUrl)}" alt="${esc(friendly)}">
            <span class="img-zoom-badge">${ICONS.zoomIn}</span>
          </button>`;
        }).join('')
      }</div>` : '';
      const filesHtml = opt.files?.length ? `<div class="msg-files">${
        opt.files.map(f => `<span class="att-file-chip msg-chip" title="${esc(f.name)}">${ICONS.file}<span class="att-file-name">${esc(f.name)}</span>${f.size && typeof formatFileSize === 'function' ? `<small>${esc(formatFileSize(f.size))}</small>` : ''}</span>`).join('')
      }</div>` : '';
      let statusHtml = '';
      if (opt.state === 'sending') {
        const sizeNote = opt.totalBytes > 180 * 1024 && typeof formatFileSize === 'function' ? ` (${formatFileSize(opt.totalBytes)})` : '';
        const label = opt.launching ? `正在启动会话并发送${sizeNote}…` : opt.steer ? `正在插队发送${sizeNote}…` : `正在发送${sizeNote}…`;
        statusHtml = `<div class="msg-delivery sending" role="status">${ICONS.spinner}<span>${esc(label)}</span></div>`;
      } else if (opt.state === 'sent') {
        statusHtml = `<div class="msg-delivery sent" role="status">${ICONS.check}<span>已送达 · 等待模型响应…</span></div>`;
      } else if (opt.state === 'failed') {
        statusHtml = `<div class="msg-delivery failed" role="alert">
          <span class="msg-delivery-err">${/已取消派发/.test(opt.error)?'已取消派发':'发送失败：'+esc(opt.error || '网络异常')}</span>
          <span class="msg-delivery-ops">
            ${opt.computerTarget?'':`<button type="button" class="opt-act retry" data-opt-op="retry" data-opt-id="${esc(opt.id)}">重试</button>`}
            <button type="button" class="opt-act restore" data-opt-op="restore" data-opt-id="${esc(opt.id)}">撤回修改</button>
          </span>
        </div>`;
      }
      return `<article class="msg-card user optimistic state-${esc(opt.state)}${hasMediaOnly ? ' media-only' : ''}" data-opt-card="${esc(opt.id)}" aria-label="你（发送状态）">
        ${String(opt.text || '').trim() ? `<div class="msg-body">${esc(opt.text)}</div>` : ''}
        ${galleryHtml}
        ${filesHtml}
        ${statusHtml}
      </article>`;
    }).join('');
  }

  function bindOptimisticPreviews(box, nodeId) {
    if (!box || !nodeId || typeof openLightbox !== 'function') return;
    const list = getNodeOptimisticSends(nodeId);
    if (!list.length) return;
    for (const btn of box.querySelectorAll('[data-opt-img]')) {
      const opt = list.find(x => x.id === btn.dataset.optImg);
      if (!opt?.images?.length) continue;
      const idx = Number(btn.dataset.optIdx) || 0;
      btn.onclick = () => openLightbox(
        opt.images.map((d, i) => ({
          dataUrl: d.dataUrl,
          name: typeof cleanImageDisplayName === 'function' ? cleanImageDisplayName(d.name, i) : (d.name || `附图 ${i + 1}`),
          rawName: d.name
        })),
        idx
      );
    }
  }

  function paintChat(box, html, messages, follow) {
    const nodeId = ui.inspectorNodeId;
    box.messages = messages;
    box.baseHtml = html;
    if (nodeId && Array.isArray(messages) && messages.length) {
      reconcileOptimisticSends(nodeId, messages);
    }
    const optHtml = renderOptimisticBubblesHtml(nodeId);
    const effectiveBase = optHtml && box.isPlaceholder ? '' : html;
    const fullHtml = effectiveBase + optHtml;
    if (box.lastHtml !== fullHtml) {
      const opened = [...box.querySelectorAll('details[open]')].map(d=>d.textContent);
      box.innerHTML = fullHtml;
      box.lastHtml = fullHtml;
      updateSendAvailability();
      void loadPreviews(box);
      bindOptimisticPreviews(box, nodeId);
      for (const d of box.querySelectorAll('details')) d.open = opened.includes(d.textContent);
    }
    if (follow) box.scrollTop = box.scrollHeight;
  }

  function repaintOptimisticInPlace(nodeId, follow = false) {
    if (ui.inspectorNodeId !== nodeId) return;
    const box = byId('ins-messages');
    if (!box) return;
    paintChat(box, box.baseHtml ?? '', box.messages || [], follow);
  }

  async function openNodeChat(nodeId,{autoPan=false}={}) {
    if (ui.activeOverview && !activePage()?.nodes.some(n=>n.id===nodeId)) useOverviewOwner(findNodeOwnerPage(nodeId)?.id,{keepInspector:true});
    const page = activePage();
    if (!page) return;
    if (!page.nodes.some(n => n.id === nodeId)) return;
    const finished = currentNotifItems.find(hit=>hit.kind==='finished' && !hit.muted &&
      hit.members.some(row=>row.page?.id===page.id && row.node.id===nodeId));
    if (finished) dismissNotification(finished.key);
    sessionIntent++;
    const isSwitchingNode = ui.inspectorNodeId !== nodeId || !ui.inspectorOpen;
    ui.inspectorNodeId = nodeId;
    ui.inspectorOpen = true;
    document.getElementById('inspector').classList.remove('closed');
    highlightSelectedNodeDomOnly(nodeId);
    if (typeof savePersistedNavState === 'function') savePersistedNavState();
    if (autoPan && !mobileMedia.matches) {
      const bounds = byId('map-area').getBoundingClientRect();
      const scope=ui.activeOverview ? [...byId('trees-root').children].find(el=>el.dataset.pageId===page.id) : document;
      const card = scope?.querySelector('#'+CSS.escape('wf-node-'+nodeId))?.getBoundingClientRect();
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
    if (typeof savePersistedNavState === 'function') savePersistedNavState();
  }

  function acceptChatSnapshot(snapshot) {
    if (!Array.isArray(snapshot?.pages)) return;
    if (ui.snap?.hubMode==='remote-bridged') {
      snapshot.hubMode='remote-bridged';
      snapshot.hubConfig ??= ui.snap.hubConfig;
    }
    ui.snap=snapshot;
  }

  const chatBusy=state=>['working','waiting','blocked'].includes(state);
  const chatVersion=node=>JSON.stringify([node.liveState,node.failureKey,node.lastError,node.sessionHost,node.hasPendingQuestion,node.pendingQuestionKey,node.lastAssistantMessage,node.agent,node.model]);

  function syncChatState(page,node,state,chat={}) {
    if (!chatBusy(state) && !['done','idle','failed','interrupted'].includes(state)) return state || node.liveState;
    if (!chatBusy(state) && (ui.busyNodes.has(node.id) || getNodeOptimisticSends(node.id).some(o=>!o.stopped &&
      ((o.state==='sending' && Date.now()-o.createdAt<46000) || (o.state==='sent' && Date.now()-(o.sentAt || o.createdAt || 0)<4500))))) {
      state=chatBusy(node.liveState) ? node.liveState : 'working';
    }
    const session=ui.snap.orcaSessions?.find(s=>s.orcaSessionId===node.orcaSessionId && (!node.sessionHost || !s.host || s.host===node.sessionHost));
    if (session) session.state=state;
    const failureChanged=state==='failed' && (node.lastError!==chat.lastError || node.failureKey!==chat.failureKey);
    if (state!==node.liveState || failureChanged) {
      node.lastError=state==='failed'?chat.lastError:undefined;
      node.failureKey=state==='failed'?chat.failureKey:undefined;
      const delta=Number(chatBusy(state))-Number(chatBusy(node.liveState));
      node.liveState=state;
      page.runningCount=Math.max(0,(page.runningCount || 0)+delta);
      ui.snap.totalRunning=Math.max(0,(ui.snap.totalRunning || 0)+delta);
      showTaskDetails(page,node);
      trackChanges();
      renderChrome();
      renderWorkflowTrees(false);
    }
    return state;
  }

  function mergeHistory(previous,chat,older) {
    const entries=chat.entries || [];
    if (!chat.epoch || previous?.epoch!==chat.epoch) {
      if (older) throw Error('会话记录已变更，请重新打开');
      return {...chat,entries};
    }
    if (older) {
      if (entries.some(e=>e.ordinal>=previous.cursor.before)) throw Error('历史记录位置已变更，请刷新');
      return {...previous,entries:[...entries,...previous.entries],cursor:chat.cursor};
    }
    // Retain expanded history only while the two windows overlap.
    if (chat.cursor && previous.entries.some(e=>e.ordinal===entries[0]?.ordinal)) {
      return {...chat,entries:[...previous.entries.filter(e=>e.ordinal<entries[0].ordinal),...entries],cursor:previous.cursor};
    }
    return {...chat,entries};
  }

  async function refreshInspectorChat(forceScrollBottom = false, older = false) {
    if (!ui.inspectorOpen || !ui.inspectorNodeId) return;
    const page = activePage();
    const node = page?.nodes?.find((n) => n.id === ui.inspectorNodeId);
    if (!node) {
      closeInspector();
      return;
    }

    restoreComposer(node.id);
    const modelMeta = findModelMeta(node.launchedAgent || node.agent,node.launchedModel || node.model);
    showTaskDetails(page,node);
    const box = document.getElementById('ins-messages');
    const stream = JSON.stringify([page.id,node.id,node.sessionHost || node.host,node.orcaSessionId,node.planId]);
    const switching = box.dataset.stream !== stream;
    if (switching) {
      renderPendingQuestion(page,node,null);
      ui.chatReqSeq++;
      box.dataset.stream = stream;
      box.lastHtml = null;
      box.baseHtml = '';
      box.isPlaceholder = false;
      box.messages = [];
      box.history = null;
      box.stepSid='';box.panelPlan=null;
    }
    if (node.planId) { box.isPlaceholder = false; return refreshPlanPanel(box,node,switching,forceScrollBottom); }
    if (!node.orcaSessionId) {
      box.isPlaceholder = true;
      if (executing(node,taskHost(node,page),findNodePlan(node))) {
        paintChat(box,`<div class="tool-group-pill" style="margin:auto">${ICONS.spinner}<span>正在启动子代理 (${esc(modelMeta.cleanLabel)}) 会话…</span></div>`,[],false);
        return;
      }
      const empty = `
        <div style="margin:auto;text-align:center;color:var(--muted);padding:30px 18px;font-size:12.5px">
          <strong>准备开始任务</strong><br/>在下方填写指令，按需添加资料，点击「启动任务」即可在 <strong>${esc(stripLeadingEmoji(findHostMeta(node.host).label))}</strong> 上执行。
        </div>`;
      paintChat(box,empty,[],Boolean(getNodeOptimisticSends(node.id).length));
      return;
    }
    box.isPlaceholder = false;

    if (older && (switching || !box.history?.cursor)) return;
    if (!older && !switching && !forceScrollBottom && box.reading === ui.chatReqSeq) return;
    const version = chatVersion(node);
    const hasActiveOpt = getNodeOptimisticSends(node.id).some(o => o.state !== 'failed');
    const busy = chatBusy(node.liveState) || ui.busyNodes.has(node.id) || hasActiveOpt;
    if (!older && !forceScrollBottom && !switching && box.version===version &&
        Date.now()-box.checkedAt < (busy ? 2000 : 15000)) return;
    const reqSeq = ++ui.chatReqSeq;
    box.reading = reqSeq;
    const cached = recentChats.get(stream);
    if (switching && cached) {
      box.history=cached.history;
      paintChat(box,cached.html,cached.messages,true);
    } else if (switching) {
      box.isPlaceholder = true;
      paintChat(box, `<div style="margin:auto;color:var(--muted);font-size:12px;display:flex;align-items:center;gap:6px">${ICONS.spinner}<span>正在加载对话记录…</span></div>`, [], true);
      box.isPlaceholder = false;
    }

    try {
      const next = await callHub('mindflow.readChat', {
        pageId:page.id,nodeId:node.id,sessionHost:node.sessionHost || node.host,expectedSessionId:node.orcaSessionId,
        cursor:older ? box.history.cursor : undefined
      });
      if (reqSeq !== ui.chatReqSeq || stream!==box.dataset.stream) return;
      if (next.orcaSessionId && next.orcaSessionId!==node.orcaSessionId) throw Error('会话已切换，请刷新');
      if (older && next.state==='offline') throw Error('设备离线，暂时不能加载更早记录');
      const chat=mergeHistory(box.history,next,older);
      // A heartbeat can replace the snapshot while readChat is in flight.
      const owner=ui.snap.pages.find(p=>p.id===page.id);
      const current=owner?.nodes.find(n=>n.id===node.id);
      if (!current || current.orcaSessionId!==node.orcaSessionId) return;
      const previousState=current.liveState;
      if (!older) {
        // Ignore a transcript sampled before a newer snapshot changed this session.
        chat.state=version!==chatVersion(current) ? current.liveState : syncChatState(owner,current,next.state,next);
        renderPendingQuestion(owner,current,chat);
      }
      if (chat.state==='failed' && !chat.entries.some(e=>e.kind==='error' && e.ordinal===chat.journal?.errorEntry?.ordinal)) {
        chat.entries.push(chat.journal?.errorEntry || {kind:'error',text:chat.lastError || current.lastError || '未能完成此回复'});
      }
      if (chat.state!=='offline') box.history=chat;
      if (previousState===current.liveState) trackChanges();
      const nearBottom = (switching && !cached) || (!switching && forceScrollBottom) || (box.scrollHeight - box.scrollTop - box.clientHeight < 90);
      box.version=chatVersion(current);
      box.checkedAt=Date.now();
      // Keep recovery out of cached HTML until this read has confirmed the session and turn.
      const recovery=chat.state==='offline'?'':computerRecoveryHtml(box);
      const signature=JSON.stringify([modelMeta.cleanLabel,chat.state,chat.epoch,chat.cursor,chat.entries]);
      if (chat.state!=='offline' && cached?.signature===signature) {
        paintChat(box,cached.html+recovery,cached.messages,nearBottom);
        return;
      }
      if (chat.state==='offline' && cached) {
        paintChat(box,cached.html+'<div class="sys-note-pill">设备离线 · 显示上次读取的记录</div>',cached.messages,nearBottom);
        return;
      }
      const runtime=current.agent==='codex-native'?'Codex CLI':'Orca';
      const nav=chat.cursor ? '<button class="history-link" data-chat="older">加载更早的 '+runtime+' 记录 ↑</button>'
        : chat.epoch ? '<div class="history-note">已到 '+runtime+' 当前会话开头</div>'
        : chat.entries?.length>=100 ? '<div class="history-note">当前设备仅返回最近 100 条记录</div>' : '';
      const html = nav + renderChatStreamHtml(
        chat.entries || [],
        modelMeta.cleanLabel,
        chat.state,
        chat.offlineHostLabel,!box.stepSid,
        {atStart:!chat.cursor,modelId:node.launchedModel,models:ui.snap.catalog?.models}
      );
      const messages = chat.entries || [];
      const offset=box.scrollHeight-box.scrollTop;
      paintChat(box,html+recovery,messages,!older && nearBottom);
      if (older) box.scrollTop=box.scrollHeight-offset;
      recentChats.delete(stream);
      if (chat.state !== 'offline' && html.length < 500000) {
        recentChats.set(stream,{html,messages,signature,history:chat});
        if (recentChats.size > 8) recentChats.delete(recentChats.keys().next().value);
      }
    } catch (err) {
      if (reqSeq !== ui.chatReqSeq) return;
      if (older || (box.history && !cached)) return showToast(err.message || '读取失败，请重试');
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

  const queueTray = byId('compose-queue');
  const clientQueueLedger = new Map(), localQueuedAttachments = new Map();
  const queueKey = (pageId,nodeId)=>JSON.stringify([pageId,nodeId]);

  function applyQueueOp(items,{op,itemId,toIndex},item) {
    const index = items.findIndex(q=>q.id===itemId);
    if (op==='enqueue') {
      if (index<0 && item) items.push(item);
    } else if (index>=0) {
      const [removed] = items.splice(index,1);
      if (op==='reorder') items.splice(toIndex,0,removed);
    }
  }

  // Never treat our own projection as a server acknowledgement.
  function reconcileNodeQueue(pageId,node) {
    const key = queueKey(pageId,node.id);
    let ledger = clientQueueLedger.get(key);
    if (!ledger) {
      ledger = {revision:0,base:[],writes:[],enqueuing:new Map(),suppressed:new Map()};
      clientQueueLedger.set(key,ledger);
    }
    const revision = node.queueRevision || 0;
    if (node.messageQueue!==ledger.view && revision>=ledger.revision) {
      const next = node.messageQueue || [];
      for (const q of ledger.base) {
        if (!next.some(x=>x.id===q.id)) localQueuedAttachments.delete(q.id);
      }
      for (const q of next) ledger.enqueuing.delete(q.id);
      ledger.base = next;
      ledger.revision = revision;
      ledger.paused=Boolean(node.queuePaused);
    }
    node.queuePaused=ledger.paused;
    const items = ledger.base.slice();
    for (const {input} of ledger.writes) applyQueueOp(items,input,ledger.enqueuing.get(input.itemId));
    for (const [id,until] of ledger.suppressed) if (until<=Date.now()) ledger.suppressed.delete(id);
    ledger.view = node.messageQueue = items.filter(q=>!ledger.suppressed.has(q.id));
    return ledger;
  }

  function restoreQueueDraft({key,imageKey},text,payload,focus=false) {
    const current = composer.dataset.key===key;
    if (text) {
      const value = [text,current ? composer.value : readDraft(key)].filter(Boolean).join('\n');
      storeDraft(key,value);
      if (current) { composer.value=value; resizeComposer(composer); }
    }
    const attachments = [...(payload?.images || []).map(x=>({...x,isImage:true})),
      ...(payload?.files || []).map(x=>({...x,isImage:false}))];
    if (attachments.length) {
      imageDrafts.set(imageKey,[...pendingImages(imageKey),...attachments]);
      renderImages(imageKey);
    }
    if (current) {
      updateSendAvailability();
      if (focus) composer.focus();
    }
  }

  // Serialize dependent writes only within a task. The UI replays them synchronously.
  async function writeQueue(page,node,change,draft) {
    const pageId=page.id, nodeId=node.id;
    const ledger = reconcileNodeQueue(pageId,node);
    ledger.writes.push({input:{pageId,nodeId,...change},draft});
    renderQueueTray(page,node);
    if (ledger.writes.length>1) return;
    while (ledger.writes.length) {
      const {input,draft:origin}=ledger.writes[0];
      const {op,itemId}=input;
      const removing = ['sendNow','remove','withdraw'].includes(op);
      try {
        const {snapshot,withdrawn} = await callHub('mindflow.queue',input);
        const saved = snapshot.pages.find(p=>p.id===pageId)?.nodes.find(n=>n.id===nodeId);
        if (saved?.queueRevision) reconcileNodeQueue(pageId,saved);
        else applyQueueOp(ledger.base,input,ledger.enqueuing.get(itemId));
        if (removing) {
          ledger.suppressed.set(itemId,Date.now()+10000);
          localQueuedAttachments.delete(itemId);
          if (withdrawn && origin?.needsAttachments) restoreQueueDraft(origin,'',withdrawn);
        }
      } catch (err) {
        if (op==='enqueue') {
          const cancelled = ledger.writes.some(w=>w.input.itemId===itemId && w.input.op==='remove');
          if (!cancelled && ledger.enqueuing.has(itemId)) restoreQueueDraft(origin,input.text,input);
          localQueuedAttachments.delete(itemId);
          ledger.writes = ledger.writes.filter((w,i)=>!i || w.input.itemId!==itemId);
          ledger.suppressed.delete(itemId);
        } else if (removing) {
          ledger.suppressed.delete(itemId);
          if (/已发送或不存在/.test(err.message)) {
            applyQueueOp(ledger.base,input);
            localQueuedAttachments.delete(itemId);
          }
        }
        showToast((op==='reorder'?'队列顺序保存失败 · ':'')+err.message);
      }
      if (op==='enqueue') ledger.enqueuing.delete(itemId);
      ledger.writes.shift();
      const current = ui.snap.pages.find(p=>p.id===pageId);
      const live = current?.nodes.find(n=>n.id===nodeId);
      if (live) reconcileNodeQueue(pageId,live);
      if (live && activePage()?.id===pageId && ui.inspectorNodeId===nodeId) {
        renderQueueTray(current,live);
        if (op==='sendNow') void refreshInspectorChat(true);
      }
    }
  }

  function moveQueueItem(page,node,itemId,toIndex) {
    const queue = node.messageQueue;
    const from = queue.findIndex(q=>q.id===itemId);
    if (from<0 || toIndex<0 || toIndex>=queue.length || from===toIndex) return;
    return writeQueue(page,node,{op:'reorder',itemId,toIndex});
  }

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
        const {top,bottom} = tray.getBoundingClientRect();
        const speed = y<top+24 ? y-top-24 : y>bottom-24 ? y-bottom+24 : 0;
        const before = tray.scrollTop;
        tray.scrollTop += Math.max(-10,Math.min(10,speed/3));
        if (tray.scrollTop!==before) indicate();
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

  function renderQueueTray(page,node) {
    const tray = queueTray;
    if (!tray) return;
    const key = JSON.stringify([page.id,node.id]);
    reconcileNodeQueue(page.id,node);
    if (tray.dataset.key===key && tray.classList.contains('reordering-queue')) return;
    tray.dataset.key = key;
    const queue = Array.isArray(node.messageQueue) ? node.messageQueue : [];
    const carry=Boolean(node.orcaSessionId && sessionRelay(node)==='conversation');
    const hideNow=carry || (node.agent==='codex-native' && node.liveState==='working');
    const sig = JSON.stringify([key,hideNow,node.queuePaused,node.queueFailure,queue.map(q=>[q.id,q.text,q.imageMeta,q.fileMeta,q.sendError])]);
    if (tray.dataset.sig === sig) return;
    tray.dataset.sig = sig;
    if (!queue.length) {
      tray.hidden = true;
      tray.innerHTML = '';
      return;
    }
    const focused = tray.contains(document.activeElement) && document.activeElement.closest('.queue-card')?.dataset.qid;
    const movable = queue.length>1;
    tray.hidden = false;
    tray.title = node.queuePaused?'已暂停自动发送':'当前轮完成后按序自动发送';
    tray.innerHTML = (node.queuePaused ? '<button class="mini-tool" data-action="resume-message-queue">'+(node.queueFailure?'执行失败，队列已暂停':'已暂停自动发送')+' · 继续</button>' : movable ? `<div class="queue-head">排队 · ${queue.length}</div>` : '') +
      queue.map((q, idx) => {
        const attCount = (q.imageMeta?.length || 0) + (q.fileMeta?.length || 0);
        const attNames = [...(q.imageMeta || []), ...(q.fileMeta || [])].map(a => a.name).join('、');
        return `<div class="queue-card${movable?' movable':''}" data-qid="${esc(q.id)}" tabindex="0"
          ${movable?'aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown" title="上下拖动调整发送顺序 · Alt+↑/↓"':''}>
          <span class="queue-idx">${idx+1}</span>
          <span class="queue-text" title="${esc(q.sendError || q.text || attNames)}">${q.sendError?'⚠ ':''}${esc(q.text || attNames)}</span>
          ${attCount?`<span class="queue-att-tag" title="${esc(attNames)}">${ICONS.paperclip}${attCount>1?attCount:''}</span>`:''}
          <span class="queue-ops">
            <button type="button" class="mini-tool" data-queue-op="withdraw" data-qid="${esc(q.id)}" title="撤回修改" aria-label="撤回修改">${ICONS.pencil}</button>
            ${hideNow?'':`<button type="button" class="mini-tool queue-now" data-queue-op="sendNow" data-qid="${esc(q.id)}" title="立即插队发送" aria-label="立即插队发送">${ICONS.bolt}</button>`}
            <button type="button" class="mini-tool danger" data-queue-op="remove" data-qid="${esc(q.id)}" title="移除" aria-label="移除">×</button>
          </span>
        </div>`;
      }).join('');
    if (focused) {
      const row = [...tray.querySelectorAll('.queue-card')].find(el=>el.dataset.qid===focused);
      row?.focus({preventScroll:true});
      row?.scrollIntoView({block:'nearest'});
    }
  }

  queueTray?.addEventListener('click', (ev) => {
    const btn = ev.target.closest('[data-queue-op]');
    if (!btn) return;
    const page = activePage();
    const nodeId = ui.inspectorNodeId;
    if (!page || !nodeId) return;
    const op = btn.dataset.queueOp;
    const itemId = btn.dataset.qid;
    const node = page.nodes.find(n=>n.id===nodeId);
    if (!node || queueTray.dataset.key!==queueKey(page.id,nodeId)) return;
    if (op==='sendNow' && sessionRelay(node)==='conversation') return;
    const ledger = reconcileNodeQueue(page.id,node);
    const q = node.messageQueue.find(item=>item.id===itemId);
    if (!q) return;
    const cached = localQueuedAttachments.get(itemId) ||
      ledger.writes.find(w=>w.input.op==='enqueue' && w.input.itemId===itemId)?.input;
    const draft = {key:composer.dataset.key,imageKey:composer.dataset.images,
      needsAttachments:!cached && Boolean(q.imageMeta?.length || q.fileMeta?.length)};
    if (op==='withdraw') restoreQueueDraft(draft,q.text,cached,true);
    ledger.suppressed.set(itemId,Infinity);
    const action = op==='withdraw' && cached ? 'remove' : op;
    void writeQueue(page,node,{op:action,itemId},draft);
  });

  async function dispatchOptimisticSend(optEntry) {
    const { pageId, nodeId: targetNodeId } = optEntry;
    optEntry.state = 'sending';
    optEntry.error = '';
    const finishDispatch=beginDispatch(targetNodeId);
    const curPage = activePage();
    const curNode = curPage?.id === pageId ? curPage.nodes.find(n => n.id === targetNodeId) : null;
    try {
      if (curPage && curNode && ui.inspectorNodeId === targetNodeId) showTaskDetails(curPage, curNode);
      renderAll(true);
      repaintOptimisticInPlace(targetNodeId, true);
      const result = await callHub('mindflow.runNode', {
        pageId,
        nodeId: targetNodeId,
        ...(optEntry.targetWorkDir ? { targetWorkDir: optEntry.targetWorkDir } : {}),
        images: optEntry.images,
        files: optEntry.files,
        ...(optEntry.computerTarget?{computerTarget:optEntry.computerTarget}:{}),
        ...(optEntry.answerQuestion ? {answerQuestion:true,expectedSessionId:optEntry.expectedSessionId} : {}),
        steer: Boolean(optEntry.answerQuestion || optEntry.steer),
        promptOverride: optEntry.text
      });
      optEntry.state = 'sent';
      optEntry.sentAt = Date.now();
      finishDispatch();
      if (optEntry.stopped) return;
      acceptChatSnapshot(result);
      const bound=result?.pages?.find(p=>p.id===pageId)?.nodes.find(n=>n.id===targetNodeId);
      if (optEntry.launching && bound?.orcaSessionId && bound.orcaSessionId!==curNode?.orcaSessionId) {
        optEntry.baselineUserCount=0;
      } else repaintOptimisticInPlace(targetNodeId, true);
      renderAll(true);
      if (ui.inspectorNodeId === targetNodeId) await refreshInspectorChat(true);
    } catch (err) {
      if (optEntry.answerQuestion && optEntry.state==='sent') {
        showToast('回答已送达，暂时无法刷新会话');
        return;
      }
      optEntry.state = 'failed';
      optEntry.error = err instanceof Error ? err.message : String(err);
      repaintOptimisticInPlace(targetNodeId, true);
      if (!/已取消派发/.test(optEntry.error)) showToast('发送失败：' + optEntry.error);
    } finally {
      finishDispatch();
      const pAfter = activePage();
      if (ui.inspectorNodeId === targetNodeId && pAfter?.id === pageId) {
        const nAfter = pAfter.nodes.find(n => n.id === targetNodeId) || curNode;
        if (nAfter) showTaskDetails(pAfter, nAfter);
      }
      renderAll(true);
    }
  }

  async function stopInspectorPrompt() {
    const page=activePage(), node=page?.nodes.find(n=>n.id===ui.inspectorNodeId);
    if (!isNodeStoppable(page,node) || ui.stoppingNodes.has(node.id)) return;
    ui.stoppingNodes.add(node.id);
    updateSendAvailability();
    try {
      const pending=pendingNodeCreates.get(node.id);
      if (pending?.beforeLaunch) {
        pending.cancelLaunch=true;
        await pending.promise;
        return showToast('已取消派发');
      }
      const {snapshot,mode}=await requestHub('mindflow.stopNode',{
        pageId:page.id,nodeId:node.id,expectedSessionId:node.orcaSessionId
      });
      clearDispatch(node.id);
      for (const opt of getNodeOptimisticSends(node.id)) opt.stopped=true;
      acceptChatSnapshot(snapshot);
      renderAll(true);
      showToast(({paused:'计划已暂停',already_done:'当前会话已结束',aborted:'已取消派发'})[mode] || '已请求停止当前对话');
      if (ui.inspectorNodeId===node.id) void refreshInspectorChat();
    } catch (error) {
      showToast('停止未确认 · '+error.message);
      void reloadSnapshot(true);
    } finally {
      ui.stoppingNodes.delete(node.id);
      updateSendAvailability();
    }
  }

  async function sendInspectorPrompt({ steer = false } = {}) {
    const page = activePage();
    const targetNodeId = ui.inspectorNodeId;
    if (!page || !targetNodeId) return;
    if (!page.nodes.some((n) => n.id === targetNodeId)) {
      showToast('当前抽屉节点不属于激活工作区，已自动收起');
      closeInspector();
      return;
    }
    const inp = document.getElementById('ins-input');
    const text = inp.value.trim();
    const imageKey=inp.dataset.images;
    const allAttachments=pendingImages(imageKey);
    const node=page.nodes.find(n=>n.id===targetNodeId);
    let computerTarget;
    if (text.startsWith('【使用 Orca 电脑操控】')) {
      computerTarget=checkComputerDraft(page,node,text);
      if (!computerTarget) return;
      steer=false;
    }
    if (node.agent==='codex-native') steer=false;
    if (node.planId || (!text && !allAttachments.length) || !checkTarget(node)) return;
    if (!checkAttachmentLimits([],allAttachments)) return;
    if (resolvingAttachments.has(imageKey) || allAttachments.some(i=>!i.dataUrl && !i.localPath)) return showToast('正在读取附件，请稍候');
    if (byId('ins-send-btn').disabled) return showToast(byId('relay-note').textContent);
    const project = byId('target-project');
    if (!project.hidden && !project.value) {
      project.focus();
      return showToast('请先选择目标机器的 Orca 项目');
    }
    const rawImages = allAttachments.filter(x => x.isImage).map(x => ({ ...x }));
    const rawFiles = allAttachments.filter(x => !x.isImage).map(x => ({ ...x }));
    const key = inp.dataset.key;

    const relay=sessionRelay(node);
    if (relay==='conversation') steer=false;
    const enqueue=queueNextMessage(node,relay) && !steer;
    if (!enqueue && ui.busyNodes.has(targetNodeId) && !steer) return;

    // 0ms 立即清空输入框与附件栏，给用户明确的回车即时反馈
    for (const item of allAttachments) removeImage(imageKey, item);
    if (computerTarget) {
      computerDrafts.delete(key);
      byId('computer-note').hidden=true;
    }
    storeDraft(key, null);
    inp.value = '';
    resizeComposer(inp);
    updateSendAvailability();
    if (!mobileMedia.matches) inp.focus();

    if (enqueue) {
      const itemId = 'q_'+Date.now().toString(36)+'_'+Math.random().toString(36).slice(2,10);
      const createdAt = Date.now();
      const ledger = reconcileNodeQueue(page.id,node);
      ledger.enqueuing.set(itemId,{id:itemId,text,createdAt,
        imageMeta:rawImages.map(({name})=>({name})),fileMeta:rawFiles.map(({name,size})=>({name,size}))});
      localQueuedAttachments.set(itemId,{images:rawImages,files:rawFiles,createdAt});
      if (localQueuedAttachments.size>30) localQueuedAttachments.delete(localQueuedAttachments.keys().next().value);
      return writeQueue(page,node,{op:'enqueue',itemId,text,images:rawImages,files:rawFiles},{key,imageKey});
    }

    const box = byId('ins-messages');
    const curEntries = Array.isArray(box?.messages) ? box.messages : [];
    const baselineUserCount = curEntries.filter(m => m && m.role === 'user').length;
    const totalBytes = [...rawImages, ...rawFiles].filter(a=>!a.localPath).reduce((s, a) => s + (Number(a.size) || 0), 0);
    const optEntry = {
      id: 'opt_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7),
      pageId: page.id,
      nodeId: targetNodeId,
      ...(computerTarget?{computerTarget}:{}),
      targetWorkDir: !project.hidden ? project.value : '',
      launching: !node.orcaSessionId || Boolean(relay),
      text,
      images: rawImages,
      files: rawFiles,
      totalBytes,
      steer: Boolean(steer),
      baselineUserCount,
      state: 'sending',
      error: '',
      createdAt: Date.now(),
      sentAt: 0
    };
    optimisticSends.set(targetNodeId, [...getNodeOptimisticSends(targetNodeId), optEntry]);
    await dispatchOptimisticSend(optEntry);
  }

  document.getElementById('ins-input').addEventListener('keydown', (ev) => {
    if (typeof atState !== 'undefined' && atState.open) {
      if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
        ev.preventDefault();
        const len = atState.items.length;
        atState.activeIdx = (atState.activeIdx + (ev.key === 'ArrowDown' ? 1 : -1) + len) % len;
        renderAtPopover();
        return;
      }
      if ((ev.key === 'Enter' || ev.key === 'Tab') && !ev.isComposing) {
        ev.preventDefault();
        applyAtCandidate(atState.activeIdx);
        return;
      }
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        closeAtPopover();
        return;
      }
    }
    if (ev.key==='Escape' && !ev.isComposing && !composer.value.trim() && !pendingImages(composer.dataset.images).length) {
      const page=activePage();
      if (isNodeStoppable(page,page?.nodes.find(n=>n.id===ui.inspectorNodeId))) {
        ev.preventDefault();
        ev.stopPropagation();
        return void stopInspectorPrompt();
      }
    }
    if (ev.key === 'Enter' && (ev.metaKey || ev.ctrlKey) && !ev.isComposing) {
      ev.preventDefault();
      void sendInspectorPrompt({ steer: true });
      return;
    }
    if (ev.key === 'Enter' && !ev.shiftKey && !mobileMedia.matches && !ev.isComposing) {
      ev.preventDefault();
      void sendInspectorPrompt({ steer: false });
    }
  });

  async function focusInOrca() {
    const page = activePage();
    if (!page || !ui.inspectorNodeId) return;
    const node=page.nodes.find(n=>n.id===ui.inspectorNodeId);
    if (node?.agent==='codex-native') return openDesktopNode(page.id,node.id,node.orcaSessionId);
    const res = await callHub('mindflow.focusNative', {
      sessionHost:node?.sessionHost || node?.host,expectedSessionId:node?.orcaSessionId,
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

  async function openChatFile(link,anchor) {
    const page=activePage(),node=page?.nodes.find(n=>n.id===ui.inspectorNodeId);
    if (!node) throw Error('请重新打开任务对话');
    const box=byId('ins-messages');
    const step=box.stepSid && box.panelPlan?.steps?.find(s=>s.sid===box.stepSid);
    const host=step?.host || node.sessionHost || (node.host!=='auto' && node.host) || page.projectHost || 'local';
    const workDir=node.workDir || page.workDir || '';
    const local=ui.snap.hubMode!=='standalone' && (isOrcaFrame || ['127.0.0.1','localhost','[::1]'].includes(location.hostname))
      && (host==='local' || host===ui.snap.hubConfig?.workerId || ui.snap.hubMode==='local' && host==='auto');
    const nativeOpen=async()=>{
      await callHub('file.open',{filePath:link.path,workDir,fromChat:true});
      showToast('已打开：'+link.filePath);
    };
    if (local) {
      try { return await nativeOpen(); } catch { /* Fall through to a read-only preview. */ }
    }
    const index=anchor.closest('#ins-messages article')?.dataset.index;
    const ordinal=box.messages?.[index]?.ordinal;
    const cursor=box.history?.epoch && Number.isSafeInteger(ordinal) ? {epoch:box.history.epoch,before:ordinal+1} : undefined;
    const result=await callHub(local?'file.readText':'mindflow.readTaskFile',{
      filePath:link.path,workDir,host,cursor,pageId:page.id,nodeId:node.id,expectedSessionId:box.stepSid || node.orcaSessionId
    });
    if (page.id!==activePage()?.id || node.id!==ui.inspectorNodeId || !ui.inspectorOpen) return;
    const {filePath,text,directory,truncated}=result;
    const body=!directory && /\.(?:md|markdown|mdown|mdx)$/i.test(filePath)
      ? '<div class="msg-body file-preview">'+formatMessageBodyHtml(text)+'</div>'
      : '<pre class="res-preview file-preview">'+esc(text || (directory?'空目录':'空文件'))+'</pre>';
    openModal(formHead(directory?'目录速览':'文件速览','paperclip',filePath)+
      '<div class="mf-body mf-section">'+body+(truncated?'<small>仅显示前 64 KB</small>':'')+'</div>'+
      '<footer class="mf-foot"><button class="icon-pill-btn" id="copy-chat-path">复制路径</button>'+
      '<button class="icon-pill-btn" id="copy-chat-content">复制内容</button>'+
      (local?'<button class="icon-pill-btn primary" id="open-chat-local">在本地打开</button>':'')+'</footer>');
    byId('copy-chat-path').onclick=()=>copyText(filePath,'路径已复制');
    byId('copy-chat-content').onclick=()=>copyText(text,'内容已复制');
    if (local) byId('open-chat-local').onclick=()=>runUiTask(nativeOpen);
    byId('modal-panel').querySelectorAll('[data-chat="code"]').forEach(btn=>{
      btn.onclick=()=>copyText(btn.closest('.code-block').querySelector('code').textContent,'代码已复制');
    });
  }

  document.addEventListener('click',ev=>{
    const anchor=ev.target.closest('a.md-link');
    if (!anchor) return;
    if (anchor.classList.contains('md-file-link')) {
      ev.preventDefault();
      const link=classifyChatLink(anchor.dataset.rawTarget);
      if (link?.kind==='file') void runUiTask(()=>openChatFile(link,anchor));
    } else if (isOrcaFrame) {
      ev.preventDefault();
      if (classifyChatLink(anchor.href)?.kind==='external') openExternalUrl(anchor.href);
    }
  });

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
        return true;
      }
    } catch {}

    try {
      if (isOrcaFrame || window.location.hostname === '127.0.0.1' || window.location.hostname === 'localhost') {
        await callHub('clipboard.copy', { text: txt });
        showToast(customToast);
        return true;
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
        return true;
      }
    } catch {}

    showToast('请长按或选中上方文本框内容复制');
  }

  function computerRecoveryHtml(box) {
    const page=activePage(),node=page?.nodes.find(n=>n.id===ui.inspectorNodeId);
    if (node?.agent==='codex-native') return desktopRecoveryHtml(box);
    if (!computerLocal(node) || !currentComputerIssue(page,node,box)) return '';
    return `<section class="cli-recovery"><strong>浏览器或电脑操作受限</strong>
      <div>本轮由 Orca 托管。可先检查本机工具，再填写本次要求并手动发送。</div>
      ${computerButton(page,node)}</section>`;
  }

  function currentComputerIssue(page,node,box) {
    const chat=box.history;
    if (!ui.inspectorOpen || !node.orcaSessionId || node.planId || box.stepSid ||
        !chat || chat.orcaSessionId!==node.orcaSessionId || chat.agent && chat.agent!==(node.launchedAgent || node.agent) ||
        box.dataset.stream!==JSON.stringify([page.id,node.id,node.sessionHost || node.host,node.orcaSessionId,node.planId]) ||
        !['done','failed','idle'].includes(chat.state) || node.liveState!==chat.state ||
        (node.failureKey && node.failureKey!==chat.failureKey) || ui.busyNodes.has(node.id) ||
        getNodeOptimisticSends(node.id).some(o=>!o.stopped && o.state!=='failed')) return false;
    const session=ui.snap.orcaSessions?.find(s=>s.orcaSessionId===node.orcaSessionId && s.host===(node.sessionHost || node.host));
    if (session?.nativeTurn && chat.nativeTurn && session.nativeTurn!==chat.nativeTurn) return false;
    return computerBlocked(chat);
  }

  function nativeDesktopRecovery(box) {
    const page=activePage(),node=page?.nodes.find(n=>n.id===ui.inspectorNodeId);
    const chat=box.history;
    if (node?.agent!=='codex-native' || !currentComputerIssue(page,node,box)) return;
    const index=chat.entries.findLastIndex(e=>e.role==='user');
    const user=chat.entries[index];
    const raw=String(user?.text || user?.content || '').trim().replace(/\r\n/g,'\n');
    const text=unpackPrompt(raw).trim();
    // Fail closed when a partial envelope, attachment placeholder or synthetic stop survives decoding.
    const unsafe=/【(?:MindFlow|上游\/前序节点接力背景|本节点挂载的输入上下文|当前节点|用户指令|附图|附件文件)|^\s*- \[(?:附件|附图) \d+:|^⏹ 已请求停止|^请查看(?:附图|附件|并处理所附文件)。?$|^<environment_context>|^# AGENTS\.md instructions/m.test(text);
    return {page,node,pageId:page.id,nodeId:node.id,stream:box.dataset.stream,sessionId:node.orcaSessionId,turn:chat.nativeTurn,ordinal:user?.ordinal,
      text:unsafe?'':text,local:canOpenDesktop(node)};
  }

  function desktopRecoveryHtml(box) {
    const recovery=nativeDesktopRecovery(box);
    if (!recovery) return '';
    const hint=recovery.local
      ? (recovery.text?'仅复制本轮指令文字，不含附件。请在桌面粘贴并手动发送。':'请在原桌面会话核对指令和附件后手动发送。')
      : '请在所属 Mac 的本机面板打开原桌面会话。';
    return `<section class="cli-recovery">
      <strong>浏览器或电脑操作受限</strong>
      ${computerButton(recovery.page,recovery.node)}
      <div>Codex CLI 与桌面端权限分开。请在桌面确认授权。${hint}</div>
      ${recovery.local?`<button type="button" class="icon-pill-btn" data-cli-recover>${recovery.text?'复制指令并打开原桌面会话':'打开原桌面会话'} ↗</button>`:''}
    </section>`;
  }

  async function recoverInDesktop(button) {
    const box=byId('ins-messages');
    const target=nativeDesktopRecovery(box);
    if (!target?.local || !box.contains(button) || button.disabled) return;
    button.disabled=true;
    try {
      if (target.text && !await copyText(target.text,'指令文字已复制，未发送')) return;
      const current=nativeDesktopRecovery(box);
      if (!current?.local || current.stream!==target.stream || current.turn!==target.turn || current.ordinal!==target.ordinal ||
          current.text!==target.text || !box.contains(button)) return showToast('会话或指令已变化，未打开桌面');
      await openDesktopNode(target.pageId,target.nodeId,target.sessionId);
    } finally { button.disabled=false; }
  }

  async function recoverFailedTurn(op) {
    const box=byId('ins-messages'),chat=box.history,inp=byId('ins-input');
    const node=activePage()?.nodes.find(n=>n.id===ui.inspectorNodeId);
    if (!node || node.liveState!=='failed' || box.stepSid || chat?.state!=='failed' ||
        chat.orcaSessionId!==node.orcaSessionId || (node.failureKey && chat.failureKey!==node.failureKey) || ui.busyNodes.has(node.id)) return;
    const user=chat.entries.findLast(e=>e.role==='user' && (!chat.journal?.errorEntry || e.ordinal<chat.journal.errorEntry.ordinal));
    const raw=user?.text || chat.retryText || '';
    const text=unpackPrompt(raw).trim();
    if (!text || text==='⏹ 已请求停止当前对话') return showToast('没有可重试的用户指令');
    if (inp.value.trim() || pendingImages(inp.dataset.images).length) return showToast('请先处理当前草稿或附件');
    inp.value=text;
    inp.dispatchEvent(new Event('input',{bubbles:true}));
    inp.focus();
    if (op==='retry') {
      const attachments=extractMessageImages(raw);
      if (user?.images?.length || attachments.images?.length || attachments.files?.length) return showToast('已恢复文字，请核对并重新添加附件后发送');
      await sendInspectorPrompt();
    }
  }

  byId('ins-messages').addEventListener('click',async ev=>{
    const desktop=ev.target.closest('[data-cli-recover]');
    if (desktop) return runUiTask(()=>recoverInDesktop(desktop));
    const recovery=ev.target.closest('[data-turn-op]');
    if (recovery) return recoverFailedTurn(recovery.dataset.turnOp);
    const optBtn = ev.target.closest('[data-opt-op]');
    if (optBtn) {
      const nodeId = ui.inspectorNodeId;
      const list = getNodeOptimisticSends(nodeId);
      const opt = list.find(x => x.id === optBtn.dataset.optId);
      if (!opt) return;
      if (optBtn.dataset.optOp === 'retry') {
        const node=activePage()?.nodes.find(n=>n.id===nodeId);
        if (opt.computerTarget) return showToast('请撤回到输入框，重新核对电脑操控目标后发送。');
        if (!opt.answerQuestion && node && sessionRelay(node)==='conversation') {
          if (queueNextMessage(node,'conversation')) return showToast('请撤回修改后加入待发队列');
          opt.steer=false;
          opt.launching=true;
        }
        void dispatchOptimisticSend(opt);
        return;
      }
      if (optBtn.dataset.optOp === 'restore') {
        const rest = list.filter(x => x.id !== opt.id);
        if (rest.length) optimisticSends.set(nodeId, rest);
        else optimisticSends.delete(nodeId);
        repaintOptimisticInPlace(nodeId, false);
        const inp = byId('ins-input');
        const cur = inp.value.trim();
        inp.value = cur ? `${opt.text}\n${cur}`.trim() : (opt.text || '');
        storeDraft(inp.dataset.key, inp.value);
        resizeComposer(inp);
        const atts = [...(opt.images || []), ...(opt.files || [])];
        if (atts.length) addPreloadedAttachments(atts);
        updateSendAvailability();
        inp.focus();
        return;
      }
    }
    const button = ev.target.closest('[data-chat]');
    if (!button) return;
    const action = button.dataset.chat;
    if (action === 'older') {
      button.disabled=true;
      button.textContent='正在读取…';
      return void refreshInspectorChat(false,true).finally(()=>{
        button.disabled=false;
        button.textContent='加载更早的 '+runtime+' 记录 ↑';
      });
    }
    if (action === 'code') return void copyText(button.closest('.code-block').querySelector('code').textContent,'代码已复制');
    const entry = ev.currentTarget.messages[button.closest('article').dataset.index];
    const raw = String(entry.text || entry.content || entry.summary || '').trim();
    const text = entry.role === 'user' ? unpackPrompt(raw) : raw;
    if (action === 'copy') return void copyText(text,'消息已复制');
    if (action === 'reuse' && !ev.target.closest('#ins-messages').stepSid) {
      if (composer.value.trim() && !await askAction('替换当前草稿？','输入框中未发送的内容将被这条消息替换。','替换草稿',true)) return;
      composer.value = text;
      composer.oninput();
      composer.focus();
    }
  });
