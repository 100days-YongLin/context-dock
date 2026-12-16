  const modal=byId('modal-backdrop');
  function formHead(title,icon='spark',subtitle='') {
    return `<header class="mf-head"><span class="mf-symbol ${icon}">${ICONS[icon] || ICONS.spark}</span>
      <div><h2 id="modal-title" tabindex="-1">${esc(title)}</h2>${subtitle?`<small>${esc(subtitle)}</small>`:''}</div>
      <button type="button" class="mini-tool" data-action="close-modal" aria-label="关闭">${ICONS.close}</button></header>`;
  }
  const formCancel = '<button type="button" class="icon-pill-btn" data-action="close-modal">取消</button>';
  function openModal(html,{compact=false,icon='spark'}={}) {
    closePopMenu();
    closeDropCreate();
    closeNotifPopover();
    const panel=byId('modal-panel');
    panel.className='modal-panel mf-form'+(compact?' compact':'');
    panel.onkeydown=null;
    panel.innerHTML=html;
    // Search and management panels share the form chrome while keeping their result containers.
    if (!panel.querySelector('.mf-head')) {
      const head=panel.firstElementChild;
      const title=head.querySelector('strong').textContent;
      head.outerHTML=formHead(title,icon);
    }
    if (!panel.querySelector('.mf-body')) {
      const body=document.createElement('div');
      body.className='mf-body mf-section';
      body.append(...[...panel.children].slice(1).filter(el=>!el.matches('.mf-foot')));
      panel.firstElementChild.after(body);
    }
    for (const field of panel.querySelectorAll('input:not([type=checkbox],[type=file],[type=radio]),textarea,select')) {
      field.classList.add(field.matches('select')?'mf-select':field.matches('textarea')?'mf-textarea':'mf-input');
    }
    panel.querySelectorAll('details').forEach(el=>el.classList.add('mf-disclosure'));
    const focus=panel.querySelector('[data-autofocus]') || byId('modal-title');
    focus.setAttribute('autofocus','');
    if (!modal.open) modal.showModal();
    focus.focus({preventScroll:true});
    panel.scrollTop=0;
    panel.querySelector('.mf-body').scrollTop=0;
  }
  function closeModal() { modal.close(); }

  // Ignore pointer releases outside when a selection started inside the panel.
  let outsideModal=false;
  modal.addEventListener('pointerdown',e=>{outsideModal=e.target===modal;});
  modal.addEventListener('click',e=>{
    if(outsideModal&&e.target===modal&&!byId("modal-panel").inert)closeModal();
    outsideModal=false;
  });
  planDialog.setAttribute('aria-label','派活');

  // Use the browser's top layer even when a confirmation is opened from another dialog.
  function askAction(title,detail,label,destructive=false) {
    if(byId('action-confirm'))return Promise.resolve(false);
    const box=document.createElement('dialog');
    box.id='action-confirm';
    box.setAttribute('role','alertdialog');
    box.setAttribute('aria-labelledby','confirm-title');
    box.setAttribute('aria-describedby','confirm-detail');
    box.innerHTML=`<form method="dialog">
      <strong id="confirm-title">${esc(title)}</strong>
      <div id="confirm-detail">${typeof detail==='function'?detail():esc(detail)}</div>
      <footer><button value="cancel" autofocus>取消</button>
      <button value="accept" class="${destructive?'destructive':'accept'}">${esc(label)}</button></footer>
    </form>`;
    document.body.append(box);
    return new Promise(resolve=>{
      box.onclose=()=>{
        box.remove();
        resolve(box.returnValue==='accept');
      };
      box.showModal();
    });
  }
