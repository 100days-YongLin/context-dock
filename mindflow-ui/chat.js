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
      if (!rawText && !e.images?.length) continue;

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
      const unpacked=isUser?extractMessageImages(rawText):{text:rawText,images:[],files:[]};
      const text=isUser?unpackPrompt(rawText):rawText;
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
        ${visibleText.trim() ? `<div class="msg-body">${isUser ? esc(visibleText) : formatMessageBodyHtml(visibleText)}</div>` : ''}
        ${imageMarkup(images)}
        ${typeof fileAttachmentMarkup === 'function' ? fileAttachmentMarkup(files) : ''}
        ${text === unpacked.text || images.length || files.length ? '' : '<details class="prompt-source"><summary>附加上下文 · 查看原文</summary><pre>'+esc(rawText)+'</pre></details>'}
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
        if (normOpt && (unpackedText === normOpt || raw.includes(normOpt))) return true;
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
          <span class="msg-delivery-err">发送失败：${esc(opt.error || '网络异常')}</span>
          <span class="msg-delivery-ops">
            <button type="button" class="opt-act retry" data-opt-op="retry" data-opt-id="${esc(opt.id)}">重试</button>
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

  async function openNodeChat(nodeId) {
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
    if (!mobileMedia.matches) {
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
    if (typeof savePersistedNavState === 'function') savePersistedNavState();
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
    const modelMeta = findModelMeta(node.agent,node.model);
    showTaskDetails(page,node);
    const box = document.getElementById('ins-messages');
    const stream = JSON.stringify([page.id,node.id,node.sessionHost || node.host,node.orcaSessionId,node.planId]);
    const switching = box.dataset.stream !== stream;
    if (switching) {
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
      if (node.planStepState === 'sending' || node.planStepState === 'running') {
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
    const version = JSON.stringify([node.liveState,node.lastAssistantMessage,node.agent,node.model]);
    const hasActiveOpt = getNodeOptimisticSends(node.id).some(o => o.state !== 'failed');
    const busy = ['working','waiting','blocked'].includes(node.liveState) || ui.busyNodes.has(node.id) || hasActiveOpt;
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
        pageId:page.id,nodeId:node.id,expectedSessionId:node.orcaSessionId,
        cursor:older ? box.history.cursor : undefined
      });
      if (reqSeq !== ui.chatReqSeq || stream!==box.dataset.stream) return;
      if (next.orcaSessionId && next.orcaSessionId!==node.orcaSessionId) throw Error('会话已切换，请刷新');
      if (older && next.state==='offline') throw Error('设备离线，暂时不能加载更早记录');
      const chat=mergeHistory(box.history,next,older);
      chat.state ||= node.liveState;
      if (chat.state!=='offline') box.history=chat;
      const nearBottom = (switching && !cached) || (!switching && forceScrollBottom) || (box.scrollHeight - box.scrollTop - box.clientHeight < 90);
      box.version=version;
      box.checkedAt=Date.now();
      const signature=JSON.stringify([modelMeta.cleanLabel,chat.state,chat.epoch,chat.cursor,chat.entries]);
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
      const nav=chat.cursor ? '<button class="history-link" data-chat="older">加载更早的 Orca 记录 ↑</button>'
        : chat.epoch ? '<div class="history-note">已到 Orca 当前会话开头</div>'
        : chat.entries?.length>=100 ? '<div class="history-note">当前设备仅返回最近 100 条记录</div>' : '';
      const html = nav + renderChatStreamHtml(
        chat.entries || [],
        modelMeta.cleanLabel,
        chat.state,
        chat.offlineHostLabel
      );
      const messages = chat.entries || [];
      const offset=box.scrollHeight-box.scrollTop;
      paintChat(box,html,messages,!older && nearBottom);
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
  const queueWrites = new Map();

  // Replay pending moves over confirmed IDs, retaining only messages still in the live queue.
  function projectQueueOrder(queue,write) {
    const items = new Map(queue.map(item=>[item.id,item]));
    const ids = [...new Set([...write.saved,...items.keys()])].filter(id=>items.has(id));
    for (const {itemId,toIndex} of write.moves) {
      const from = ids.indexOf(itemId);
      if (from >= 0) ids.splice(toIndex,0,ids.splice(from,1)[0]);
    }
    return ids.map(id=>items.get(id));
  }

  async function moveQueueItem(page,node,itemId,toIndex) {
    const queue = node.messageQueue;
    const from = queue.findIndex(q=>q.id===itemId);
    if (from<0 || toIndex<0 || toIndex>=queue.length || from===toIndex) return;
    if (queue.some(q=>q.pending)) return showToast('消息正在入队，请稍后调整顺序');
    const pageId = page.id, nodeId = node.id;
    const key = JSON.stringify([pageId,nodeId]);
    const pending = queueWrites.get(key);
    const write = pending || {saved:queue.map(q=>q.id),moves:[]};
    write.moves.push({op:'reorder',pageId,nodeId,itemId,toIndex});
    queueWrites.set(key,write);
    renderQueueTray(page,node);
    if (pending) return;

    // Serialize requests for this node so rapid keyboard moves cannot overtake each other.
    while (write.moves.length) {
      try {
        const {snapshot} = await callHub('mindflow.queue',write.moves[0]);
        const saved = snapshot.pages.find(p=>p.id===pageId)?.nodes.find(n=>n.id===nodeId);
        if (saved) write.saved = (saved.messageQueue || []).map(q=>q.id);
      } catch (err) {
        showToast('队列顺序保存失败 · '+err.message);
      }
      write.moves.shift();
      if (!write.moves.length) queueWrites.delete(key);
      const current = ui.snap.pages.find(p=>p.id===pageId);
      const live = current?.nodes.find(n=>n.id===nodeId);
      if (!live?.messageQueue) continue;
      live.messageQueue = projectQueueOrder(live.messageQueue,write);
      if (activePage()?.id===pageId && ui.inspectorNodeId===nodeId) renderQueueTray(current,live);
    }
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
    const pending = queueWrites.get(key);
    if (pending && node.messageQueue) node.messageQueue = projectQueueOrder(node.messageQueue,pending);
    if (tray.dataset.key===key && tray.classList.contains('reordering-queue')) return;
    tray.dataset.key = key;
    const queue = Array.isArray(node.messageQueue) ? node.messageQueue : [];
    const sig = JSON.stringify([key,queue]);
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
    tray.innerHTML = `<div class="queue-head"><span>待发队列 · ${queue.length} 条（当前轮完成后按序自动发送）</span></div>` +
      queue.map((q, idx) => {
        const attCount = (q.imageMeta?.length || 0) + (q.fileMeta?.length || 0);
        const attNames = [...(q.imageMeta || []), ...(q.fileMeta || [])].map(a => a.name).join('、');
        return `<div class="queue-card${movable?' movable':''}" data-qid="${esc(q.id)}" tabindex="0"
          ${movable?'aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown" title="上下拖动调整发送顺序 · Alt+↑/↓"':''}>
          ${movable?'<span class="queue-grip" aria-hidden="true">⠿</span>':''}
          <span class="queue-idx">#${idx + 1}</span>
          <span class="queue-text" title="${esc(q.sendError || q.text || attNames)}">${q.sendError?'⚠ 发送失败 · ':''}${esc(q.text || '［仅附件］')}${attCount ? ` <small class="queue-att-tag">附件×${attCount}</small>` : ''}</span>
          <span class="queue-ops">
            <button type="button" class="mini-tool" data-queue-op="withdraw" data-qid="${esc(q.id)}" title="撤回至输入框编辑">编辑</button>
            <button type="button" class="mini-tool queue-now" data-queue-op="sendNow" data-qid="${esc(q.id)}" title="立即插队发送 (--now)">插队</button>
            <button type="button" class="mini-tool danger" data-queue-op="remove" data-qid="${esc(q.id)}" title="移除">×</button>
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
    btn.disabled = true;
    void runUiTask(async () => {
      try {
        const res = await callHub('mindflow.queue',{op,pageId:page.id,nodeId,itemId});
        if (res?.snapshot && activePage()?.id === page.id) ui.snap = res.snapshot;
        if (op === 'withdraw' && res?.withdrawn) {
          const inp = byId('ins-input');
          const cur = inp.value.trim();
          inp.value = cur ? `${res.withdrawn.text}\n${cur}`.trim() : (res.withdrawn.text || '');
          storeDraft(inp.dataset.key, inp.value);
          resizeComposer(inp);
          const restoredAtts = [
            ...(res.withdrawn.images || []).map(x => ({ ...x, isImage: true })),
            ...(res.withdrawn.files || []).map(x => ({ ...x, isImage: false }))
          ];
          if (restoredAtts.length) addPreloadedAttachments(restoredAtts);
          updateSendAvailability();
          inp.focus();
        }
        renderAll(true);
        const updatedNode = activePage()?.nodes?.find(n => n.id === nodeId);
        if (updatedNode) showTaskDetails(activePage(), updatedNode);
      } finally {
        btn.disabled = false;
      }
    });
  });

  async function dispatchOptimisticSend(optEntry) {
    const { pageId, nodeId: targetNodeId } = optEntry;
    optEntry.state = 'sending';
    optEntry.error = '';
    ui.busyNodes.add(targetNodeId);
    const curPage = activePage();
    const curNode = curPage?.id === pageId ? curPage.nodes.find(n => n.id === targetNodeId) : null;
    if (curPage && curNode && ui.inspectorNodeId === targetNodeId) showTaskDetails(curPage, curNode);
    renderAll(true);
    repaintOptimisticInPlace(targetNodeId, true);

    try {
      const result = await callHub('mindflow.runNode', {
        pageId,
        nodeId: targetNodeId,
        ...(optEntry.targetWorkDir ? { targetWorkDir: optEntry.targetWorkDir } : {}),
        images: optEntry.images,
        files: optEntry.files,
        steer: Boolean(optEntry.steer),
        promptOverride: optEntry.text
      });
      optEntry.state = 'sent';
      optEntry.sentAt = Date.now();
      if (activePage()?.id === pageId) ui.snap = result;
      repaintOptimisticInPlace(targetNodeId, true);
      renderAll(true);
      if (ui.inspectorNodeId === targetNodeId) await refreshInspectorChat(true);
    } catch (err) {
      optEntry.state = 'failed';
      optEntry.error = err instanceof Error ? err.message : String(err);
      repaintOptimisticInPlace(targetNodeId, true);
      showToast('发送失败：' + optEntry.error);
    } finally {
      ui.busyNodes.delete(targetNodeId);
      const pAfter = activePage();
      if (ui.inspectorNodeId === targetNodeId && pAfter?.id === pageId) {
        const nAfter = pAfter.nodes.find(n => n.id === targetNodeId) || curNode;
        if (nAfter) showTaskDetails(pAfter, nAfter);
      }
      renderAll(true);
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
    if (node.planId || (!text && !allAttachments.length) || !checkTarget(node)) return;
    if (allAttachments.some(i=>!i.dataUrl)) return showToast('正在读取附件，请稍候');
    if (byId('ins-send-btn').disabled) return showToast(byId('relay-note').textContent);
    const project = byId('target-project');
    if (!project.hidden && !project.value) {
      project.focus();
      return showToast('请先选择目标机器的 Orca 项目');
    }
    const rawImages = allAttachments.filter(x => x.isImage).map(x => ({ ...x }));
    const rawFiles = allAttachments.filter(x => !x.isImage).map(x => ({ ...x }));
    const key = inp.dataset.key;

    const relay = node.orcaSessionId && (effortRelay(node) || Boolean(node.launchedModel && node.model && node.launchedModel !== node.model)
      || (node.launchedAgent && node.launchedAgent !== node.agent)
      || (node.sessionHost && node.sessionHost !== node.host)
      || (node.launchedHost && !['auto','local',node.host].includes(node.launchedHost)));
    const isSessionBusy = Boolean(
      node.orcaSessionId &&
      !relay &&
      (['working', 'waiting', 'blocked'].includes(node.liveState) || ui.busyNodes.has(targetNodeId))
    );

    // 0ms 立即清空输入框与附件栏，给用户明确的回车即时反馈
    for (const item of allAttachments) removeImage(imageKey, item);
    storeDraft(key, null);
    inp.value = '';
    resizeComposer(inp);
    updateSendAvailability();
    if (!mobileMedia.matches) inp.focus();

    if (isSessionBusy && !steer) {
      const tempId = 'q_opt_' + Date.now();
      node.messageQueue = Array.isArray(node.messageQueue) ? node.messageQueue : [];
      node.messageQueue.push({
        id: tempId,
        text,
        imageMeta: rawImages.map(x => ({ name: x.name })),
        fileMeta: rawFiles.map(x => ({ name: x.name, size: x.size })),
        pending: true
      });
      renderQueueTray(page, node);
      try {
        const qRes = await callHub('mindflow.queue', {
          op: 'enqueue',
          pageId: page.id,
          nodeId: targetNodeId,
          text,
          images: rawImages,
          files: rawFiles
        });
        if (qRes?.snapshot && activePage()?.id === page.id) ui.snap = qRes.snapshot;
        renderAll(true);
        const refreshedNode = activePage()?.nodes?.find(n => n.id === targetNodeId);
        if (refreshedNode) showTaskDetails(activePage(), refreshedNode);
      } catch (err) {
        node.messageQueue = (node.messageQueue || []).filter(q => q.id !== tempId);
        renderQueueTray(page, node);
        if (!inp.value.trim()) {
          inp.value = text;
          storeDraft(key, text);
          resizeComposer(inp);
        }
        if ([...rawImages, ...rawFiles].length) addPreloadedAttachments([...rawImages, ...rawFiles]);
        updateSendAvailability();
        showToast(err instanceof Error ? err.message : String(err));
      }
      return;
    }

    if (ui.busyNodes.has(targetNodeId) && !steer) return;
    const box = byId('ins-messages');
    const curEntries = Array.isArray(box?.messages) ? box.messages : [];
    const baselineUserCount = curEntries.filter(m => m && m.role === 'user').length;
    const totalBytes = [...rawImages, ...rawFiles].reduce((s, a) => s + (Number(a.size) || 0), 0);
    const optEntry = {
      id: 'opt_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7),
      pageId: page.id,
      nodeId: targetNodeId,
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
        closeAtPopover();
        return;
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

  byId('ins-messages').addEventListener('click',async ev=>{
    const optBtn = ev.target.closest('[data-opt-op]');
    if (optBtn) {
      const nodeId = ui.inspectorNodeId;
      const list = getNodeOptimisticSends(nodeId);
      const opt = list.find(x => x.id === optBtn.dataset.optId);
      if (!opt) return;
      if (optBtn.dataset.optOp === 'retry') {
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
        button.textContent='加载更早的 Orca 记录 ↑';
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
