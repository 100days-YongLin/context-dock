  function quotedAnswers(questions,answers) {
    return questions.map((q,i)=>'> '+q.title+'\n\n'+answers[i].join('、')).join('\n\n');
  }

  function persistDismissedQuestions() {
    try {
      localStorage.setItem('mf-dismissed-questions-v1',JSON.stringify([...dismissedQuestions].slice(-500)));
    } catch {}
  }

  function hideQuestion(card,question,key) {
    dismissedQuestions.add(question.id);
    dismissedQuestions.add(key);
    persistDismissedQuestions();
    const drawer=globalThis.document?.getElementById('pending-question-card');
    if (drawer && drawer!==card && drawer.dataset.key===key) {
      drawer.hidden=true;
      drawer.replaceChildren();
    }
    card.hidden=true;
    card.replaceChildren();
    renderAll(true);
  }

  function renderPendingQuestion(page,node,chat,canvasCard) {
    const card=canvasCard || byId('pending-question-card');
    const question=chat?.pendingQuestion;
    const key=question && node.orcaSessionId+':'+question.ordinal;
    if (!question?.questions?.length || dismissedQuestions.has(key) || chat.state==='offline') {
      card.hidden=true;
      card.replaceChildren();
      return;
    }
    card.dataset.steer=String(chat.state==='working');
    if (!card.hidden && card.dataset.key===key) return;
    card.dataset.key=key;
    card.innerHTML=`<button class="question-close" aria-label="忽略本次提问" title="忽略本次提问">×</button>
      ${question.questions.map(q=>`<section>
        <h3><i>?</i><span>${markdown.renderInline(String(q.title || ''))}</span></h3>
        ${q.options.map((o,i)=>`<button class="question-option" aria-pressed="false"><i>${i+1}</i>${esc(o.label)}</button>`).join('')}
        <label class="question-option"><i>${q.options.length+1}</i><input aria-label="自定义回复" placeholder="自定义回复或直接提要求…"></label>
      </section>`).join('')}
      <button class="icon-pill-btn primary question-submit" disabled>提交 ↵</button>`;
    card.hidden=false;
    const submit=card.querySelector('.question-submit');
    const canvasUsers=canvasCard && (chat.entries || []).filter(m=>m.role==='user').length;
    const answers=question.questions.map(()=>[]);
    card.querySelectorAll('section').forEach((section,i)=>{
      const q=question.questions[i], field=section.querySelector('input');
      const rows=[...section.querySelectorAll('.question-option')];
      const selected=new Set();
      function select(index,custom=false) {
        if (!q.multiSelect) selected.clear();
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
      rows.slice(0,-1).forEach((row,j)=>row.onclick=()=>select(j));
      field.oninput=field.onfocus=()=>select(q.options.length,true);
      field.onkeydown=e=>{
        if (e.key==='Enter' && !e.isComposing) { e.preventDefault(); submit.click(); }
      };
    });
    card.querySelector('.question-close').onclick=()=>hideQuestion(card,question,key);
    submit.onclick=async ()=>{
      if (card.hidden || submit.disabled || dismissedQuestions.has(key)) return;
      const owner=canvasCard ? ui.snap.pages.find(p=>p.id===page.id) : activePage();
      const current=owner?.nodes.find(n=>n.id===node.id);
      if (!current || owner.id!==page.id || current.orcaSessionId!==node.orcaSessionId) return;
      if (canvasCard) {
        if (!card.isConnected || canvasQuestionKey(current)!==key ||
            (current.sessionHost || current.host)!==(node.sessionHost || node.host)) return;
      } else if (ui.inspectorNodeId!==node.id) return;
      const entry={id:'opt_'+key,pageId:page.id,nodeId:node.id,text:quotedAnswers(question.questions,answers),
        answerQuestion:true,expectedSessionId:node.orcaSessionId,
        steer:card.dataset.steer==='true',images:[],files:[],totalBytes:0,createdAt:Date.now(),
        baselineUserCount:canvasCard ? canvasUsers : (byId('ins-messages').messages || []).filter(m=>m.role==='user').length};
      hideQuestion(card,question,key);
      // The ordinary composer (including its attachments) is a separate draft.
      const prior=getNodeOptimisticSends(node.id).filter(item=>item.id!==entry.id);
      optimisticSends.set(node.id,[...prior,entry]);
      await dispatchOptimisticSend(entry);
      if (entry.state==='failed') {
        // A transport failure must not permanently dismiss an unanswered prompt.
        dismissedQuestions.delete(question.id);
        dismissedQuestions.delete(key);
        persistDismissedQuestions();
        renderAll(true);
      }
    };
  }

  // Use the original owner, not the overview projection (which can promote a child).
  function canvasQuestionKey(node) {
    if (!node?.orcaSessionId || node.kind==='resource' || node.parentId ||
        node.liveState==='offline' || !needsAnswer(node)) return '';
    return node.pendingQuestionKey || '';
  }

  // Keep the actual controls, including multi-choice state and caret, across heartbeats.
  function replaceQuestionTrees(container,html) {
    const focus=document.activeElement;
    const previous=new Map([...container.querySelectorAll('.question-bubble')].map(el=>[el.dataset.owner,el]));
    container.innerHTML=html;
    return (card,page,node)=>{
      const key=canvasQuestionKey(node);
      if (!key) return;
      const owner=JSON.stringify([page.id,node.id,node.sessionHost || node.host,key]);
      const stack=document.createElement('div');
      stack.className='question-stack';
      stack.style.transform=card.style.transform;
      card.style.transform='';
      card.replaceWith(stack);
      let bubble=previous.get(owner);
      if (bubble) {
        const form=bubble.firstElementChild;
        if (form.dataset.liveState!==node.liveState) form.dataset.steer=String(node.liveState==='working');
        form.dataset.liveState=node.liveState;
        stack.append(bubble,card);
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
      stack.append(bubble,card);
      const form=document.createElement('div');
      form.className='canvas-question';
      form.dataset.liveState=node.liveState;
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
