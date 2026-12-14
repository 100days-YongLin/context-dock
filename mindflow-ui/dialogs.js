  const modal=byId('modal-backdrop');
  function openModal(html) {
    closePopMenu();
    if (typeof closeNotifPopover === 'function') closeNotifPopover();
    const panel=byId('modal-panel');
    panel.innerHTML=html;
    const heading=panel.querySelector('strong');
    if(heading)heading.id='modal-title';
    const dismiss=panel.querySelector('[data-action="close-modal"]');
    dismiss?.setAttribute('aria-label','关闭');
    const first=panel.querySelector('input:not([type="checkbox"]):not([disabled]),textarea');
    if(first)first.autofocus=true;
    if(!modal.open)modal.showModal();
    else (first||dismiss)?.focus();
    panel.scrollTop=0;
  }
  function closeModal() { modal.close(); }

  // Ignore pointer releases outside when a selection started inside the panel.
  let outsideModal=false;
  modal.addEventListener('pointerdown',e=>{outsideModal=e.target===modal;});
  modal.addEventListener('click',e=>{
    if(outsideModal&&e.target===modal)closeModal();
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
      <p id="confirm-detail">${esc(detail)}</p>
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
