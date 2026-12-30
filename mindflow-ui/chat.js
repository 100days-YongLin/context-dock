  function renderChatStreamHtml(entries, modelLabel, chatState, offlineHostLabel, allowStop=false, {readOnly=false,quiet=false,atStart=true,modelId='',models=[],previewImages=true,epoch='',runtime='Orca',owner}={}) {
    if (chatState==='offline' && !entries?.length)
      return `<div class="sys-note-pill" style="margin:auto;padding:16px 18px">该会话所在的算力机器 <strong>${esc(offlineHostLabel || '算力节点')}</strong> 当前离线。<br/>设备重新上线后将自动恢复对话。</div>`;
    const stopNote='<div class="sys-note-pill">'+(chatState!=='interrupted'?'该轮已停止':owner?.messageQueue?.length?'上一轮已停止':'当前轮已停止')+'</div>';
    const stopped=e=>e?.kind==='error' && (e.text==='直连任务已停止' || e.state==='interrupted');
    const progress=!readOnly && chatState==='working' && !quiet;
    const notice=!readOnly && (quiet?'长时间未收到新进展，运行结果尚未确认。':
      {'pending-question':'待确认，请查看提问。',waiting:'等待中',blocked:'需处理'}[chatState]);
    // Compute turn boundaries and contiguous tool/image runs from visible rows only.
    // Click handlers and scroll anchors still refer to the original journal.
    let indexes;
    const firstHidden=Array.isArray(entries)?entries.findIndex(e=>e?.role==='user' && isChildQuestionNotice(e,owner)):-1;
    if (firstHidden>=0) {
      indexes=[];
      entries=entries.filter((e,i)=>{
        if (i===firstHidden || (i>firstHidden && isChildQuestionNotice(e,owner))) return false;
        indexes.push(i);
        return true;
      });
    }
    const original=i=>indexes?indexes[i]:i;
    const lastUser=progress && Array.isArray(entries) ? entries.findLastIndex(e=>e?.role==='user') : -1;
    if (!Array.isArray(entries) || (!entries.length && !progress && !notice)) {
      if (chatState==='interrupted') return stopNote;
      if (readOnly) return '<div class="history-empty">暂无历史消息。</div>';
      return `<div style="margin:auto;color:var(--muted);font-size:12px">暂无消息，可在下方输入指令。</div>`;
    }

    const blocks = [];
    let firstUser=atStart;
    const rowKey=index=>esc(String(entries[index]?.ordinal ?? original(index)));
    const {views,runs,repeated}=imageViewRuns(entries);
    const toolLine=(t,live=false)=>esc(t.name || '工具')+' · '+esc(
      t.state==='running' && !live ? '调用记录' : t.summary || t.state || '已调用');
    const previews=(images,id)=>images.length && !previewImages
      ? '<span class="view-missing">打开完整对话查看图片</span>' : imageMarkup(images,id);
    function viewPreview(e,index) {
      if (e.imageUnavailable || !e.images?.some(img=>img?.path)) {
        return '<span class="view-missing">此步骤的原图无法还原</span>';
      }
      // Older workers only return a mutable path. Never load a later file as
      // evidence of what was visible during a previous view.
      const available=e.images.filter(img=>img?.path && !repeated.has(img.path));
      const missing=available.length<e.images.length ? '<span class="view-missing">多次查看使用同一路径，无法确认当时的图片</span>' : '';
      return previews(available,epoch+':'+(e.ordinal ?? original(index)))+missing;
    }
    function viewGroup(start,{first,last,count}) {
      let body='',number=0;
      for (let i=start;i<=last;i++) {
        const e=entries[i];
        if (e.kind==='tool') body+='<div class="view-tool">'+toolLine(e)+'</div>';
        else body+='<div class="view-step"><span>第 '+(++number)+' 次查看</span>'+viewPreview(e,i)+'</div>';
      }
      return '<details class="image-views" data-chat-row="views-'+rowKey(first)+'"><summary>'+ICONS.image+
        ' 已查看 '+count+' 张图片</summary>'+body+'</details>';
    }
    let toolBatch = [], toolStart;

    const flushTools = () => {
      if (toolBatch.length === 0) return;
      const running = progress && toolStart>lastUser && toolBatch.some((t) => t.state === 'running');
      const uniqueNames = [...new Set(toolBatch.map((t) => t.name || 'tool'))].slice(0, 4);
      blocks.push(`<details class="tool-steps" data-chat-row="tools-${rowKey(toolStart)}"><summary>
        ${running ? ICONS.spinner : ICONS.tool} ${running ? '正在执行' : '工具记录'} ${toolBatch.length} 步 · ${esc(uniqueNames.join('、'))}
        </summary>${toolBatch.map(t=>'<div>'+toolLine(t,running)+'</div>').join('')}</details>`);
      toolBatch = [];
    };

    const latestFailure=chatState==='failed' ? entries.findLast(e=>e.kind==='error') : null;
    function errorCard(e) {
      if (stopped(e)) return e===entries.at(-1) ? stopNote : '<div class="sys-note-pill">该轮已停止</div>';
      const issue=deliveryIssue(e.text) || deliveryIssue(e.detail);
      if (issue) {
        return `<div class="turn-error" role="group" aria-label="${issue}">
          <strong>${issue}</strong><div>${sessionPauseHint(issue,runtime)}</div></div>`;
      }
      const seconds=Math.round((e.durationMs || 0)/1000);
      const duration=seconds ? (seconds>=60?Math.floor(seconds/60)+' 分 ':'')+seconds%60+' 秒' : '';
      return `<div class="turn-error" role="group" aria-label="执行失败">
        <strong><span aria-hidden="true">!</span>执行失败<small>${duration}</small></strong>
        <div>${esc(e.text || '未能完成此回复')}</div>
        ${e.detail?'<details><summary>详情</summary><pre>'+esc(e.detail)+'</pre></details>':''}
        ${allowStop && e===latestFailure?'<footer><button type="button" data-turn-op="retry">重试上一条</button><button type="button" data-turn-op="edit">编辑/换模型重发</button></footer>':''}
      </div>`;
    }
    for (let index=0;index<entries.length;index++) {
      const e=entries[index];
      if (!e) continue;
      const run=runs.get(index);
      if (run) {
        flushTools();
        blocks.push(viewGroup(index,run));
        index=run.last;
        continue;
      }
      if (e.kind==='error') {
        flushTools();
        if (e!==latestFailure) blocks.push(errorCard(e));
        continue;
      }
      if (e.kind === 'tool') {
        if (!toolBatch.length) toolStart=index;
        toolBatch.push(e);
        continue;
      }

      const rawText = String(e.text || e.content || e.summary || '').trim();
      if (!rawText && !e.images?.length && !e.imageUnavailable && !e.imageCount && !views.has(index)) continue;

      flushTools();

      const browserMatch = rawText.match(/^::browser-complete\{title="([^"]*)"\}$/);
      if (browserMatch) {
        blocks.push(`<div class="tool-group-pill">${ICONS.check}<span>${esc(browserMatch[1] || '完成浏览器验证')}</span></div>`);
        continue;
      }

      if (e.role === 'system') {
        blocks.push(`<div data-chat-row="sys-${rowKey(index)}" class="sys-note-pill">${esc(rawText.slice(0, 260))}</div>`);
        continue;
      }

      const isUser = e.role === 'user';
      const unpacked=isUser?extractMessageImages(rawText):{text:rawText,images:[],files:[]};
      const decoded=isUser?unpackPrompt(rawText):rawText;
      const text=isUser?browserText(decoded):decoded;
      const relayEnvelope=isUser && unpacked.text.startsWith('【上游/前序节点接力背景】\n') &&
        unpacked.text.includes('\n【MindFlow 对话接力】\n') && text!==unpacked.text;
      if (relayEnvelope && firstUser) blocks.push(renderRelayHistory(unpacked.text,modelLabel,modelId,models));
      if (isUser) firstUser=false;
      // Text may supply a display name, never a file to request.
      const images=(Array.isArray(e.images)?e.images:[]).slice(0,10).map(img=>{
        if (e.imageUnavailable || img?.unavailable || typeof img?.path!=='string') return {unavailable:true};
        return {...img,name:img.name || unpacked.images.find(ref=>ref.path===img.path)?.name};
      });
      const count=Number.isSafeInteger(e.imageCount)?e.imageCount:0;
      const expected=Math.min(10,Math.max(count,e.imageUnavailable?1:0,images.length?0:unpacked.images.length));
      while (images.length<expected) images.push({unavailable:true});
      const files=[...(e.files || []),...(unpacked.files || [])].filter(f=>typeof f?.path==='string');
      const visibleText = isUser && images.length && /^(请查看附图。|请查看图片)$/.test(text.trim()) ? '' : text;
      blocks.push(`<article data-chat-row="msg-${rowKey(index)}" data-index="${original(index)}" class="msg-card ${isUser ? 'user' : 'assistant'}${images.length && !visibleText.trim() ? ' media-only' : ''}" aria-label="${isUser ? '你' : esc(modelLabel)}">
        ${visibleText.trim() ? `<div class="msg-body">${isUser && !visibleText.includes('](') ? esc(visibleText) : formatMessageBodyHtml(visibleText)}</div>` : ''}
        ${views.has(index) ? viewPreview(e,index) : previews(images)}
        ${typeof fileAttachmentMarkup === 'function' ? fileAttachmentMarkup(files) : ''}
        ${relayEnvelope || text !== decoded || text === unpacked.text || images.length || files.length ? '' : '<details class="prompt-source"><summary>附加上下文 · 查看原文</summary><pre>'+esc(rawText)+'</pre></details>'}
        <div class="msg-actions">
          <button class="mini-tool" data-chat="copy" title="复制消息" aria-label="复制消息">${ICONS.copy}</button>
          ${isUser && !e.answerQuestion && !readOnly ? '<button class="mini-tool" data-chat="reuse">重新编辑</button>' : ''}
        </div>
      </article>`);
    }
    flushTools();

    if (latestFailure) blocks.push(errorCard(latestFailure));
    if (chatState==='interrupted' && !stopped(entries.at(-1))) blocks.push(stopNote);
    if (notice) blocks.push(`<div class="chat-progress">${notice}
      <button type="button" class="mini-tool" data-chat="verify">刷新核查</button></div>`);
    if (chatState==='offline') blocks.push('<div class="sys-note-pill" role="status">'+
      (entries.length?'设备离线 · 显示已读取的记录，连接后自动更新':'设备离线 · 暂未读取到记录，连接后自动重试')+'</div>');
    if (!blocks.length && !progress) return '<div class="history-empty">暂无消息。</div>';
    if (progress) blocks.push(`<div class="chat-progress chat-working">${ICONS.spinner} 正在处理…
      ${allowStop ? `<button type="button" class="chat-stop-inline" data-action="stop-inspector-prompt">${ICONS.stop}<span>停止</span></button>` : ''}
    </div>`);
    return blocks.join('');
  }

  // Keep the journal intact: message actions and history pagination use its indexes.
  function imageViewRuns(entries) {
    const views=new Set(), runs=new Map(), seen=new Set(), repeated=new Set();
    let run;
    for (const [i,e] of entries.entries()) {
      if (e?.role!=='assistant' || e.kind==='tool' || e.kind==='error' || e.files?.length) continue;
      const text=String(e.text || e.content || e.summary || '').trim();
      if (text && text!=='Viewed image') continue;
      if (e.imageOperation ? e.imageOperation!=='view' : !(text && e.images?.length)) continue;

      const tool=entries[i-1];
      // Only legacy workers need the adjacency heuristic. A modern view
      // without a verified preparation ordinal must not hide a shell step.
      const paired=tool?.kind==='tool' && tool.name==='shell' && ['completed','done','success'].includes(tool.state) &&
        (tool.exitCode==null || tool.exitCode===0) &&
        (tool.ordinal==null || e.ordinal==null || tool.ordinal+1===e.ordinal) &&
        (e.imagePreparationOrdinal!=null ? e.imagePreparationOrdinal===tool.ordinal : !e.imageOperation);
      const start=paired?i-1:i;
      if (!run || run.last+1!==start) run={start,first:i,count:0};
      run.last=i;
      if (++run.count===2) runs.set(run.start,run);
      views.add(i);
      for (const img of e.images || []) {
        const path=img?.path;
        if (!path || e.imageUnavailable) continue;
        if (seen.has(path) && (!e.imageOperation || /(?:^|[\\/])(?:tmp|temp|var[\\/]folders)[\\/]/i.test(path))) repeated.add(path);
        seen.add(path);
      }
    }
    return {views,runs,repeated};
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
      history.entries.map(entry=>{
        if (isChildQuestionNotice(entry)) return '';
        const {role,text}=entry;
        const decoded=role==='user'?unpackPrompt(text):text;
        const body=role==='user'?browserText(decoded):decoded;
        if (!body.trim()) return '';
        return '<div class="msg-card relay-excerpt '+role+'" role="group" aria-label="前文 · '+
          (role==='user'?'你':'助手')+'"><div class="msg-body">'+esc(body)+'</div></div>';
      }).join('')+'<div class="relay-divider relay-change">'+title+'</div>';
  }

  // Keep recent conversations in this panel only. Always revalidate on return.
  const recentChats = new Map();
  ui.hasUnconfirmedSend=(page,node)=>Boolean(node && getNodeOptimisticSends(node.id).some(o=>
    o.pageId===page?.id && o.state==='unconfirmed' && !o.stopped && (!o.originSid || o.originSid===node.orcaSessionId)));
  const optimisticSends = new Map();

  function getNodeOptimisticSends(nodeId) {
    return (nodeId && optimisticSends.get(nodeId)) || [];
  }

  function matchingAttachments(expected, parsed, structured, image) {
    // Prompt names precede generated storage names. Older journals only have paths.
    const paths=new Map();
    for (const item of [...parsed,...(structured || [])]) {
      const {path,name}=item || {};
      if (typeof path==='string' && path && !paths.has(path)) paths.set(path,name);
    }
    if (paths.size!==expected.length) return false;
    const names=expected.map(item=>{
      // Mirror images.mjs without inferring a display name from a generated path.
      const base=String(item.localPath || item.name || '').split(/[\\/]/).at(-1);
      if (item.localPath) return base;
      const clean=base.replace(/[\x00-\x1f\[\]\x7f]/g,'');
      return (image?clean:clean.trim()).slice(0,120);
    });
    for (const name of paths.values()) {
      if (!name) continue;
      let index=names.indexOf(name);
      if (index<0) index=names.indexOf('');
      if (index<0) return false;
      names.splice(index,1);
    }
    return true;
  }

  function reconcileOptimisticSends(nodeId, entries, pageId, sessionId, epoch) {
    const list = optimisticSends.get(nodeId);
    if (!list?.length || !Array.isArray(entries)) return;
    const users=entries.filter(e=>e?.role==='user');
    // A persisted turn can retire exactly one send, even across repeated polls.
    const consumed=new Map();
    const kept=list.filter(opt=>{
      if ((pageId && opt.pageId!==pageId) || opt.state==='failed') return true;
      if (opt.previousSid && (!sessionId || opt.previousSid===sessionId)) return true;
      if (opt.originSid && (opt.originSid!==sessionId || (opt.epoch && epoch && opt.epoch!==epoch))) return true;
      if (opt.waitingForWrite) {
        // This write has not started. Even an identical turn belongs to an earlier send.
        opt.cold=false;
        opt.baselineUserCount=users.length;
        opt.afterOrdinal=entries.at(-1)?.ordinal;
        return true;
      }
      if (opt.cold) {
        opt.cold=false;
        // The first read can already include the echo. Ignore completed old
        // exchanges, but still compare the new tail of this first window.
        let boundary=entries.findLastIndex(e=>e.role==='assistant' && opt.previousReply && e.text===opt.previousReply);
        if (boundary<0) boundary=entries.findLastIndex(e=>e.role==='assistant');
        opt.baselineUserCount=entries.slice(0,boundary+1).filter(e=>e.role==='user').length;
        opt.afterOrdinal=entries[boundary]?.ordinal;
      }
      const text=String(opt.text || '').trim();
      const images=opt.imageMeta || opt.images || [];
      const files=opt.fileMeta || opt.files || [];
      const signature=JSON.stringify([text,images.length,files.length]);
      const prior=consumed.get(signature);
      if (prior) {
        opt.baselineUserCount=Math.max(opt.baselineUserCount || 0,prior.count);
        if (Number.isSafeInteger(prior.ordinal)) opt.afterOrdinal=Math.max(opt.afterOrdinal ?? -1,prior.ordinal);
      }
      const index=users.findIndex((entry,i)=>{
        if (entry.answerQuestion && !opt.answerQuestion) return false;
        if (Number.isSafeInteger(opt.afterOrdinal) && Number.isSafeInteger(entry.ordinal)
          ? entry.ordinal<=opt.afterOrdinal : i<(opt.baselineUserCount || 0)) return false;
        const raw=String(entry.text || entry.content || entry.summary || '').trim();
        // Journal counts include injected rows, but they cannot acknowledge a local answer.
        if (raw.includes('【MindFlow 直属子代理待确认】') && isChildQuestionNotice(entry,{id:nodeId,orcaSessionId:sessionId})) return false;
        const actual=browserText(unpackPrompt(raw)).trim();
        const matches=actual===text || (!text && ['请查看附图。','请查看并处理所附文件。'].includes(actual)) ||
          (opt.answerQuestion && actual.replace(/\s+/g,' ').includes(text.replace(/\s+/g,' ')));
        if (!matches) return false;
        // History can carry the same attachment in both the prompt and the structured fields.
        const parsed=extractMessageImages(raw);
        return matchingAttachments(images,parsed.images,entry.images,true) &&
          matchingAttachments(files,parsed.files,entry.files,false);
      });
      if (index<0) return true;
      consumed.set(signature,{count:index+1,ordinal:users[index].ordinal});
      opt.persisted=true;
      return false;
    });
    if (kept.length) optimisticSends.set(nodeId, kept);
    else optimisticSends.delete(nodeId);
  }

  function renderOptimisticBubblesHtml(nodeId,pageId) {
    const list=getNodeOptimisticSends(nodeId).filter(o=>o.pageId===pageId && !o.stopped);
    if (!list.length) return '';
    const task=activePage()?.nodes.find(n=>n.id===nodeId), blocked=task?.sessionBlocked;
    return list.map(opt => {
      const hasMediaOnly = (opt.images?.length || 0) > 0 && !String(opt.text || '').trim();
      const galleryHtml = opt.images?.length ? `<div class="msg-gallery" data-count="${opt.images.length}">${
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
        const label = opt.answerQuestion ? '正在发送答复…' : opt.waitingForWrite ? '等待插队发送…' :
          opt.launching ? `正在启动会话并发送${sizeNote}…` : opt.steer ? `正在插队发送${sizeNote}…` : `正在发送${sizeNote}…`;
        statusHtml = `<div class="msg-delivery sending" role="status">${ICONS.spinner}<span>${esc(label)}</span></div>`;
      } else if (opt.state === 'sent') {
        statusHtml = `<div class="msg-delivery sent" ${!opt.steer && !opt.answerQuestion && !opt.stopped ? 'data-await-echo' : ''} role="status">${ICONS.check}<span>已提交 · 等待对话同步…</span></div>`;
      } else if (opt.state==='failed' || opt.state==='unconfirmed') {
        const review=blocked || opt.manualReview;
        const action=blocked && !historicalQueue(task)?'核对并恢复':review?'核对会话':opt.state==='unconfirmed'?'核对后重试':'重试';
        const label=opt.state==='unconfirmed' || opt.deliveryIssue ? opt.error : /已取消派发/.test(opt.error)?'已取消派发':'发送失败：'+(opt.error || '网络异常');
        statusHtml = `<div class="msg-delivery ${opt.state}" role="alert">
          <span class="msg-delivery-err">${esc(label)}</span>
          <span class="msg-delivery-ops">
            <button type="button" class="opt-act ${review?'review':'retry'}" data-opt-op="${review?'review':'retry'}" data-opt-id="${esc(opt.id)}">${action}</button>
            <button type="button" class="opt-act restore" data-opt-op="restore" data-opt-id="${esc(opt.id)}">${opt.state==='unconfirmed'?'恢复草稿':'撤回修改'}</button>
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

  function paintChat(box, html, messages, mode, added=0) {
    const viewport=chatViewport(box);
    viewport.before(mode);
    const nodeId = ui.inspectorNodeId;
    const pageId=activePage()?.id;
    const refresh=!mode && box.messages?.length && messages?.length && box.renderedBase!==html;
    box.messages = messages;
    box.baseHtml = html;
    if (nodeId && Array.isArray(messages) && messages.length) {
      const node=activePage()?.nodes.find(n=>n.id===nodeId);
      reconcileOptimisticSends(nodeId,messages,pageId,box.history?.orcaSessionId || node?.orcaSessionId,box.history?.epoch);
    }
    if (getNodeOptimisticSends(nodeId).some(o=>o.pageId===pageId && o.state==='sending')) turnFiles.clear();
    const render=()=>renderChatRows(box,viewport,nodeId,pageId,html,added);
    if (!viewport.hold(render,refresh)) render();
  }

  function renderChatRows(box,viewport,nodeId,pageId,html,added) {
    const optHtml = renderOptimisticBubblesHtml(nodeId,pageId);
    const effectiveBase = optHtml && box.isPlaceholder ? '' : html;
    const fullHtml = effectiveBase + optHtml;
    const newScope=syncPreviewScope(box);
    const changed=newScope || box.lastHtml !== fullHtml;
    if (changed) {
      // Keep long transcripts, previews and expanded tools mounted on delivery changes.
      if (!newScope && box.lastHtml!=null && box.renderedBase===effectiveBase) {
        for (const el of box.querySelectorAll(':scope > .optimistic')) el.remove();
        box.insertAdjacentHTML('beforeend',optHtml);
      } else {
        updateTranscript(box,fullHtml,newScope,added);
        box.renderedBase=effectiveBase;
      }
      box.lastHtml = fullHtml;
      updateSendAvailability();
      bindOptimisticPreviews(box, nodeId);
    }
    viewport.after(changed);
    if (changed) {
      const page=activePage(), node=page?.nodes.find(n=>n.id===nodeId);
      const pending=ui.hasUnconfirmedSend(page,node);
      if (node && Boolean(box.unconfirmed)!==pending) {
        box.unconfirmed=pending;
        showTaskDetails(page,node);
        renderWorkflowTrees();
      }
    }
  }

  function repaintOptimisticInPlace(nodeId, follow = false) {
    if (ui.inspectorNodeId !== nodeId) return;
    const box = byId('ins-messages');
    if (!box || box.ownerKey!==queueKey(activePage()?.id,nodeId)) return;
    paintChat(box, box.baseHtml ?? '', box.messages || [], follow?'end':undefined);
  }

  async function openNodeChat(nodeId,{autoPan=false}={}) {
    if (ui.activeOverview && !activePage()?.nodes.some(n=>n.id===nodeId)) useOverviewOwner(findNodeOwnerPage(nodeId)?.id,{keepInspector:true});
    const page = activePage();
    if (!page?.nodes.some(n => n.id === nodeId)) return;
    const finished = currentNotifItems.find(hit=>hit.kind==='finished' && !hit.muted &&
      hit.members.some(row=>row.page?.id===page.id && row.node.id===nodeId));
    if (finished) dismissNotification(finished.key);
    sessionIntent++;
    const isSwitchingNode = ui.inspectorNodeId !== nodeId || !ui.inspectorOpen;
    ui.inspectorNodeId = nodeId;
    ui.inspectorOpen = true;
    document.getElementById('inspector').classList.remove('closed');
    highlightSelectedNodeDomOnly(nodeId);
    if (autoPan && !mobileMedia.matches) {
      const bounds = byId('map-area').getBoundingClientRect();
      const scope=ui.activeOverview ? [...byId('trees-root').children].find(el=>el.dataset.pageId===page.id) : document;
      const card = scope?.querySelector('#'+CSS.escape('wf-node-'+nodeId))?.getBoundingClientRect();
      if (card && card.right > bounds.right - 16) {
        ui.panX += Math.max(bounds.left + 12 - card.left,bounds.right - 16 - card.right);
        applyViewportTransform();
      }
    }
    await refreshInspectorChat(isSwitchingNode,false,true);
  }

  function closeInspector() {
    sessionIntent++;
    ui.inspectorOpen = false;
    turnFiles.clear();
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
  const chatVersion=node=>JSON.stringify([node.liveState,node.stopTurnId,node.steerTurnId,node.liveState==='interrupted' && !!node.messageQueue?.length,node.failureKey,node.lastError,node.sessionHost,node.hasPendingQuestion,node.pendingQuestionKey,node.lastAssistantMessage,node.agent,node.model]);

  function ownerSession(node) {
    return ui.snap.orcaSessions?.find(s=>s.orcaSessionId===node.orcaSessionId && (!node.sessionHost || !s.host || s.host===node.sessionHost));
  }

  function staleHistory(node,chat,session) {
    if (chat.journal?.lastActivityAt) return chat.journal.lastActivityAt<session?.lastActivityAt;
    const at=Number(chat.lastActivityAt || chat.updatedAt);
    return node.runtime==='direct' && at>0 && at<Number(session?.lastActivityAt || session?.updatedAt);
  }

  function inspectorStatus(node,chat,fresh=false) {
    const session=ownerSession(node);
    const activity=Math.max(Number(session?.lastActivityAt)||0,Number(session?.updatedAt)||0,
      Number(chat.journal?.lastActivityAt)||0);
    const quiet=chat.state==='working' && activity>0 && Date.now()-activity>=5*60*1000;
    const key=node.pendingQuestionKey;
    const matches=q=>q?.questions?.length && (!key || key===node.orcaSessionId+':'+q.ordinal);
    const eligible=!chat.archived && !chat.readOnly && !isLegacyCodex(node) &&
      !['failed','interrupted','cancelled','stopped','offline'].includes(chat.state);
    const pending=eligible && needsAnswer(node);
    const question=eligible && (pending || fresh) && matches(chat.pendingQuestion) ? chat.pendingQuestion :
      pending && matches(node.pendingQuestion) ? node.pendingQuestion : null;
    const show=question && !dismissedQuestions.has(node.orcaSessionId+':'+question.ordinal);
    return {question:show?question:null,state:pending || show?'pending-question':chat.state,quiet:quiet && !pending && !show};
  }

  function syncChatState(page,node,state,chat={}) {
    const session=ownerSession(node);
    const journal=chat.journal;
    const snapshotAt=Math.max(Number(session?.lastActivityAt)||0,Number(session?.updatedAt)||0);
    const newer=snapshotAt>0 && Number(journal?.lastActivityAt)>snapshotAt;
    const ended=!journal?.newTurn && ['completed','failed','interrupted','cancelled'].includes(journal?.lastTurnState);
    const resolved=ended && !chat.pendingQuestion && !chatBusy(state) && journal.lastActivityAt>=snapshotAt;
    // A running tool alone cannot revive a finished turn or supersede a live question.
    if (chat.archived || chat.readOnly || staleHistory(node,chat,session)) return node.liveState;
    if (!newer && state==='working' && ['waiting','blocked'].includes(node.liveState)) return node.liveState;
    if (!newer && chatBusy(state) && ['done','failed','interrupted','cancelled','stopped','offline'].includes(node.liveState) &&
        chat.entries?.some(e=>e.kind==='tool' && e.state==='running') && !journal?.newTurn && journal?.lastTurnState!=='running') return node.liveState;
    if (node.hasPendingQuestion && chatBusy(node.liveState) && !resolved && !newer && state!=='failed' && state!=='offline') return node.liveState;
    if (!chatBusy(state) && !['done','idle','failed','interrupted','cancelled','stopped','offline'].includes(state)) return state || node.liveState;
    if (['done','idle'].includes(state) && (ui.busyNodes.has(node.id) || getNodeOptimisticSends(node.id).some(o=>!o.stopped &&
      ((o.state==='sending' && Date.now()-o.createdAt<dispatchTimeout+1000) || (o.state==='sent' && Date.now()-(o.sentAt || o.createdAt || 0)<4500))))) {
      state=chatBusy(node.liveState) ? node.liveState : 'working';
    }
    const retired=resolved && node.hasPendingQuestion;
    if (retired) {
      for (const owner of [node,session]) if (owner) {
        owner.hasPendingQuestion=false;
        owner.pendingQuestionKey='';
        delete owner.pendingQuestion;
        delete owner.pendingQuestionTitle;
      }
    }
    if (session) session.state=state;
    const failureChanged=state==='failed' && (node.lastError!==chat.lastError || node.failureKey!==chat.failureKey);
    if (retired || state!==node.liveState || failureChanged) {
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

  function chatRuntime(node) {
    return isDirectTask(node)?directAgentName(node.agent)+' 直连':isLegacyCodex(node)?'Codex':'Orca';
  }

  // The first authoritative read can race the worker's user entry. Retry reads
  // only, bounded per send, without resetting the normal polling cadence.
  function followChatEcho(box,page,node,seq) {
    const pending=getNodeOptimisticSends(node.id).find(o=>o.pageId===page.id &&
      o.state==='sent' && !o.stopped && !o.persisted && Date.now()-o.sentAt<5000);
    if (!pending || box.retryRead || document.hidden) return;
    const attempt=pending.echoAttempt || 0;
    if (attempt>=3) return;
    pending.echoAttempt=attempt+1;
    setTimeout(()=>{
      if (ui.chatReqSeq!==seq || !ui.inspectorOpen || ui.inspectorNodeId!==node.id ||
          activePage()?.id!==page.id || document.hidden || ui.hubDisconnected ||
          pending.state!=='sent' || pending.stopped || pending.persisted ||
          !getNodeOptimisticSends(node.id).includes(pending)) return;
      void refreshVisibleChat(true);
    },[180,420,900][attempt]);
  }

  const historyPageKey=(stream,history)=>JSON.stringify([stream,history?.epoch,history?.cursor]);
  const historyRetry='<button class="history-link" data-chat="older">读取失败，点击重试</button>';
  async function fetchEarlierChat(box,retry=false) {
    const cursor=box.history?.cursor;
    if (!cursor || box.stepSid || !ui.inspectorOpen) return;
    const key=historyPageKey(box.dataset.stream,box.history);
    if (box.olderPending || (!retry && box.olderFailed===key)) return;
    const request=box.olderPending={key};
    box.olderFailed=null;
    const edge=box.querySelector('[data-history-edge]');
    if (edge) {
      edge.setAttribute('aria-busy','true');
      if (retry) edge.querySelector('button')?.setAttribute('disabled','');
    }
    // Avoid a one-frame loading label when a local page resolves quickly.
    const hint=setTimeout(()=>{
      if (box.olderPending===request && edge?.isConnected && !retry)
        edge.textContent='正在读取更早记录…';
    },250);
    try {
      await refreshInspectorChat(false,true);
    } finally {
      clearTimeout(hint);
      if (box.olderPending===request) {
        box.olderPending=null;
        if (key===historyPageKey(box.dataset.stream,box.history)) {
          box.olderFailed=key;
          const current=box.querySelector('[data-history-edge]');
          if (current) { current.removeAttribute('aria-busy'); current.innerHTML=historyRetry; }
        }
      }
    }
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

  async function refreshInspectorChat(force = false, older = false, opening = false, resume = false) {
    if (!ui.inspectorOpen || !ui.inspectorNodeId) return;
    const page = activePage();
    const node = page?.nodes?.find((n) => n.id === ui.inspectorNodeId);
    if (!node) return closeInspector();
    restoreComposer(node.id);
    const modelMeta = isDirectTask(node)?{cleanLabel:chatRuntime(node)}:isLegacyCodex(node)?{cleanLabel:'Codex'}:findModelMeta(node.launchedAgent || node.agent,node.launchedModel || node.model);
    showTaskDetails(page,node);
    const box = document.getElementById('ins-messages');
    const streamKey=(p,n)=>JSON.stringify([p.id,n.id,n.sessionHost || n.host,n.orcaSessionId,n.planId,isLegacyCodex(n),
      ui.snap.hubMode,ui.snap.hubConfig?.hubUrl,ui.snap.hubConfig?.workerId]);
    const stream=streamKey(page,node), switching=box.dataset.stream!==stream;
    if (switching) {
      renderPendingQuestion(page,node,null);
      ui.chatReqSeq++;
      box.dataset.stream = stream;
      box.ownerKey=queueKey(page.id,node.id);
      box.lastHtml = null;
      box.baseHtml = '';
      box.isPlaceholder = false;
      box.messages = [];
      box.history = null;
      box.olderPending=box.olderFailed=null;
      box.previewRevision=null;
      box.retryRead=false;
      directCommands.hide();
      box.stepSid='';box.panelPlan=null;
    }
    if (!switching) directCommands.refresh();
    if (switching || opening) chatViewport(box).before(node.planId && !box.stepSid?'start':'open');
    if (node.planId && !isLegacyCodex(node)) { box.isPlaceholder = false; return refreshPlanPanel(box,node,switching,force); }
    if (isLegacyCodex(node) && !node.orcaSessionId) {
      box.isPlaceholder=true;
      paintChat(box,'<div class="history-empty">此节点没有已绑定的历史会话。</div>',[]);
      return;
    }
    const creation=pendingNodeCreates.get(node.id);
    if (creation?.node.planStepState==='sending' && !creation.feedback && !creation.cancelLaunch) {
      creation.feedback={id:'launch_'+node.id,pageId:page.id,nodeId:node.id,state:'sending',
        launching:true,text:creation.node.prompt,createdAt:Date.now()};
      optimisticSends.set(node.id,[...getNodeOptimisticSends(node.id),creation.feedback]);
    }
    if (!node.orcaSessionId) {
      box.isPlaceholder = true;
      if (executing(node,taskHost(node,page),findNodePlan(node))) {
        paintChat(box,`<div class="tool-group-pill" style="margin:auto">${ICONS.spinner}<span>正在启动子代理 (${esc(modelMeta.cleanLabel)}) 会话…</span></div>`,[]);
        return;
      }
      const empty = `
        <div style="margin:auto;text-align:center;color:var(--muted);padding:30px 18px;font-size:12.5px">
          <strong>准备开始任务</strong><br/>在下方填写指令，按需添加资料，点击「启动任务」即可在 <strong>${esc(stripLeadingEmoji(findHostMeta(node.host).label))}</strong> 上执行。
        </div>`;
      paintChat(box,empty,[]);
      return;
    }
    if (!switching && (force || opening)) repaintOptimisticInPlace(node.id);
    if (older && (switching || !box.history?.cursor)) return;
    const version = chatVersion(node);
    function transcript(owner,current,chat,status) {
      const runtime=chatRuntime(current);
      const nav=chat.cursor ? '<div class="history-note" data-history-edge role="status">'+
        (box.olderFailed===historyPageKey(stream,chat) ? historyRetry : '')+'</div>'
        : chat.epoch ? '<div class="history-note">已到 '+runtime+' 当前会话开头</div>'
        : chat.entries?.length>=100 ? '<div class="history-note">当前设备仅返回最近 100 条记录</div>' : '';
      return nav + renderChatStreamHtml(
        chat.entries || [],
        modelMeta.cleanLabel,
        status.state,
        chat.offlineHostLabel,!box.stepSid && !isLegacyCodex(current) && (status.state==='failed' || isNodeStoppable(owner,current)),
        {owner:current,runtime,quiet:status.quiet,readOnly:isLegacyCodex(current),atStart:!chat.cursor,epoch:chat.epoch,modelId:node.launchedModel,models:ui.snap.catalog?.models}
      );
    }
    function transcriptKey(owner,current,chat,status) {
      return JSON.stringify([modelMeta.cleanLabel,status.state,status.quiet,status.state==='interrupted' && !!current.messageQueue?.length,isNodeStoppable(owner,current),
        chatRuntime(current),isLegacyCodex(current),!!box.stepSid,node.launchedModel,chat.offlineHostLabel,
        ui.snap.catalog?.models?.map(m=>[m.value,m.model,m.label]),chat.epoch,chat.cursor,chat.entries]);
    }
    const cached = recentChats.get(stream);
    if (switching && cached) box.history=cached.history;
    // Repaint before the request: a slow or failed read must not freeze old controls.
    if (switching || box.version!==version) {
      const history={...(box.previewRevision || box.history),state:node.liveState};
      const status=inspectorStatus(node,history);
      renderPendingQuestion(page,node,{...history,pendingQuestion:status.question});
      if (box.previewRevision || box.history) {
        const reuse=!box.previewRevision && cached && cached.signature===transcriptKey(page,node,history,status);
        paintChat(box,reuse ? cached.html : transcript(page,node,history,status),history.entries);
      }
    }
    // A slow Hub request must not prevent newer local messages from appearing.
    // Keep the preview out of the authoritative history, approvals and send path.
    function previewWhileWaiting(seq) {
      const hub=ui.snap.hubConfig;
      if (localChatTarget(node) || node.runtime!=='direct' || !hub?.localChatPreview || !hub.connected ||
          hub.workerId!==(node.sessionHost || node.host) || !accessDashboard() ||
          box.previewPending===seq || (box.previewSeq===seq && Date.now()-box.previewAt<1000)) return;
      box.previewPending=box.previewSeq=seq;
      box.previewAt=Date.now();
      void callHub('mindflow.readChat',{pageId:page.id,nodeId:node.id,sessionHost:hub.workerId,
        expectedSessionId:node.orcaSessionId,localPreview:true}).then(preview=>{
        if (!preview?.preview || !preview.entries?.length || ui.chatReqSeq!==seq ||
            (box.reading!==seq && !box.retryRead) || box.dataset.stream!==stream || !ui.inspectorOpen ||
            preview.orcaSessionId!==node.orcaSessionId || ui.hubDisconnected || ui.snap?.remoteUnavailable) return;
        const owner=activePage(),current=owner?.nodes.find(n=>n.id===ui.inspectorNodeId);
        const previous=box.previewRevision || box.history;
        if (!current || streamKey(owner,current)!==stream || staleHistory(current,preview,ownerSession(current)) ||
            (previous && (previous.epoch!==preview.epoch || previous.updatedAt>=preview.updatedAt))) return;
        box.isPlaceholder=false;
        const view=mergeHistory(box.history,preview,false);
        view.state=current.liveState;
        box.previewRevision=view;
        paintChat(box,transcript(owner,current,view,inspectorStatus(current,view)),view.entries);
      }).catch(()=>{}).finally(()=>{ if (box.previewPending===seq) box.previewPending=null; });
    }
    if (!older && !switching && !opening && box.loadingOlder && box.reading===ui.chatReqSeq) {
      if (force || resume) box.recheck=box.reading;
      return;
    }
    if (!older && !switching && !force && box.reading === ui.chatReqSeq) {
      if (!box.loadingOlder && (chatBusy(node.liveState) || box.retryRead || ui.busyNodes.has(node.id)))
        previewWhileWaiting(box.reading);
      if (resume==='focus') box.focusRead=box.reading;
      else if (resume) box.recheck=box.reading;
      return;
    }
    const hasActiveOpt = getNodeOptimisticSends(node.id).some(o => o.pageId===page.id &&
      (o.state==='sending' || o.state==='sent' || (o.state==='unconfirmed' && Date.now()-o.uncertainAt<60000)));
    const busy = chatBusy(node.liveState) || ui.busyNodes.has(node.id) || hasActiveOpt || box.retryRead;
    if (opening && busy) ui.wakePoll?.();
    if (!older && !force && !resume && !switching && box.version===version &&
        Date.now()-box.checkedAt < (busy ? 1100 : 15000)) return;
    const reqSeq = ++ui.chatReqSeq;
    box.reading = reqSeq;
    box.loadingOlder=older;
    if (switching && !cached) {
      box.isPlaceholder = true;
      paintChat(box, `<div style="margin:auto;color:var(--muted);font-size:12px;display:flex;align-items:center;gap:6px">${ICONS.spinner}<span>正在加载对话记录…</span></div>`, []);
    }
    try {
      if (!older && (busy || switching || opening || resume)) previewWhileWaiting(reqSeq);
      const next = await readInspectorHistory(node, {
        pageId:page.id,nodeId:node.id,sessionHost:node.sessionHost || node.host,expectedSessionId:node.orcaSessionId,
        cursor:older ? box.history.cursor : undefined
      },box.history,()=>reqSeq===ui.chatReqSeq && stream===box.dataset.stream && ui.inspectorOpen);
      if (reqSeq !== ui.chatReqSeq || stream!==box.dataset.stream) return;
      if (next.orcaSessionId && next.orcaSessionId!==node.orcaSessionId) throw Error('会话已切换，请刷新');
      if (older && next.state==='offline' && !next.entries?.length) throw Error('设备离线，暂时不能加载更早记录');
      if (!older && !next.entries?.length && next.state!=='offline' && box.history?.entries?.length &&
          next.epoch && next.epoch===box.history.epoch) {
        box.retryRead=true;
        box.checkedAt=Date.now();
        return;
      }
      const observed=box.previewRevision;
      if (!older && observed && observed.epoch===next.epoch &&
          next.updatedAt<observed.updatedAt && next.state!=='offline') {
        box.retryRead=true;
        box.version=null;
        return;
      }
      if (!older && next.state!=='offline') box.previewRevision=null;
      let chat=mergeHistory(box.history,next,older);
      // A heartbeat can replace the snapshot while readChat is in flight.
      const owner=ui.snap.pages.find(p=>p.id===page.id);
      const current=owner?.nodes.find(n=>n.id===node.id);
      if (!current || streamKey(owner,current)!==stream) return;
      const changed=version!==chatVersion(current) || staleHistory(current,next,ownerSession(current));
      const previousState=current.liveState;
      if (!older) {
        // Reading history can be the first observation of an external Codex writer.
        // Fetch the persisted hold once per incident, never manufacture a local lock.
        if (next.sessionOccupied && !current.sessionBlocked &&
            (!box.history?.sessionOccupied || box.history.failureKey!==next.failureKey)) scheduleDebouncedReload();
        // Ignore a transcript sampled before a newer snapshot changed this session.
        chat.state=next.local && (ui.hubDisconnected || current.liveState==='offline')
          ? next.state : changed ? current.liveState : syncChatState(owner,current,next.state,next);
      } else chat.state=current.liveState;
      // Offline archives can be empty or older than the mounted transcript.
      if (!older && !next.local && (next.state==='offline' || chat.state==='offline')) {
        if (box.previewRevision) chat={...box.previewRevision};
        else if (box.history?.entries?.length) chat={...box.history};
        chat.state='offline';
      }
      box.isPlaceholder=!chat.entries?.length && chat.state!=='offline';
      const status=inspectorStatus(current,chat,!older && !changed);
      chat.pendingQuestion=status.question;
      if (!older) renderPendingQuestion(owner,current,chat);
      if (chat.state==='failed' && !(isDirectTask(current) && chat.entries.at(-1)?.kind==='error') &&
          !chat.entries.some(e=>e.kind==='error' && e.ordinal===chat.journal?.errorEntry?.ordinal)) {
        chat.entries.push(chat.journal?.errorEntry || {kind:'error',text:chat.lastError || current.lastError || '未能完成此回复'});
      }
      box.retryRead=chat.state==='offline' || !!(next.local && ui.hubDisconnected);
      if (!box.retryRead || (chat.entries.length && !box.previewRevision)) box.history=chat;
      directCommands.refresh();
      if (previousState===current.liveState) trackChanges();
      box.version=changed ? null : chatVersion(current);
      box.checkedAt=Date.now();
      const signature=transcriptKey(owner,current,chat,status);
      if (force && !older && chat.state!=='offline' && cached?.signature===signature &&
          box.querySelector?.('[data-preview].is-error')) void loadPreviews(box,box,true);
      if (chat.state!=='offline' && cached?.signature===signature) {
        paintChat(box,cached.html,cached.messages);
        turnFiles.show(owner,current,chat);
        return true;
      }
      const html=transcript(owner,current,chat,status);
      const messages = chat.entries || [];
      paintChat(box,html,messages,older?'older':undefined,older?next.entries?.length:0);
      if (chat.state==='offline') return void turnFiles.clear();
      turnFiles.show(owner,current,chat);
      recentChats.delete(stream);
      if (html.length < 500000) {
        recentChats.set(stream,{html,messages,signature,history:chat});
        if (recentChats.size > 8) recentChats.delete(recentChats.keys().next().value);
      }
      return Array.isArray(next.entries);
    } catch (err) {
      if (reqSeq!==ui.chatReqSeq || stream!==box.dataset.stream) return;
      const owner=activePage(), latest=owner?.nodes.find(n=>n.id===node.id);
      if (!latest || streamKey(owner,latest)!==stream) return;
      turnFiles.fallback(owner,latest);
      if (older) return showToast(err.message || '读取失败，请重试');
      box.retryRead=true;
      box.checkedAt=Date.now();
      if (box.previewRevision || box.history?.entries?.length) {
        const history={...(box.previewRevision || box.history),state:latest.liveState};
        const note=history.state==='offline'?'':'<div class="sys-note-pill" role="status">刷新失败 · 正在重试</div>';
        return paintChat(box,transcript(owner,latest,history,inspectorStatus(latest,history))+note,history.entries);
      }
      box.lastHtml = null;
      box.isPlaceholder=false;
      paintChat(box,`<div class="sys-note-pill" style="margin:auto">${esc(err instanceof Error ? err.message : String(err))}</div>`,[]);
    } finally {
      if (box.reading === reqSeq) box.reading = null;
      if (!older && hasActiveOpt && ui.chatReqSeq===reqSeq) followChatEcho(box,page,node,reqSeq);
      const staleFocus=box.focusRead===reqSeq && (older || box.retryRead || box.version!==version);
      if ((box.recheck===reqSeq || staleFocus) && ui.chatReqSeq===reqSeq && stream===box.dataset.stream)
        void refreshVisibleChat(true);
    }
  }

  const queueTray = byId('compose-queue');
  const clientQueueLedger = new Map(), localQueuedAttachments = new Map();
  const queueKey = (pageId,nodeId)=>JSON.stringify([pageId,nodeId]);

  function applyQueueOp(items,{op,itemId,toIndex},item) {
    if (op==='merge') return; // Only the Hub can combine attachment payloads and permissions.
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
    if ((!ledger.view || node.messageQueue!==ledger.view) && revision>=ledger.revision) {
      const next = node.messageQueue || [];
      for (const q of ledger.base) {
        const kept=next.find(x=>x.id===q.id);
        if (!kept || kept.text!==q.text || kept.imageMeta?.length!==q.imageMeta?.length ||
            kept.fileMeta?.length!==q.fileMeta?.length) localQueuedAttachments.delete(q.id);
      }
      for (const q of next) ledger.enqueuing.delete(q.id);
      for (const id of ledger.unconfirmed || []) if (!next.some(q=>q.id===id)) ledger.unconfirmed.delete(id);
      ledger.base = next;
      ledger.revision = revision;
      ledger.paused=Boolean(node.queuePaused);
      ledger.session={sid:node.orcaSessionId,blocked:node.sessionBlocked,reason:node.sessionBlockReason,failure:node.queueFailure};
    }
    node.queuePaused=ledger.paused;
    if (ledger.session && ledger.session.sid===node.orcaSessionId) {
      node.sessionBlocked=ledger.session.blocked;
      node.sessionBlockReason=ledger.session.reason;
      node.queueFailure=ledger.session.failure;
    }
    const items = ledger.base.map(q=>ledger.unconfirmed?.has(q.id) && !q.sendError
      ? {...q,sendError:'插队结果未确认，请核对原会话'} : q);
    for (const {input} of ledger.writes) applyQueueOp(items,input,ledger.enqueuing.get(input.itemId));
    for (const [id,until] of ledger.suppressed) if (until<=Date.now()) ledger.suppressed.delete(id);
    ledger.view = node.messageQueue = items.filter(q=>!ledger.suppressed.has(q.id));
    return ledger;
  }

  function restoreQueueDraft({key,imageKey},text,payload,focus=false) {
    const current = composer.dataset.key===key;
    if (text) {
      const value = [restoreBrowserText(key,text),current ? composer.value : readDraft(key)].filter(Boolean).join('\n');
      storeDraft(key,value);
      if (current) { composer.value=value; composer.oninput(); }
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

  function refreshQueueCanvas() {
    if (ui.activeOverview) renderProjectTabs(activePage());
    renderWorkflowTrees();
  }

  async function resumeMessageQueue(page,node) {
    if (node.recovery && recoveryNotice(node)?.checking) return showToast('自动核对中，请稍候');
    const history=historicalQueue(node);
    if (history && historyReviewIssue(node)) return showToast(historyReviewIssue(node));
    return node.sessionBlocked ? reviewBlockedQueue(page,node,history) : resumePausedQueue(page,node);
  }

  // Serialize dependent writes only within a task. The UI replays them synchronously.
  async function writeQueue(page,node,change,draft) {
    if (ui.hubDisconnected) return showToast('连接尚未恢复，待发队列未修改');
    const pageId=page.id, nodeId=node.id;
    const ledger = reconcileNodeQueue(pageId,node);
    if (change.op==='merge' && (ledger.writes.length || node.messageQueue.length<2)) return;
    if (change.op!=='enqueue' && ledger.writes.some(w=>w.input.op==='merge')) return;
    if (change.op==='resume' && ledger.writes.some(w=>w.input.op==='resume')) return;
    const merging=change.op==='merge' && {items:ledger.base,paused:ledger.paused};
    ledger.writes.push({input:{pageId,nodeId,...change},draft});
    renderQueueTray(page,node);
    refreshQueueCanvas();
    if (ledger.writes.length>1) return;
    while (ledger.writes.length) {
      const {input,draft:origin}=ledger.writes[0];
      const {op,itemId}=input;
      const removing = ['sendNow','remove','withdraw'].includes(op);
      const transfer=op==='sendNow' && origin?.transfer;
      let reviewed=false;
      if (transfer?.waitingForWrite) {
        transfer.waitingForWrite=false;
        if (activePage()?.id===pageId) repaintOptimisticInPlace(nodeId);
      }
      try {
        if (transfer && ledger.session?.blocked) throw Error('派发已暂停，请核对会话');
        const before=ui.snap;
        const {snapshot,withdrawn} = await callHub('mindflow.queue',input);
        if (op==='sendNow' && input.expectedQueueRevision!==undefined) verifyQueueNow(snapshot,input);
        if (op==='resume' && input.expectedQueueRevision!==undefined) {
          const result=snapshot?.pages?.find(p=>p.id===pageId)?.nodes.find(n=>n.id===nodeId);
          const current=ui.snap.pages.find(p=>p.id===pageId)?.nodes.find(n=>n.id===nodeId);
          if (result?.orcaSessionId!==input.expectedSessionId || current?.orcaSessionId!==input.expectedSessionId ||
              result.sessionBlocked || result.queuePaused || !Number.isSafeInteger(result.queueRevision) ||
              result.queueRevision<=input.expectedQueueRevision) throw Error('恢复结果未确认，请刷新核对队列');
        }
        if (op==='resume' && input.reviewed) {
          // A push may already have superseded this response or rebound the node.
          if (before===ui.snap) {
            acceptChatSnapshot(snapshot);
            reviewed=true;
            renderAll(false);
          } else void reloadSnapshot();
        }
        if (transfer && snapshot.dispatchQueued) {
          removeOptimisticSend(transfer);
          ledger.suppressed.delete(itemId);
          showToast('已保存到待发队列，尚未发送');
        } else if (transfer) {
          transfer.state='sent';
          transfer.sentAt=Date.now();
        }
        const saved = snapshot.pages.find(p=>p.id===pageId)?.nodes.find(n=>n.id===nodeId);
        if (op==='merge') {
          const current=ui.snap.pages.find(p=>p.id===pageId)?.nodes.find(n=>n.id===nodeId);
          const merged=saved?.messageQueue?.[0];
          if (!saved || !current || (current.orcaSessionId || '')!==(input.expectedSessionId || '') ||
              (saved.orcaSessionId || '')!==(input.expectedSessionId || '') ||
              !Number.isSafeInteger(saved.queueRevision) || saved.queueRevision<=input.expectedQueueRevision ||
              saved.messageQueue?.length!==1 || !merged?.id || merging.paused && !saved.queuePaused ||
              merged.text!==merging.items.map(q=>q.text || '').filter(t=>t.trim()).join('\n\n') ||
              ['imageMeta','fileMeta'].some(k=>merging.items.flatMap(q=>q[k] || []).length!==(merged[k]?.length || 0)))
            throw Error('请刷新核对待发列表');
          // A retained first ID must never restore just its original attachments.
          localQueuedAttachments.delete(merged.id);
        }
        if (saved?.queueRevision && (!input.reviewed || saved.orcaSessionId===ledger.session?.sid)) reconcileNodeQueue(pageId,saved);
        else applyQueueOp(ledger.base,input,ledger.enqueuing.get(itemId));
        if (removing && !snapshot.dispatchQueued) {
          ledger.unconfirmed?.delete(itemId);
          ledger.suppressed.set(itemId,Date.now()+10000);
          localQueuedAttachments.delete(itemId);
          if (withdrawn && origin?.needsAttachments) restoreQueueDraft(origin,'',withdrawn);
        }
      } catch (err) {
        // The enqueue POST can have succeeded even though its response was lost.
        // Read the server's queue by item ID before putting a second copy in the draft.
        const ambiguous=(op==='enqueue' || op==='sendNow') && deliveryUnconfirmed(err);
        if (ambiguous && op==='sendNow') (ledger.unconfirmed ||= new Set()).add(itemId);
        if (ambiguous && op==='enqueue') await reloadSnapshot();
        if (op==='enqueue') {
          const cancelled = ledger.writes.some(w=>w.input.itemId===itemId && w.input.op==='remove');
          if (!cancelled && ledger.enqueuing.has(itemId)) restoreQueueDraft(origin,input.text,input);
          if (!ledger.base.some(q=>q.id===itemId)) localQueuedAttachments.delete(itemId);
          const dependent=ledger.writes.find(w=>w.input.itemId===itemId && w.input.op==='sendNow');
          if (dependent) {
            removeOptimisticSend(dependent.draft.transfer);
            if (activePage()?.id===pageId) repaintOptimisticInPlace(nodeId);
          }
          ledger.writes = ledger.writes.filter((w,i)=>!i || w.input.itemId!==itemId);
          ledger.suppressed.delete(itemId);
        } else if (removing) {
          if (transfer) removeOptimisticSend(transfer);
          ledger.suppressed.delete(itemId);
          if (!input.expectedTurnId && /已发送或不存在/.test(err.message)) {
            applyQueueOp(ledger.base,input);
            localQueuedAttachments.delete(itemId);
          }
        }
        if (op==='sendNow' || op==='resume' || (op==='enqueue' && !ambiguous)) void reloadSnapshot();
        const issue=op!=='reorder' && deliveryIssue(err.message);
        if (op==='merge') {
          showToast('合并待发未确认 · '+err.message);
          void reloadSnapshot(true);
        } else if (op==='resume' && !input.reviewed && input.expectedQueueRevision!==undefined) {
          showToast(issue || deliveryUnconfirmed(err) ? '恢复结果未确认，请核对待发队列和原会话，勿重复发送。' : err.message);
        } else if (input.reviewed && historicalQueue(node)) {
          showToast('历史暂停未确认解除，请刷新核对。未重发消息。'+(issue?'':err.message));
        } else if (ambiguous && op==='enqueue' && ledger.base.some(q=>q.id===itemId)) {
          showToast('已在待发队列中找到这条消息，无需重复添加');
        } else if (issue || ambiguous) {
          showToast(input.expectedTurnId && /未确认本轮插队|插队结果未确认/.test(err.message) ? '未确认本轮插队，请先核对原会话和待发队列，避免重复发送。' :
            issue && issue!=='送达未确认' ? issue+'。'+sessionPauseHint(issue,chatRuntime(node)) :
            '发送结果未确认。请先核对待发队列和原会话，避免重复发送。');
        } else showToast((op==='reorder'?'队列顺序保存失败 · ':'')+err.message);
      }
      if (op==='enqueue') ledger.enqueuing.delete(itemId);
      ledger.writes.shift();
      const current = ui.snap.pages.find(p=>p.id===pageId);
      const live = current?.nodes.find(n=>n.id===nodeId);
      if (live) reconcileNodeQueue(pageId,live);
      refreshQueueCanvas();
      if (live && activePage()?.id===pageId && ui.inspectorNodeId===nodeId) {
        renderQueueTray(current,live);
        if (op==='resume') {
          showTaskDetails(current,live);
          if (reviewed && live.orcaSessionId===input.expectedSessionId && !live.sessionBlocked) {
            showToast(historicalQueue(live)?'已解除历史暂停，未重发消息':'已恢复派发，未重发消息');
            void refreshInspectorChat(true);
          }
        }
        if (op==='sendNow') void refreshInspectorChat(true);
      }
    }
  }

  function removeOptimisticSend(entry) {
    const rest=getNodeOptimisticSends(entry.nodeId).filter(o=>o!==entry);
    if (rest.length) optimisticSends.set(entry.nodeId,rest);
    else optimisticSends.delete(entry.nodeId);
  }

  function moveQueueItem(page,node,itemId,toIndex) {
    const queue = node.messageQueue;
    const from = queue.findIndex(q=>q.id===itemId);
    if (from<0 || toIndex<0 || toIndex>=queue.length || from===toIndex) return;
    return writeQueue(page,node,{op:'reorder',itemId,toIndex});
  }

  function queueMergeIssue(node,ledger) {
    if (ledger.writes.length || ledger.enqueuing.size) return '正在更新待发列表';
    if (ui.hubDisconnected || ui.snap?.remoteUnavailable || ledger.session?.sid!==node.orcaSessionId ||
        !Number.isSafeInteger(ledger.revision) || ledger.revision<0 || ledger.base.length!==node.messageQueue.length)
      return '请刷新核对待发列表';
    if (node.recovery || node.planId || node.readOnly || node.archived || node.executionPending)
      return '当前任务状态不允许合并待发';
    if (node.messageQueue.some(q=>q.sendError || q.dispatchedBy || /^q_mcp_/i.test(q.id) ||
        q.role && q.role!=='user' || q.kind && q.kind!=='message' || /^\s*(?:\/|【后台浏览器)/.test(q.text)))
      return '仅可合并普通待发，请先核对异常、委派或特殊指令';
    return '';
  }

  function renderQueueTray(page,node) {
    const tray = queueTray;
    if (!tray) return;
    const key = JSON.stringify([page.id,node.id]);
    const ledger=reconcileNodeQueue(page.id,node);
    if (tray.dataset.key===key && tray.classList.contains('reordering-queue')) return;
    tray.dataset.key = key;
    const queue = Array.isArray(node.messageQueue) ? node.messageQueue : [];
    const carry=Boolean(node.orcaSessionId && sessionRelay(node)==='conversation');
    const blocked=Boolean(node.sessionBlocked);
    const reviewing=ledger.writes.some(w=>w.input.op==='resume');
    const merging=ledger.writes.some(w=>w.input.op==='merge');
    const mergeIssue=queue.length>1 && queueMergeIssue(node,ledger);
    const wait=node.hasPendingQuestion?'等你答复后继续':node.liveState==='offline'?'等待设备上线':
      ['working','waiting','blocked'].includes(node.liveState)?'等待当前轮结束':'等待派发';
    const recovery=node.recovery && recoveryNotice(node);
    const history=ui.snap?.nativeOnly && historicalQueue(node);
    const hideNow=history || carry || blocked || recovery?.checking;
    const actions=!hideNow && node.agent && directQueueOwner(node)
      ? new Map(queue.map(q=>[q.id,directQueueAction(node,q,ledger)])) : null;
    const resume=actions && node.liveState==='interrupted' && node.queuePaused && queue.length
      ? stoppedResumeBar(page,node,ledger,reviewing) : '';
    const issue=blocked && sessionPauseLabel(node);
    const unavailable=history && historyReviewIssue(node);
    const sig = JSON.stringify([key,wait,node.liveState,resume,actions && [...actions],hideNow,history,issue,unavailable,node.orcaSessionId,ledger.revision,merging,mergeIssue,
      recovery?.reason,recovery?.checking,blocked,node.sessionBlockReason,reviewing,[...ledger.enqueuing.keys()],node.queuePaused,node.queueFailure,queue.map(q=>[q.id,q.text,q.imageMeta,q.fileMeta,q.sendError])]);
    if (tray.queueSignature === sig) return;
    tray.queueActions=actions;
    tray.queueSignature = sig;
    const scrollTop=tray.mergeTarget?.key===key && tray.mergeTarget.sid===node.orcaSessionId &&
      (!blocked || reviewing) ? tray.querySelector?.('.queue-scroll')?.scrollTop || 0 : 0;
    // A pause can arrive on a snapshot without a transcript change.
    if (blocked!==(tray.dataset.blocked==='true')) {
      tray.dataset.blocked=String(blocked);
      if (getNodeOptimisticSends(node.id).some(o=>o.pageId===page.id && ['failed','unconfirmed'].includes(o.state)))
        repaintOptimisticInPlace(node.id);
    }
    if (!queue.length && !blocked && !recovery) {
      tray.hidden = true;
      tray.innerHTML = '';
      return;
    }
    const focused = tray.contains(document.activeElement) && document.activeElement.closest('.queue-card')?.dataset.qid;
    const movable = queue.length>1;
    tray.hidden = false;
    tray.title = history?'原会话记录 · 不会自动发送':node.queuePaused?'已暂停自动发送':queue.some(q=>q.sendError)?'异常项请手动核对':'当前轮完成后按序自动发送';
    const pause=blocked ? `<div class="session-pause">
      <header><strong>${issue} · ${history?'历史暂停':'已暂停派发'}</strong>
      ${unavailable?'':`<button type="button" class="mini-tool" data-action="resume-message-queue" ${reviewing || !node.orcaSessionId?'disabled':''}>${history?(reviewing?'核对中…':'核对历史暂停'):(reviewing?'恢复中…':'核对并恢复派发')}</button>`}</header>
      <p role="status">${history?historyReviewHint(node):sessionPauseHint(issue,chatRuntime(node))+(queue.length?'':' 当前没有待发项，恢复不会重发消息。')}</p></div>` : '';
    const notice=recovery?`<div class="queue-head" role="status">${esc(recovery.reason)} · ${esc(recovery.action)}</div>`:'';
    let header=recovery?.checking?notice:pause;
    if (!header && history) {
      header='<div class="queue-head">'+historyReviewHint(node)+'</div>';
    } else if (!header && node.queuePaused && !resume && node.queueFailure) {
      const running=node.liveState==='working';
      const reason=running?'当前轮仍在执行，待发队列因之前的失败暂停':node.liveState==='failed'?'本轮执行失败，待发队列已暂停':'之前的执行失败，待发队列已暂停';
      const hint=queue.some(q=>q.sendError)?'请先核对异常消息。':running?'恢复后等待当前轮结束，再按顺序发送。':'恢复后按顺序发送待发消息。';
      header=`<div class="queue-resume"><div role="status"><strong>${reason}</strong><span>${hint}</span></div>
        <button type="button" data-action="resume-message-queue" ${reviewing?'disabled':''}>${reviewing?'恢复中…':'恢复排队'}</button></div>`;
    } else if (!header && node.queuePaused && !resume) {
      header='<button class="mini-tool" data-action="resume-message-queue">已暂停自动发送 · 继续</button>';
    }
    if (actions && queue.some(q=>q.sendError)) {
      header+='<div class="queue-head">异常项不会自动重发。已收到请移除，确认未收到再撤回修改。</div>';
    } else if (!header && queue.some(q=>q.sendError && queueErrorLabel(q.sendError)==='待核对')) {
      header='<div class="queue-head">待核对项不会自动发送。已收到请移除，确认未收到再'+(carry?'撤回修改':'插队')+'。</div>';
    } else if (!header && queue.some(q=>q.sendError)) {
      header='<div class="queue-head">发送失败 · 核对后插队或撤回修改</div>';
    } else if (!header && !resume && movable) header=`<div class="queue-head">排队 · ${queue.length} 条待发 · ${wait}</div>`;
    const hint=mergeIssue || '按列表顺序合为一条，消息间留一个空行，保留附件和暂停状态，不立即发送';
    tray.innerHTML = resume + '<div class="queue-scroll">' + (recovery?.checking?'':notice) + header +
      queue.map((q, idx) => {
        const text=browserText(q.text || '');
        const visible=text.includes('【') ? queueDisplayText(q) : text;
        const pending=ledger.enqueuing.has(q.id);
        const action=actions?.get(q.id), label=action?.issue || action?.label;
        const state=q.sendError ? (blocked?'待核对':queueErrorLabel(q.sendError))
          : history?'历史待发':pending?'正在加入队列…':node.queuePaused?'已暂停':movable?'排队中':'待发 · '+wait;
        const attCount = (q.imageMeta?.length || 0) + (q.fileMeta?.length || 0);
        const attNames = [...(q.imageMeta || []), ...(q.fileMeta || [])].map(a => a.name).join('、');
        return `<div class="queue-card${q.sendError?' review':''}${movable?' movable':''}" data-qid="${esc(q.id)}" tabindex="0"
          ${movable?'aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown" title="上下拖动调整发送顺序 · Alt+↑/↓"':''}>
          <span class="queue-idx">${idx+1}</span>
          <span class="queue-text" title="${esc(q.sendError || visible || attNames)}">${q.sendError?'⚠ ':''}${esc(visible || attNames)}</span>
          ${attCount?`<span class="queue-att-tag" title="${esc(attNames)}">${ICONS.paperclip}${attCount>1?attCount:''}</span>`:''}
          <span class="queue-state" role="status" title="${esc(action?.issue || state)}">${q.sendError || node.queuePaused ? state : action?.state || state}</span>
          <span class="queue-ops">
            <button type="button" class="mini-tool" data-queue-op="withdraw" data-qid="${esc(q.id)}" title="撤回修改" aria-label="撤回修改">${ICONS.pencil}</button>
            ${hideNow?'':`<button type="button" class="mini-tool queue-now" data-queue-op="sendNow" data-qid="${esc(q.id)}"
              ${action?.issue?'disabled':''} ${label?`title="${esc(label)}" aria-label="${esc(label)}"`:'title="立即插队发送" aria-label="立即插队发送"'}>${ICONS.bolt}</button>`}
            <button type="button" class="mini-tool danger" data-queue-op="remove" data-qid="${esc(q.id)}" title="移除" aria-label="移除">×</button>
          </span>
        </div>`;
      }).join('') + '</div>' + (movable?`<button type="button" class="mini-tool queue-merge" data-queue-op="merge"
        title="${esc(hint)}" ${mergeIssue?'disabled':''}>${merging?'合并中…':'合并待发'}</button>`:'');
    tray.mergeTarget={key,sid:node.orcaSessionId,revision:ledger.revision};
    if (scrollTop) tray.querySelector('.queue-scroll').scrollTop=scrollTop;
    if (merging) for (const button of tray.querySelectorAll('button')) button.disabled=true;
    if (focused) {
      const row = [...tray.querySelectorAll('.queue-card')].find(el=>el.dataset.qid===focused);
      row?.focus({preventScroll:true});
      row?.scrollIntoView({block:'nearest'});
    }
  }

  queueTray?.addEventListener('click', async (ev) => {
    const btn = ev.target.closest('[data-queue-op]');
    if (!btn) return;
    let page = activePage();
    const nodeId = ui.inspectorNodeId;
    if (!page || !nodeId) return;
    const op = btn.dataset.queueOp;
    const itemId = btn.dataset.qid;
    let node = page.nodes.find(n=>n.id===nodeId);
    if (!node || queueTray.dataset.key!==queueKey(page.id,nodeId)) return;
    if (op==='sendNow' && (btn.disabled || (node.recovery && recoveryNotice(node)?.checking) || node.sessionBlocked || sessionRelay(node)==='conversation')) return;
    const ledger = reconcileNodeQueue(page.id,node);
    if (ledger.writes.some(w=>w.input.op==='merge')) return;
    if (op==='merge') {
      if (btn.disabled || !queueTray.contains(btn) || node.messageQueue.length<2) return;
      if (queueTray.mergeTarget.sid!==node.orcaSessionId || queueTray.mergeTarget.revision!==ledger.revision ||
          queueMergeIssue(node,ledger)) {
        renderQueueTray(page,node);
        return showToast('待发列表已变化，请重新核对');
      }
      return writeQueue(page,node,{op:'merge',expectedQueueRevision:ledger.revision,
        ...(node.orcaSessionId && {expectedSessionId:node.orcaSessionId})});
    }
    const q = node.messageQueue.find(item=>item.id===itemId);
    if (!q) return;
    if (op==='sendNow' && hasBrowserRule(q.text)) return showToast('请先撤回修改，确认后台浏览器状态后再发送');
    const review=op==='withdraw' && q.sendError && isDirectTask(node) && !node.sessionBlocked;
    if (review || op==='sendNow' && q.sendError) {
      if (!await confirmQueueReview(node,review)) return;
      const live=activePage()?.nodes.find(n=>n.id===nodeId);
      if (!queueTray.contains(btn) || activePage()?.id!==page.id || ui.inspectorNodeId!==nodeId || !live || live.sessionBlocked ||
          (live.recovery && recoveryNotice(live)?.checking) || sessionRelay(live)==='conversation' || live.orcaSessionId!==node.orcaSessionId || live.queueRevision!==node.queueRevision ||
          !live.messageQueue?.some(item=>item.id===itemId && item.sendError===q.sendError)) return showToast('待发项已变化，请重新核对');
      page=activePage();
      node=live;
    }
    const pin=op==='sendNow' ? checkedQueueAction(queueTray,btn,page,node,itemId,ledger) : {};
    if (!pin) return;
    const cached = localQueuedAttachments.get(itemId) ||
      ledger.writes.find(w=>w.input.op==='enqueue' && w.input.itemId===itemId)?.input;
    const draft = {key:composer.dataset.key,imageKey:composer.dataset.images,
      needsAttachments:!cached && Boolean(q.imageMeta?.length || q.fileMeta?.length)};
    if (op==='sendNow') {
      // The queue write owns delivery. This entry only bridges the wait for history.
      const box=byId('ins-messages'), entries=box.messages || [];
      draft.transfer={id:q.id,text:queueDisplayText(q),pageId:page.id,nodeId,state:'sending',steer:true,
        waitingForWrite:ledger.writes.length>0,
        ...(!cached && {imageMeta:q.imageMeta || [],fileMeta:q.fileMeta || []}),
        images:cached?.images,files:cached?.files || [...(q.imageMeta || []),...(q.fileMeta || [])],
        previousReply:node.lastAssistantMessage,
        createdAt:Date.now(),baselineUserCount:entries.filter(e=>e.role==='user').length,
        afterOrdinal:entries.at(-1)?.ordinal,cold:!box.history && !entries.length};
      optimisticSends.set(nodeId,[...getNodeOptimisticSends(nodeId),draft.transfer]);
      repaintOptimisticInPlace(nodeId,true);
    }
    if (op==='withdraw') restoreQueueDraft(draft,q.text,cached,true);
    ledger.suppressed.set(itemId,Infinity);
    const action = op==='withdraw' && cached ? 'remove' : op;
    return writeQueue(page,node,{op:action,itemId,...pin},draft);
  });

  async function dispatchOptimisticSend(optEntry) {
    const { pageId, nodeId: targetNodeId } = optEntry;
    optEntry.state = 'sending';
    optEntry.error = '';
    const finishDispatch=beginDispatch(targetNodeId);
    const curPage = activePage();
    const curNode = curPage?.id === pageId ? curPage.nodes.find(n => n.id === targetNodeId) : null;
    try {
      if (isLegacyCodex(curNode)) throw Error('旧节点仅可查看历史或移除');
      if (optEntry.executionWorkerId) verifyTakeover(curNode,optEntry);
      if (curNode) repaintOptimisticInPlace(targetNodeId,true);
      // Let the bubble paint before updating the canvas and its status badges.
      globalThis.requestAnimationFrame?.(()=>setTimeout(()=>{
        if (optEntry.state==='sending') renderAll(false);
      },0));
      const result = await callHub('mindflow.runNode', {
        pageId,
        nodeId: targetNodeId,
        ...(optEntry.targetWorkDir ? { targetWorkDir: optEntry.targetWorkDir } : {}),
        images: optEntry.images,
        files: optEntry.files,
        ...(optEntry.runtime && {runtime:optEntry.runtime}),
        ...(optEntry.executionWorkerId && {expectedSessionId:optEntry.previousSid}),
        ...optEntry.steerPin,
        ...((optEntry.runtime==='direct' || optEntry.answerQuestion) && {requestId:optEntry.id}),
        ...(optEntry.answerQuestion && {answerQuestion:true,questionId:optEntry.questionId,expectedSessionId:optEntry.expectedSessionId}),
        steer: Boolean(optEntry.answerQuestion || optEntry.steer),
        promptOverride: optEntry.browserTarget ? browserPrefix+optEntry.text : optEntry.text
      });
      const bound=result?.pages?.find(p=>p.id===pageId)?.nodes.find(n=>n.id===targetNodeId);
      if (optEntry.steerPin && bound?.orcaSessionId!==optEntry.steerPin.expectedSessionId) throw Error('插队回执异常，请核对原会话');
      if (result?.dispatchQueued) {
        optEntry.state='queued';
        removeOptimisticSend(optEntry);
        acceptChatSnapshot(result);
        repaintOptimisticInPlace(targetNodeId);
        showToast('已保存到待发队列，尚未发送');
        if (ui.inspectorNodeId===targetNodeId && activePage()?.id===pageId) void refreshInspectorChat();
        return;
      }
      optEntry.state = 'sent';
      optEntry.sentAt = Date.now();
      finishDispatch();
      if (optEntry.stopped) return;
      acceptChatSnapshot(result);
      if (optEntry.launching && bound?.orcaSessionId && bound.orcaSessionId!==curNode?.orcaSessionId) {
        optEntry.baselineUserCount=0;
        optEntry.afterOrdinal=undefined;
        optEntry.cold=false;
      }
      if (ui.inspectorNodeId===targetNodeId && activePage()?.id===pageId) void refreshInspectorChat(true);
    } catch (err) {
      const reason=err?.message || String(err);
      const issue=deliveryIssue(reason);
      const uncertain=issue ? issue!=='Orca 已退回' : deliveryUnconfirmed(err);
      const hint=issue && issue!=='送达未确认' ? issue+'。'+sessionPauseHint(issue,chatRuntime(curNode || optEntry))
        :uncertain?unconfirmedHint(err,chatRuntime(curNode || optEntry)):reason;
      if (issue || uncertain) void reloadSnapshot();
      if (optEntry.state==='sent' || optEntry.persisted) {
        if (issue || uncertain) {
          if (!optEntry.persisted) showToast(hint);
          return;
        }
        optEntry.state='sent';
        showToast('消息已提交，暂时无法刷新会话');
        return;
      }

      // A lost receipt can still match a new persisted turn. A definite
      // rejection must stay editable even if a later message has the same text.
      optEntry.state=uncertain && !optEntry.answerQuestion?'unconfirmed':'failed';
      if (uncertain) optEntry.uncertainAt=Date.now();
      optEntry.deliveryIssue=issue;
      optEntry.manualReview=(uncertain && optEntry.runtime==='direct') || /投递结果未知|手动恢复|operation_unknown|ownership_unknown/i.test(reason);
      optEntry.error=hint;
      if (!optEntry.answerQuestion) repaintOptimisticInPlace(targetNodeId);
      const visible=ui.inspectorOpen && ui.inspectorNodeId===targetNodeId && activePage()?.id===pageId;
      if (uncertain && visible && !optEntry.answerQuestion && !optEntry.persisted) void refreshInspectorChat(true);
      if (issue || uncertain) {
        if (!visible || optEntry.answerQuestion) showToast(optEntry.error);
      } else if (!/已取消派发/.test(reason)) showToast('发送失败：'+reason);
    } finally {
      finishDispatch();
      if (!optEntry.answerQuestion) renderAll(false);
    }
  }

  function unconfirmedHint(err,runtime) {
    const reason=err?.message || String(err);
    if (err?.name==='TimeoutError' || /超时|timed? ?out/i.test(reason))
      return '等待回执超时，送达未确认。请核对原会话和待发项，避免重复发送。';
    if (deliveryIssue(reason)==='送达未确认') {
      const label=/发送结果未确认/.test(reason)?'未确认是否送达':'送达未确认';
      return label+'。'+sessionPauseHint('送达未确认',runtime);
    }
    return '连接中断，未确认是否送达。请先核对会话再重试。';
  }

  function deliveryUnconfirmed(err) {
    const reason=err?.message || String(err);
    return !/消息未发送/.test(reason) && (err?.name==='TimeoutError' ||
      /发送结果未确认|插队结果未确认|未确认本轮插队|结果尚未确认|回执超时|回执异常|fetch failed|failed to fetch|load failed|networkerror|timed? ?out|请求超时|AbortError/i.test(reason));
  }

  async function stopInspectorPrompt(stopSource='button') {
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
      const pin=!node.planId && !node.executionPending && (node.stopTurnId || node.steerTurnId);
      const {snapshot,mode}=await requestHub('mindflow.stopNode',{
        pageId:page.id,nodeId:node.id,expectedSessionId:node.orcaSessionId,stopSource,
        ...(pin && {expectedStopTurnId:pin})
      });
      clearDispatch(node.id);
      for (const opt of getNodeOptimisticSends(node.id)) {
        if (opt.pageId===page.id && opt.state==='sent') opt.stopped=true;
      }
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
    if (ui.hubDisconnected) return showToast('连接尚未恢复，草稿已保留');
    let page = activePage();
    const targetNodeId = ui.inspectorNodeId;
    if (!page || !targetNodeId) return;
    let node=page.nodes.find(n=>n.id===targetNodeId);
    if (!node) {
      showToast('当前抽屉节点不属于激活工作区，已自动收起');
      return closeInspector();
    }
    const inp = document.getElementById('ins-input');
    const raw = inp.value.trim();
    const browser=browserTurnEnabled() || hasBrowserRule(raw);
    const text=browserText(raw).trim();
    const imageKey=inp.dataset.images;
    if (isLegacyCodex(node)) return;
    const issue=nativeDraftIssue(page,node,{text,browser,steer}) || browserDraftIssue(page,node,text,browser);
    if (issue) return showToast(issue);
    if (browser) {
      if (!await confirmBrowserDraft(page,node,inp)) return;
      page=activePage();
      node=page.nodes.find(n=>n.id===targetNodeId);
    }
    if (node?.sessionBlocked) return showToast(sessionPauseLabel(node)+(historicalQueue(node)?'，请先核对历史暂停':'，请先核对会话并恢复派发'));
    const allAttachments=pendingImages(imageKey);
    if (node.planId || (!text && !allAttachments.length) || !checkTarget(node)) return;
    if (!checkAttachmentLimits([],allAttachments)) return;
    if (resolvingAttachments.has(imageKey) || allAttachments.some(i=>!i.dataUrl && !i.localPath)) return showToast('正在读取附件，请稍候');
    if (byId('ins-send-btn').disabled) return showToast(byId('relay-note').textContent);
    const takeover=nativePending(node);
    if (takeover && allAttachments.some(a=>!a.isImage)) return showToast('接手首发暂不支持文件，草稿已保留');
    const direct = takeover || isDirectTask(node);
    if (direct && changingHosts.has(node.id)) return showToast('正在切换设备，请稍后核对目标目录再发送');
    let targetWorkDir = '';
    if (node.launchOptions?.needsProject && !(direct && node.orcaSessionId)) {
      const field = byId(direct?'target-workdir':'target-project');
      targetWorkDir = direct ? field.value.trim() : field.value;
      if (!targetWorkDir || (direct && !/^(?:\/|[A-Za-z]:[\\/])/.test(targetWorkDir))) {
        field.focus();
        return showToast(direct?'请填写目标设备上已有目录的绝对路径':'请先选择目标设备的项目');
      }
    }
    const rawImages = allAttachments.filter(x => x.isImage).map(x => ({ ...x }));
    const rawFiles = allAttachments.filter(x => !x.isImage).map(x => ({ ...x }));
    const key = inp.dataset.key;
    const relay=sessionRelay(node);
    if (relay==='conversation') steer=false;
    const running=queueNextMessage(node,relay);
    if (direct && text.startsWith('/')) {
      const problem=directCommands.validate(node,text,allAttachments,running);
      if (problem) return showToast(problem);
      // Only the runtime can confirm a live goal. Use its command channel
      // once, never a queued prompt or a second generic stop request.
      if (running && text==='/goal pause') steer=true;
      directCommands.hide();
    }
    const pinTurn=direct && steer && !(node.agent==='codex' && text==='/goal pause');
    const steerIssue=pinTurn && composerSteerIssue(node,text,allAttachments,browser);
    if (steerIssue) return showToast(steerIssue);
    const enqueue=running && !steer;
    if (enqueue && direct && targetWorkDir) return showToast('请先核对暂停的待发队列，再指定目录启动。草稿已保留');
    // A queued turn could follow a later device change.
    if (enqueue && browser) return showToast('请等当前轮结束后再发送本机浏览器任务，草稿已保留');
    if (!enqueue && ui.busyNodes.has(targetNodeId) && !steer) return;
    // 0ms 立即清空输入框与附件栏，给用户明确的回车即时反馈
    clearChatAttachments(imageKey);
    storeDraft(key, null);
    inp.value = '';
    if (ui.inspectorOpen) syncBrowserDraft(page,node,true);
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
      id: 'opt_' + (globalThis.crypto?.randomUUID?.() || Date.now()+'_'+Math.random().toString(36).slice(2)),
      runtime:direct?'direct':node.runtime,
      pageId: page.id,
      nodeId: targetNodeId,
      targetWorkDir,
      ...sendBinding(node,relay),
      epoch:box.history?.epoch,
      text,browserTarget:browser ? browserTarget(page,node) : null,
      images: rawImages,
      files: rawFiles,
      totalBytes,
      steer: Boolean(steer),
      steerPin:pinTurn?{expectedSessionId:node.orcaSessionId,expectedTurnId:node.steerTurnId}:null,
      baselineUserCount:relay?0:baselineUserCount,
      afterOrdinal:relay?undefined:curEntries.at(-1)?.ordinal,
      previousReply:node.lastAssistantMessage,
      cold:Boolean(node.orcaSessionId && !relay && !box.history && !curEntries.length),
      state: 'sending',
      error: '',
      createdAt: Date.now(),
      sentAt: 0
    };
    optimisticSends.set(targetNodeId, [...getNodeOptimisticSends(targetNodeId), optEntry]);
    await dispatchOptimisticSend(optEntry);
  }
  document.getElementById('ins-input').addEventListener('keydown', (ev) => {
    if (composer.readOnly || directCommands.key(ev)) return;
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
    if (ev.code==='Period' && ev.shiftKey && (ev.metaKey || ev.ctrlKey) && !ev.altKey &&
        !ev.defaultPrevented && !ev.repeat && !ev.isComposing && ev.keyCode!==229 &&
        document.activeElement===composer && !ui.menuOpen && !ui.notifOpen &&
        !document.querySelector('dialog[open], #drop-create-popover:not([hidden]), #command-menu:not([hidden]), #at-file-popover:not([hidden])')) {
      const page=activePage();
      if (isNodeStoppable(page,page?.nodes.find(n=>n.id===ui.inspectorNodeId))) {
        ev.preventDefault();
        ev.stopPropagation();
        return void stopInspectorPrompt('keyboard');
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

  function chatFileContext(link,anchor) {
    const page=activePage(),node=page?.nodes.find(n=>n.id===ui.inspectorNodeId);
    if (!node) throw Error('请重新打开任务对话');
    const box=byId('ins-messages');
    const step=box.stepSid && box.panelPlan?.steps?.find(s=>s.sid===box.stepSid);
    const host=step?.host || node.sessionHost || node.launchedHost || (node.host!=='auto' && node.host) || page.projectHost || 'local';
    const workDir=step?.dir || node.workDir || page.workDir || '';
    const local=ui.snap.hubMode!=='standalone' && (isOrcaFrame || ['127.0.0.1','localhost','[::1]'].includes(location.hostname))
      && (host==='local' || host===ui.snap.hubConfig?.workerId || ui.snap.hubMode==='local' && host==='auto');
    const index=anchor.closest('#ins-messages article')?.dataset.index;
    const ordinal=index!=null ? box.messages?.[index]?.ordinal : Number(anchor.closest('#turn-files li')?.dataset.ordinal);
    const cursor=box.history?.epoch && Number.isSafeInteger(ordinal) ? {epoch:box.history.epoch,before:ordinal+1} : undefined;
    const input={filePath:link.path,workDir,host,pageId:page.id,nodeId:node.id,
      expectedSessionId:box.stepSid || node.orcaSessionId || ''};
    return {link,input,local,cursor};
  }

  function readChatFile({input,local,cursor}) {
    return callHub(local?'file.readText':'mindflow.readTaskFile',{...input,cursor});
  }

  async function openChatFile(file,mode='orca') {
    const {input,link,local}=file;
    const nativeOpen=async()=>{
      const result=await callHub('file.open',{...input,fromChat:true,mode});
      showToast((result?.mode==='finder'?'已在 Finder 中显示：':'已打开：')+link.filePath);
    };
    if (local) {
      if (mode!=='orca') return nativeOpen();
      try { return await nativeOpen(); } catch { /* Fall through to a read-only preview. */ }
    }
    const result=await readChatFile(file);
    if (input.pageId!==activePage()?.id || input.nodeId!==ui.inspectorNodeId || !ui.inspectorOpen) return;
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

  function chatFilePath({filePath},workDir) {
    if (filePath.startsWith('/')) return filePath;
    if (!workDir.startsWith('/') || filePath.startsWith('~/')) return '';
    const parts=[];
    for (const part of (workDir+'/'+filePath).split('/')) {
      if (part==='..') parts.pop();
      else if (part && part!=='.') parts.push(part);
    }
    return '/'+parts.join('/');
  }

  function showChatFileMenu(anchor,link,point,settings=false) {
    const file=chatFileContext(link,anchor);
    const {local,input}=file;
    const full=chatFilePath(link,input.workDir);
    const path=esc(full || link.filePath);
    const copyLabel=full || local?'复制完整路径':'复制原始路径（无法确定完整路径）';
    const gear='<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"><circle cx="12" cy="12" r="3.3"/><path d="m10 2-.6 2.6-2 .9-2.3-1.2-2.2 3.8 2 1.8v4.2l-2 1.8 2.2 3.8 2.3-1.2 2 .9.6 2.6h4l.6-2.6 2-.9 2.3 1.2 2.2-3.8-2-1.8V9.9l2-1.8-2.2-3.8-2.3 1.2-2-.9L14 2Z"/></svg>';
    const rows=[['orca','打开文件'],['system','用默认应用打开']];
    const actions=settings ? '<div class="file-menu-label">普通单击打开方式</div>'+rows.map(([mode,label])=>
      `<button class="pop-item" data-mode="${mode}" aria-pressed="${mode===chatFileMode}">${label}${mode===chatFileMode?ICONS.check:''}</button>`).join('') :
      local ? rows.map(([mode,label])=>
        `<button class="pop-item" data-mode="${mode}">${label}<span aria-hidden="true">${mode==='system'?'<kbd>⇧</kbd>':''}<kbd>⌘</kbd><kbd>Click</kbd></span></button>`).join('')+
        `<button class="pop-item" data-mode="finder"><span>${ICONS.external}在 Finder 中显示</span></button>` :
        '<button class="pop-item" data-mode="preview">只读预览</button>';
    openPopMenuAt(anchor,'chat-file',`<div class="chat-file-menu">
      <div class="file-menu-head"><code title="${path}">${path}</code>
        <button data-mode="copy" aria-label="${copyLabel}" title="${copyLabel}">${ICONS.copy}</button>
        ${local?`<button data-mode="settings" aria-label="普通单击打开方式" title="普通单击打开方式" aria-expanded="${settings}">${gear}</button>`:''}
      </div>${actions}</div>`,point);
    const menu=byId('pop-menu').querySelector('.chat-file-menu');
    menu.querySelector(settings?'[aria-pressed=true]':'.pop-item').focus({preventScroll:true});
    menu.onclick=ev=>{
      const mode=ev.target.closest('button')?.dataset.mode;
      if (!mode) return;
      if (mode==='settings') return showChatFileMenu(anchor,link,point,!settings);
      closePopMenu();
      if (mode==='copy') return void runUiTask(async()=>{
        let value=full;
        if (!value && local) {
          const result=await callHub('file.readText',{...input,pathOnly:true});
          if (result?.filePath?.startsWith('/')) value=result.filePath;
        }
        await copyText(value || link.filePath,value?'路径已复制':'无法确定完整路径，已复制原始路径');
      });
      if (settings) {
        saveChatFileMode(mode);
        return showToast('普通单击：'+(mode==='orca'?'打开文件':'用默认应用打开'));
      }
      void runUiTask(()=>openChatFile(file,mode));
    };
  }

  function chatFileMenuEvent(ev) {
    const anchor=ev.target.closest('a.md-file-link');
    if (!anchor) return;
    const link=classifyChatLink(anchor.dataset.rawTarget);
    if (link?.kind!=='file') return;
    ev.preventDefault();
    const point=ev.clientX || ev.clientY ? {left:ev.clientX,top:ev.clientY,bottom:ev.clientY} : anchor.getBoundingClientRect();
    void runUiTask(()=>showChatFileMenu(anchor,link,point));
  }
  byId('inspector').addEventListener('contextmenu',chatFileMenuEvent);
  byId('inspector').addEventListener('keydown',ev=>{
    if (ev.key==='ContextMenu' || (ev.shiftKey && ev.key==='F10')) chatFileMenuEvent(ev);
  });

  document.addEventListener('click',ev=>{
    const anchor=ev.target.closest('a.md-link');
    if (!anchor) return;
    if (anchor.classList.contains('md-file-link')) {
      ev.preventDefault();
      const link=classifyChatLink(anchor.dataset.rawTarget);
      if (link?.kind==='file') {
        const mode=ev.metaKey || ev.ctrlKey ? (ev.shiftKey?'system':'orca') : chatFileMode;
        void runUiTask(()=>openChatFile(chatFileContext(link,anchor),mode));
      }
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
      // A modal makes the document body inert. Keep the fallback inside it.
      const container=document.querySelector('dialog[open]') || document.body;
      container.appendChild(ta);
      const previous=document.activeElement;
      try {
        ta.focus({preventScroll:true});
        ta.select();
        if (document.execCommand('copy')) {
          showToast(customToast);
          return true;
        }
      } finally {
        ta.remove();
        previous?.focus({preventScroll:true});
      }
    } catch {}

    showToast('请长按或选中上方文本框内容复制');
  }

  async function recoverFailedTurn(op) {
    const box=byId('ins-messages'),chat=box.history,inp=byId('ins-input');
    const node=activePage()?.nodes.find(n=>n.id===ui.inspectorNodeId);
    const recovery=node?.recovery && recoveryNotice(node);
    if (op==='retry' && recovery && (recovery.checking || node.recovery.reason==='receipt')) return showToast(recovery.action);
    if (node?.sessionBlocked && op==='retry') return showToast('请先核对会话暂停状态');
    if (ui.hasUnconfirmedSend?.(activePage(),node) && op==='retry') return showToast('仍有未确认的发送，请先核对会话');
    if (!node || isLegacyCodex(node) || node.liveState!=='failed' || box.stepSid || chat?.state!=='failed' ||
        chat.orcaSessionId!==node.orcaSessionId || (node.failureKey && chat.failureKey!==node.failureKey) || ui.busyNodes.has(node.id)) return;
    const failure=chat.journal?.errorEntry || chat.entries.findLast(e=>e.kind==='error');
    if (failure && (deliveryIssue(failure.text) || deliveryIssue(failure.detail) || failure.text==='直连任务已停止'))
      return showToast('请先核对原会话，未重发');
    // An approval is a response to a specific question, never a new prompt.
    const turns=chat.entries.filter(e=>e.role==='user' && (failure?.ordinal==null || e.ordinal==null || e.ordinal<failure.ordinal));
    const user=turns.findLast(e=>!e.answerQuestion);
    if (!user && turns.length) return showToast('请加载更早的记录，审批答复不能重发');
    const raw=user?.text || user?.content || chat.retryText || '';
    // Older Orca journals store quoted answers without the structured marker.
    if (op==='retry' && /^> [^\n]+\n\n/.test(raw)) return showToast('这条记录可能是答复，请核对后手动编辑');
    const decoded=unpackPrompt(raw);
    if (raw.includes('【MindFlow 直属子代理待确认】') && isChildQuestionNotice(user || {role:'user',text:raw})) return showToast('子代理通知不能重发，请核对原会话');
    const text=browserText(decoded).trim();
    if (!text || text==='⏹ 已请求停止当前对话') return showToast('没有可重试的用户指令');
    if (inp.value.trim() || pendingImages(inp.dataset.images).length) return showToast('请先处理当前草稿或附件');
    inp.value=restoreBrowserText(inp.dataset.key,decoded).trim();
    inp.dispatchEvent(new Event('input',{bubbles:true}));
    inp.focus();
    if (op==='retry') {
      const attachments=extractMessageImages(raw);
      if (user?.images?.length || user?.files?.length || attachments.images?.length || attachments.files?.length) return showToast('已恢复文字，请核对并重新添加附件后发送');
      await sendInspectorPrompt();
    }
  }

  byId('ins-messages').addEventListener('click',async ev=>{
    const recovery=ev.target.closest('[data-turn-op]');
    if (recovery) return recoverFailedTurn(recovery.dataset.turnOp);
    const optBtn = ev.target.closest('[data-opt-op]');
    if (optBtn) {
      const nodeId = ui.inspectorNodeId;
      const list = getNodeOptimisticSends(nodeId);
      const opt = list.find(x => x.id === optBtn.dataset.optId);
      if (!opt || opt.answerQuestion || !['failed','unconfirmed'].includes(opt.state) || opt.pageId!==activePage()?.id) return;
      const initialState=opt.state;
      let op=optBtn.dataset.optOp;
      let node=activePage()?.nodes.find(n=>n.id===nodeId);
      if (!node || opt.checking) return;
      const recovery=node.recovery && recoveryNotice(node);
      if (op!=='restore' && recovery?.checking) return showToast(recovery.action);
      if (op==='retry' && recovery && node.recovery.reason==='receipt') op='review';
      if (op==='review' || (op==='retry' && (node.sessionBlocked || opt.manualReview))) {
        // Reviewing a hold never authorizes a second runNode, even on an old Dashboard.
        if (opt.originSid && node.orcaSessionId!==opt.originSid) return showToast('会话已变化，请核对原会话');
        if (node.sessionBlocked) return resumeMessageQueue(activePage(),node);
        const sid=node.orcaSessionId;
        const current=()=>activePage()?.id===opt.pageId && ui.inspectorNodeId===nodeId &&
          activePage().nodes.find(n=>n.id===nodeId && n.orcaSessionId===sid);
        opt.checking=true;
        try {
          await reloadSnapshot(true);
          if (!current()) return showToast('会话已变化，请重新核对');
          if (!opt.persisted) await refreshInspectorChat(true);
          const live=current();
          if (!live) return;
          if (live.sessionBlocked) return resumeMessageQueue(activePage(),live);
          if (opt.persisted) return showToast('会话中已有这条消息，未重复发送');
          if (!await askAction('仍未确认送达','请核对 '+chatRuntime(node)+' 历史和待发项。若已收到或已在排队，请取消。恢复草稿不会发送消息。','恢复草稿')) return;
          if (!current() || !getNodeOptimisticSends(nodeId).includes(opt)) return;
          op='restore';
        } finally { opt.checking=false; }
      }
      if (op==='retry') {
        if (initialState==='unconfirmed') {
          if (!await askAction('确认重试这条消息？','请核对 '+chatRuntime(node)+' 历史和待发项。若已收到或正在排队，请取消重试。','确认未收到，重试')) return;
          // The user may have received a late echo while reviewing the dialog.
          // A cached or failed read cannot authorize a second POST.
          if (nodeId!==ui.inspectorNodeId || opt.pageId!==activePage()?.id ||
              !getNodeOptimisticSends(nodeId).includes(opt) || opt.state!==initialState) return;
          opt.checking=true;
          let fresh;
          try {
            if (opt.launching && (!node?.orcaSessionId || node.orcaSessionId===opt.previousSid)) {
              await reloadSnapshot(true);
              if (nodeId!==ui.inspectorNodeId || opt.pageId!==activePage()?.id) return;
              node=activePage().nodes.find(n=>n.id===nodeId);
              if (!node?.orcaSessionId || node.orcaSessionId===opt.previousSid)
                return showToast('暂时无法核对新会话，未重试。请先检查原会话历史');
            }
            if (!opt.persisted) fresh=await refreshInspectorChat(true);
          }
          finally { opt.checking=false; }
          if (opt.persisted) return showToast('会话中已有这条消息，未重复发送');
          if (!fresh) return showToast('暂时无法核对最新记录，未重试。请先检查原会话');
          const journal=byId('ins-messages').history?.journal;
          if (journal?.hasPendingQueue) return showToast(chatRuntime(node)+' 仍有待发消息，请先核对，未重试');
          const current=activePage()?.nodes.find(n=>n.id===nodeId);
          if (opt.pageId!==activePage()?.id || ui.inspectorNodeId!==nodeId || !current || current.sessionBlocked ||
              current.orcaSessionId!==node?.orcaSessionId || (opt.originSid && (opt.originSid!==current.orcaSessionId ||
                (opt.epoch && byId('ins-messages').history?.epoch!==opt.epoch))) || !getNodeOptimisticSends(nodeId).includes(opt) ||
              opt.state!==initialState) return showToast('会话或消息已变化，请重新核对');
          node=current;
        }
        const relay=!opt.answerQuestion && node && sessionRelay(node);
        if (relay==='conversation') {
          if (queueNextMessage(node,'conversation')) return showToast('请撤回修改后加入待发队列');
          opt.steer=false;
        }
        if (opt.browserTarget) {
          const target=browserContext()?.target;
          if (target!==opt.browserTarget || opt.pageId!==activePage()?.id || opt.state!==initialState ||
              !await browserRequest('status') || browserContext()?.target!==target ||
              !getNodeOptimisticSends(nodeId).includes(opt) || opt.state!==initialState) {
            return showToast('请核对本机任务和后台浏览器状态后重试');
          }
        }
        if (activePage()?.nodes.find(n=>n.id===nodeId)?.sessionBlocked) return showToast('请先核对会话暂停状态');
        const entries=byId('ins-messages').messages || [];
        opt.previousSid=relay?node.orcaSessionId:'';
        opt.originSid=relay?'':node?.orcaSessionId;
        opt.epoch=byId('ins-messages').history?.epoch;
        opt.launching=Boolean(relay || !node?.orcaSessionId);
        opt.baselineUserCount=relay?0:entries.filter(e=>e.role==='user').length;
        opt.afterOrdinal=relay?undefined:entries.at(-1)?.ordinal;
        void dispatchOptimisticSend(opt);
        return;
      }
      if (op==='restore') {
        const atts = [...(opt.images || []), ...(opt.files || [])];
        const inp = byId('ins-input');
        if (inp.readOnly || compose.hidden || !inp.dataset.key) return;
        if (atts.length && !addPreloadedAttachments(atts)) return;
        const cur = inp.value.trim();
        const text=restoreBrowserText(inp.dataset.key,opt.text || '',opt.browserTarget);
        inp.value = cur ? `${text}\n${cur}`.trim() : text;
        inp.oninput();
        removeOptimisticSend(opt);
        repaintOptimisticInPlace(nodeId, false);
        updateSendAvailability();
        inp.focus();
        return;
      }
    }
    const button = ev.target.closest('[data-chat]');
    if (!button) return;
    const action = button.dataset.chat;
    if (action === 'verify') {
      button.disabled=true;
      return void Promise.all([reloadSnapshot(true),refreshVisibleChat(true)]).finally(()=>{button.disabled=false;});
    }
    if (action === 'older') return void fetchEarlierChat(ev.currentTarget,true);
    if (action === 'code') return void copyText(button.closest('.code-block').querySelector('code').textContent,'代码已复制');
    const entry = ev.currentTarget.messages[button.closest('article').dataset.index];
    const raw = String(entry.text || entry.content || entry.summary || '').trim();
    const text = entry.role === 'user' ? unpackPrompt(raw) : raw;
    if (action === 'copy') return void copyText(entry.role==='user'?browserText(text):text,'消息已复制');
    if (action === 'reuse' && !entry.answerQuestion && !composer.readOnly && !ev.target.closest('#ins-messages').stepSid) {
      if (composer.value.trim() && !await askAction('替换当前草稿？','输入框中未发送的内容将被这条消息替换。','替换草稿',true)) return;
      composer.value = restoreBrowserText(composer.dataset.key,text);
      composer.oninput();
      composer.focus();
    }
  });
