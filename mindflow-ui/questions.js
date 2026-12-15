  function quotedAnswers(questions,answers) {
    return questions.map((q,i)=>'> '+q.title+'\n\n'+answers[i].join('、')).join('\n\n');
  }

  function hideQuestion(card,question,key) {
    dismissedQuestions.add(question.id);
    dismissedQuestions.add(key);
    try {
      localStorage.setItem('mf-dismissed-questions-v1',JSON.stringify([...dismissedQuestions].slice(-500)));
    } catch {}
    card.hidden=true;
    card.replaceChildren();
    renderAll(true);
  }

  function renderPendingQuestion(page,node,chat) {
    const card=byId('pending-question-card');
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
        <h3><i>?</i><span>${esc(q.title).replace(/\x60([^\x60]+)\x60/g,'<code>$1</code>')}</span></h3>
        ${q.options.map((o,i)=>`<button class="question-option" aria-pressed="false"><i>${i+1}</i>${esc(o.label)}</button>`).join('')}
        <label class="question-option"><i>${q.options.length+1}</i><input aria-label="自定义回复" placeholder="自定义回复或直接提要求…"></label>
      </section>`).join('')}
      <button class="icon-pill-btn primary question-submit" disabled>提交 ↵</button>`;
    card.hidden=false;
    const submit=card.querySelector('.question-submit');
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
    submit.onclick=()=>{
      if (card.hidden || submit.disabled || activePage()?.id!==page.id || ui.inspectorNodeId!==node.id ||
          activePage().nodes.find(n=>n.id===node.id)?.orcaSessionId!==node.orcaSessionId) return;
      const entry={id:'opt_'+key,pageId:page.id,nodeId:node.id,text:quotedAnswers(question.questions,answers),
        steer:card.dataset.steer==='true',images:[],files:[],totalBytes:0,createdAt:Date.now(),
        baselineUserCount:(byId('ins-messages').messages || []).filter(m=>m.role==='user').length};
      hideQuestion(card,question,key);
      // The ordinary composer (including its attachments) is a separate draft.
      optimisticSends.set(node.id,[...getNodeOptimisticSends(node.id),entry]);
      void dispatchOptimisticSend(entry);
    };
  }
