  function quotedAnswers(questions,answers) {
    return questions.map((q,i)=>'> '+q.title+'\n\n'+answers[i].join('、')).join('\n\n');
  }

  // Both surfaces submit the same question. Only confirmed answers and explicit
  // dismissals may survive a reload. Failed drafts stay in memory, not in chat drafts.
  const sendingQuestions=new Set(), failedQuestionDrafts=new Map();

  function persistDismissedQuestions() {
    try {
      localStorage.setItem('mf-dismissed-questions-v1',JSON.stringify([...dismissedQuestions].slice(-500)));
    } catch {}
  }

  function dismissQuestion(question,key) {
    failedQuestionDrafts.delete(key);
    dismissedQuestions.add(question.id);
    dismissedQuestions.add(key);
    persistDismissedQuestions();
  }

  function hideQuestion(card,question,key) {
    if (!sendingQuestions.has(key)) dismissQuestion(question,key);
    const drawer=globalThis.document?.getElementById('pending-question-card');
    if (drawer && drawer!==card && drawer.dataset.key===key) {
      drawer.hidden=true;
      drawer.replaceChildren();
    }
    card.hidden=true;
    card.replaceChildren();
    if (!sendingQuestions.has(key)) renderAll(true);
  }

  function renderPendingQuestion(page,node,chat,canvasCard) {
    const card=canvasCard || byId('pending-question-card');
    const question=chat?.pendingQuestion;
    const sid=node.orcaSessionId,host=node.sessionHost || node.host;
    const key=question && sid+':'+question.ordinal;
    if (isLegacyCodex(node) || !question?.questions?.length || dismissedQuestions.has(key) || sendingQuestions.has(key) || chat.state==='offline') {
      card.hidden=true;
      card.replaceChildren();
      return;
    }
    const direct=isDirectTask(node);
    // The drawer can observe a new question before the next agent snapshot.
    // A previously advertised question that disappeared must stay retired.
    const historyFirst=!canvasCard && node.hasPendingQuestion===false && !node.pendingQuestionKey && !node.pendingQuestion;
    // Direct approvals accept one exact option label. Orca suggestions still
    // allow free text, even when the list of suggested answers is nonempty.
    const choicesOnly=q=>direct && q.options.length>0;
    const questionId=typeof question.id==='string'?question.id:'';
    const ownerKey=JSON.stringify([page.id,node.id,host,key,questionId,direct]);
    if (!card.hidden && card.dataset.questionOwner===ownerKey) return;
    card.dataset.questionOwner=ownerKey;
    card.dataset.key=key;
    card.innerHTML=`<button class="question-close" aria-label="忽略本次提问" title="忽略本次提问">×</button>
      ${question.questions.map(q=>`<section>
        <h3><i>?</i><span>${markdown.renderInline(String(q.title || ''))}</span></h3>
        ${q.options.map((o,i)=>`<button class="question-option" aria-pressed="false"><i>${i+1}</i>${esc(o.label)}</button>`).join('')}
        ${choicesOnly(q)?'':`<label class="question-option"><i>${q.options.length+1}</i><input aria-label="自定义回复" placeholder="自定义回复或直接提要求…"></label>`}
      </section>`).join('')}
      <button class="icon-pill-btn primary question-submit" disabled>提交 ↵</button>`;
    card.hidden=false;
    const submit=card.querySelector('.question-submit');

    const answers=question.questions.map(()=>[]);
    const draft=failedQuestionDrafts.get(key);
    const restore=draft && draft.id===question.id && draft.host===host && draft.pageId===page.id && draft.nodeId===node.id;
    if (restore && draft.uncertain) submit.textContent='核对答复状态';
    const fields=[];
    card.querySelectorAll('section').forEach((section,i)=>{
      const q=question.questions[i], field=choicesOnly(q)?null:section.querySelector('input');
      const rows=[...section.querySelectorAll('.question-option')];
      const selected=new Set();
      fields.push({field,selected});
      function select(index,custom=false) {
        if (!field || !q.multiSelect) selected.clear();
        if (custom && !field.value.trim() || !custom && selected.has(index)) selected.delete(index);
        else selected.add(index);
        rows.forEach((row,j)=>{
          const on=selected.has(j);
          row.classList.toggle('chosen',on);
          row.firstElementChild.textContent=on?'✓':j+1;
          if (j<q.options.length) row.setAttribute('aria-pressed',String(on));
        });
        answers[i]=[...selected].map(j=>q.options[j]?.label ?? field.value.trim()).filter(Boolean);
        submit.disabled=!answers.every(a=>a.length);
      }
      rows.slice(0,q.options.length).forEach((row,j)=>{
        row.onclick=()=>{
          select(j);
          // WebKit may leave focus in the ordinary composer after a mouse click.
          row.focus?.({preventScroll:true});
        };
        row.onkeydown=e=>{
          if (e.key!=='Enter' || e.isComposing || e.keyCode===229) return;
          if (!selected.has(j) && !e.repeat) return; // native button activation selects first
          e.preventDefault();
          if (!e.repeat && !submit.disabled) submit.click();
        };
      });
      if (restore && draft.fields[i]) {
        if (field) field.value=draft.fields[i].value;
        for (const index of draft.fields[i].indexes) {
          if (index<q.options.length || field && index===q.options.length) select(index,index===q.options.length);
        }
      }
      if (!field) return;
      field.oninput=field.onfocus=()=>select(q.options.length,true);
      field.onkeydown=e=>{
        if (e.key==='Enter' && !e.isComposing) { e.preventDefault(); submit.click(); }
      };
    });
    card.querySelector('.question-close').onclick=()=>hideQuestion(card,question,key);
    function currentTarget() {
      const owner=canvasCard ? ui.snap.pages.find(p=>p.id===page.id) : activePage();
      const current=owner?.nodes.find(n=>n.id===node.id);
      if (card.hidden || card.isConnected===false || submit.isConnected===false ||
          card.dataset.questionOwner!==ownerKey || card.dataset.key!==key ||
          !current || owner.id!==page.id || current.orcaSessionId!==sid || isLegacyCodex(current) ||
          isDirectTask(current)!==direct || (!canvasCard && ui.inspectorNodeId!==node.id)) {
        showToast('提问所属任务或会话已变化，请重新打开对话核对');
        return null;
      }
      if ((current.sessionHost || current.host)!==host) {
        showToast('提问所属设备已变化，请刷新对话后重新核对');
        return null;
      }
      const live=current.pendingQuestion;
      if (!sid || !questionId.trim() || question.id!==questionId || /[\x00-\x1f\x7f]/.test(questionId) ||
          !Number.isSafeInteger(question.ordinal) || question.ordinal<0 ||
          (chat.orcaSessionId && chat.orcaSessionId!==sid) || chat.readOnly || chat.archived ||
          (current.hasPendingQuestion===false && !historyFirst) || (current.pendingQuestionKey && current.pendingQuestionKey!==key) ||
          (live && (live.id!==questionId || live.ordinal!==question.ordinal)) ||
          (canvasCard && canvasQuestionKey(current)!==key) ||
          ['offline','failed','interrupted','cancelled'].includes(current.liveState)) {
        showToast('提问已变化或缺少标识，请刷新后重新核对');
        return null;
      }
      if (current.sessionBlocked) {
        showToast(sessionPauseLabel(current)+'，请打开对话核对并恢复派发');
        return null;
      }
      return current;
    }

    let checking=false;
    submit.onclick=async ()=>{
      if (checking || submit.disabled) return;
      if (ui.hubDisconnected) return showToast('连接尚未恢复，答复未提交');
      if (sendingQuestions.has(key)) return showToast('正在提交答复，请勿重复操作');
      if (dismissedQuestions.has(key)) return showToast('该提问已处理，请刷新对话核对');
      const current=currentTarget();
      if (!current) return;
      const text=quotedAnswers(question.questions,answers);
      const pending=failedQuestionDrafts.get(key);
      const uncertain=pending?.uncertain && pending.id===questionId;
      if (uncertain || (historyFirst && current.hasPendingQuestion===false)) {
        checking=true;
        submit.disabled=true;
        submit.textContent='正在核对…';
        try {
          const fresh=await callHub('mindflow.readChat',{pageId:page.id,nodeId:node.id,sessionHost:host,expectedSessionId:sid});
          if (sendingQuestions.has(key) || dismissedQuestions.has(key) || !currentTarget()) return;
          if (fresh.orcaSessionId!==sid || fresh.readOnly || fresh.archived ||
              (chat.epoch!=null && fresh.epoch!==chat.epoch) ||
              ['offline','failed','interrupted','cancelled'].includes(fresh.state)) throw Error();
          if (fresh.pendingQuestion?.id!==questionId || fresh.pendingQuestion.ordinal!==question.ordinal) {
            card.hidden=true;
            void reloadSnapshot(true);
            return showToast('原问题已变化或不再待答，未重复提交');
          }
          // A lost receipt may already have granted permission. Only recheck it.
          if (uncertain) return showToast('答复送达未确认，请核对原会话。未重复提交');
          if (failedQuestionDrafts.get(key)!==pending || text!==quotedAnswers(question.questions,answers) ||
              JSON.stringify(fresh.pendingQuestion.questions)!==JSON.stringify(question.questions)) throw Error();
        } catch { return showToast('暂时无法核对提问，请刷新后再试，未重复提交'); }
        finally {
          checking=false;
          submit.disabled=!answers.every(a=>a.length);
          submit.textContent=uncertain?'核对答复状态':'提交 ↵';
        }
      }
      const history=canvasCard ? chat.entries : byId('ins-messages').messages;
      // Both surfaces and explicit retries share one request per original question.
      const entry={id:'opt_'+key+':'+questionId,questionId,pageId:page.id,nodeId:node.id,text,
        ...(direct?{runtime:'direct'}:{}),
        answerQuestion:true,expectedSessionId:sid,steer:true,images:[],files:[],totalBytes:0,createdAt:Date.now(),
        afterOrdinal:Math.max(history?.at(-1)?.ordinal ?? -1,question.ordinal ?? -1),
        baselineUserCount:(history || []).filter(m=>m.role==='user').length};
      sendingQuestions.add(key);
      hideQuestion(card,question,key);
      // The ordinary composer (including its attachments) is a separate draft.
      const prior=getNodeOptimisticSends(node.id).filter(item=>item.id!==entry.id);
      optimisticSends.set(node.id,[...prior,entry]);
      try {
        await dispatchOptimisticSend(entry);
      } catch (error) {
        entry.state='failed';
        showToast('答复未送达：'+error.message);
      } finally {
        sendingQuestions.delete(key);
        if (entry.state!=='failed') dismissQuestion(question,key);
        else restoreFailedAnswer(page,node,chat,entry,key,host,fields);
        renderAll(true);
      }
    };
  }

  function restoreFailedAnswer(page,node,chat,entry,key,host,fields) {
    // Restore only this form. A generic "撤回修改" would turn the answer
    // into a regular queued message and mix it with the composer's draft.
    failedQuestionDrafts.set(key,{uncertain:Boolean(entry.uncertainAt),id:chat.pendingQuestion.id,pageId:page.id,nodeId:node.id,host,fields:fields.map(({field,selected})=>({
      value:field?.value || '',indexes:[...selected]
    }))});
    if (failedQuestionDrafts.size>32) failedQuestionDrafts.delete(failedQuestionDrafts.keys().next().value);
    const rest=getNodeOptimisticSends(node.id).filter(item=>item!==entry);
    if (rest.length) optimisticSends.set(node.id,rest);
    else optimisticSends.delete(node.id);
    const drawer=globalThis.document?.getElementById('pending-question-card');
    const active=activePage();
    const latest=active?.id===page.id && active.nodes.find(n=>n.id===node.id);
    if (drawer && ui.inspectorNodeId===node.id && latest?.orcaSessionId===entry.expectedSessionId &&
        (latest.sessionHost || latest.host)===host &&
        (!latest.pendingQuestionKey || latest.pendingQuestionKey===key)) {
      if (drawer.hidden || drawer.dataset.key===key) renderPendingQuestion(page,latest,chat);
      repaintOptimisticInPlace(node.id);
    }
  }

  // Use the original owner, not the overview projection (which can promote a child).
  function canvasQuestionKey(node) {
    if (!node?.orcaSessionId || node.kind==='resource' || node.parentId ||
        node.liveState==='offline' || sendingQuestions.has(node.pendingQuestionKey) || !needsAnswer(node)) return '';
    return node.pendingQuestionKey || '';
  }

  // Only project short user text onto the canvas. Never expose attachment
  // paths, tool errors or the raw prompt when a generated envelope is incomplete.
  function queueDisplayText(item) {
    const raw=browserText(String(item.text || '').trim());
    const text=browserText(unpackPrompt(raw).trim());
    if (/【(?:本节点挂载的输入上下文|当前节点团队拓扑|当前节点任务：|上游\/前序节点接力背景|MindFlow 对话接力|附件文件|附图)/.test(text)) return '含上下文的消息';
    return text;
  }

  function canvasQueuePreview(item) {
    const preview=queueDisplayText(item).replace(/\s+/g,' ').trim();
    if (preview) {
      const chars=Array.from(preview.slice(0,130));
      return chars.length>60 ? chars.slice(0,60).join('')+'…' : preview;
    }
    const images=item.imageMeta?.length || 0, files=item.fileMeta?.length || 0;
    return [images && images+' 张图片',files && files+' 个文件'].filter(Boolean).join(' · ') || '待发消息';
  }

  function canvasQueueSummary(node) {
    const queue=node?.messageQueue;
    if (!Array.isArray(queue) || !queue.length || node.kind==='resource' || node.planId || isLegacyCodex(node)) return null;
    return {count:queue.length,rows:queue.slice(0,3).map(canvasQueuePreview),
      status:node.sessionBlocked?sessionPauseLabel(node):queue[0].sendError?queueErrorLabel(queue[0].sendError):node.queuePaused?'已暂停':''};
  }

  function canvasQueueBubble(page,node,{count,rows,status}) {
    const button=document.createElement('button');
    button.type='button';
    button.className='queue-bubble';
    button.setAttribute('aria-label',node.title+' · '+count+' 条待发消息，打开对话管理');
    button.innerHTML=`<span class="queue-bubble-head">${ICONS.stack}待发 ${count}
      ${status?`<span class="queue-bubble-status">${status}</span>`:''}
      <span class="queue-bubble-more">${count>rows.length?'查看全部':'管理'} ›</span></span>
      ${rows.map((text,i)=>`<span class="queue-bubble-row"><span class="queue-idx">${i+1}</span><span class="queue-text">${esc(text)}</span></span>`).join('')}`;
    for (const type of ['pointerdown','dblclick']) button.addEventListener(type,e=>e.stopPropagation());
    button.onclick=e=>{
      e.stopPropagation();
      if (ui.linkingFromId || !button.isConnected) return;
      if (ui.activeOverview) useOverviewOwner(page.id,{keepInspector:true});
      if (activePage()?.id===page.id) void runUiTask(()=>openNodeChat(node.id,{autoPan:true}));
    };
    return button;
  }

  // Keep the actual controls, including multi-choice state and caret, across heartbeats.
  function replaceQuestionTrees(container,html) {
    const focus=document.activeElement;
    const previous=new Map([...container.querySelectorAll('.question-bubble')].map(el=>[el.dataset.owner,el]));
    container.innerHTML=html;
    return (card,page,node)=>{
      const key=canvasQuestionKey(node);
      const queue=canvasQueueSummary(node);
      if (!key && !queue) return;
      const stack=document.createElement('div');
      stack.className=key?'question-stack':'question-stack queue-only';
      stack.style.transform=card.style.transform;
      card.style.transform='';
      card.replaceWith(stack);
      stack.append(card);
      if (queue) stack.append(canvasQueueBubble(page,node,queue));
      if (!key) return;
      const owner=JSON.stringify([page.id,node.id,node.sessionHost || node.host,key,node.pendingQuestion?.id]);
      let bubble=previous.get(owner);
      if (bubble && !bubble.querySelector('.canvas-question[hidden]')) {
        stack.prepend(bubble);
        if (bubble.contains(focus)) focus.focus({preventScroll:true});
        return;
      }
      bubble=document.createElement('aside');
      bubble.className='question-bubble';
      bubble.dataset.owner=owner;
      bubble.setAttribute('aria-label',node.title+' · 待确认');
      for (const type of ['pointerdown','click','dblclick','wheel']) {
        bubble.addEventListener(type,e=>e.stopPropagation());
      }
      stack.prepend(bubble);
      const form=document.createElement('div');
      form.className='canvas-question';
      bubble.append(form);
      void loadCanvasQuestion(form,page,node,key);
    };
  }

  async function loadCanvasQuestion(form,page,node,key) {
    form.textContent='正在加载提问…';
    const sid=node.orcaSessionId;
    try {
      const chat=node.pendingQuestion?.questions?.length
        ? {pendingQuestion:node.pendingQuestion,state:node.liveState,orcaSessionId:sid}
        : await callHub('mindflow.readChat',{pageId:page.id,nodeId:node.id,
            sessionHost:node.sessionHost || node.host,expectedSessionId:sid});
      if (!form.isConnected) return;
      const current=ui.snap.pages.find(p=>p.id===page.id)?.nodes.find(n=>n.id===node.id);
      if (canvasQuestionKey(current)!==key || current.orcaSessionId!==sid) return;
      const q=chat.pendingQuestion;
      if (chat.state==='offline' || (chat.orcaSessionId && chat.orcaSessionId!==sid) ||
          !q?.questions?.length || sid+':'+q.ordinal!==key) throw Error('提问已变化');
      renderPendingQuestion(page,node,chat,form);
    } catch {
      if (!form.isConnected) return;
      form.innerHTML='暂时无法读取提问 <button class="mini-tool">重试</button>';
      form.querySelector('button').onclick=()=>loadCanvasQuestion(form,page,node,key);
    } finally {
      if (form.isConnected) requestAnimationFrame(drawEdges);
    }
  }
