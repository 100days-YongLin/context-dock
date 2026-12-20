  // Read only the active conversation's capabilities. Never inspect quoted history or mounted context.
  const directCommands=(()=>{
    const menu=byId('command-menu');
    const labels={goal:'查看或设置目标',status:'查看当前状态',compact:'压缩会话上下文',skills:'查看技能',model:'查看模型',usage:'查看用量',help:'查询可用指令'};
    const goals={pause:'暂停目标',resume:'继续目标',clear:'清除目标'};
    let items=[],index=0,owner='',dismissed=false;
    function allowed(node) {
      const box=byId('ins-messages'),history=box.history;
      const reported=node.orcaSessionId && box.ownerKey===queueKey(activePage().id,node.id) &&
        history?.orcaSessionId===node.orcaSessionId && Array.isArray(history?.commands) &&
        history.commandsKnown!==false;
      const names=Object.keys(labels);
      if (!reported) return node.agent==='antigravity'?[]:names;
      return names.filter(key=>history.commands.includes(key));
    }
    function validate(node,text,attachments,busy) {
      if (!isDirectTask(node)) return '';
      if (node.handoffFrom && text.startsWith('/')) return '接力首条消息不能以 / 开头，请输入普通任务说明。';
      const match=/^\/([a-zA-Z][\w-]*)(?=\s|$)/.exec(text);
      if (!match) return text==='/'?'请选择一条直连指令':'';
      if (!allowed(node).includes(match[1])) return '当前引擎未提供该指令。输入 / 查看可用项。';
      if (/[\r\n\0]/.test(text) || (match[1]!=='goal' && text!==match[0])) return '请单独发送一行指令，仅 /goal 支持参数。';
      if (attachments.length) return '原生指令不能携带附件，请单独发送。';
      if (node.agent==='antigravity' && match[1]==='goal' && /^\/goal(?:\s+(?:pause|resume|clear))?$/i.test(text))
        return 'Antigravity 需要具体目标文本，不支持暂停、恢复或清除指令。';
      if (busy && node.agent==='codex' && text==='/goal pause' && node.orcaSessionId &&
          ['working','waiting','blocked'].includes(node.liveState) && !ui.busyNodes.has(node.id) &&
          !ui.stoppingNodes.has(node.id)) return '';
      if (busy) return '当前任务正在运行。原生指令不会排队，请在本轮结束后发送。';
      return '';
    }
    function hide() {
      items=[];menu.hidden=true;menu.replaceChildren();
      composer.removeAttribute('aria-activedescendant');
      composer.removeAttribute('aria-controls');
    }
    function selected() {
      for (const [i,b] of [...menu.querySelectorAll('button')].entries()) {
        b.classList.toggle('active',i===index);
        b.setAttribute('aria-selected',String(i===index));
        if (i===index) {
          composer.setAttribute('aria-activedescendant',b.id);
          b.scrollIntoView({block:'nearest'});
        }
      }
    }
    function update() {
      const page=activePage(),node=page?.nodes.find(n=>n.id===ui.inspectorNodeId);
      const value=composer.value;
      if (dismissed || document.activeElement!==composer || !ui.inspectorOpen || composer.readOnly ||
          !isDirectTask(node) || node.handoffFrom || node.planId || !/^\/[a-z]*(?:[ \t]+[a-z]*)?$/.test(value)) return hide();
      const names=allowed(node);
      const running=node.agent==='codex' && ['working','waiting','blocked'].includes(node.liveState);
      const key=JSON.stringify([page.id,node.id,node.orcaSessionId,node.agent,value,names,running]);
      if (!menu.hidden && key===owner) return;
      owner=key;
      const goal=node.agent==='codex' && value.startsWith('/goal ') && names.includes('goal');
      items=(goal?Object.entries(running?{pause:goals.pause}:goals).map(([k,v])=>['/goal '+k,v]):names.map(k=>['/'+k,k==='goal' && node.agent==='antigravity'?'设置目标 · 需填写内容':labels[k]]))
        .filter(([name])=>name.startsWith(value) && name!==value);
      if (!items.length && value!=='/') return hide();
      index=0;
      menu.innerHTML=`<div class="command-heading">直连指令 <span>${directAgentName(node.agent)}</span></div>`+
        (items.map(([name,description],i)=>`<button type="button" class="at-item" id="command-${i}" role="option" data-index="${i}">
          <code>${name}</code><span>${description}</span></button>`).join('') || '<small>当前引擎未报告可用指令</small>')+
        (goal && !running?'<small>也可直接输入目标文本</small>':'');
      menu.hidden=false;
      composer.setAttribute('aria-controls',menu.id);
      selected();
    }
    function apply(i) {
      const item=items[i];
      if (!item) return;
      hide();
      composer.value=item[0]+(item[0]==='/goal'?' ':'');
      composer.focus();
      composer.dispatchEvent(new Event('input',{bubbles:true}));
    }
    menu.onmousedown=e=>e.preventDefault();
    menu.onclick=e=>{const b=e.target.closest('button');if (b) apply(Number(b.dataset.index));};
    composer.addEventListener('input',()=>{dismissed=false;update();});
    composer.addEventListener('focus',()=>{dismissed=false;update();});
    composer.addEventListener('blur',()=>setTimeout(()=>{if (!menu.matches(':focus-within') && document.activeElement!==composer) hide();},150));
    function key(e) {
      if (menu.hidden || e.isComposing || e.keyCode===229 || e.shiftKey || e.metaKey || e.ctrlKey || e.altKey) return false;
      if (e.key==='Escape') {dismissed=true;hide();}
      else if (!items.length) return false;
      else if (['ArrowUp','ArrowDown'].includes(e.key)) {
        index=(index+(e.key==='ArrowUp'?-1:1)+items.length)%items.length;selected();
      } else if (e.key==='Tab' || (e.key==='Enter' && composer.value!=='/goal ')) apply(index);
      else return false;
      e.preventDefault();e.stopPropagation();return true;
    }
    return {update,key,hide,validate};
  })();
