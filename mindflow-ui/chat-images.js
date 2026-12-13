  const imageDrafts=new Map(),imagePreviewCache=new Map();
  const compose=document.querySelector('.compose');
  const imagePicker=byId('chat-image-input');
  const imageTray=byId('compose-images');
  const imageTypes=imagePicker.accept.split(',');
  const pendingImages=key=>imageDrafts.get(key) || [];

  function magnifyImage(dataUrl,name) {
    openModal(`<div class="picker-head"><strong>${esc(name)}</strong><button class="mini-tool" data-action="close-modal">${ICONS.close}</button></div><img class="image-large" alt="">`);
    byId('modal-panel').querySelector('img').src=dataUrl;
  }
  function renderImages(key) {
    if (key!==composer.dataset.images) return;
    const images=pendingImages(key);
    updateSendAvailability();
    imageTray.hidden=!images.length;
    imageTray.replaceChildren();
    for (const item of images) {
      const card=document.createElement('span');
      card.innerHTML=`<button class="image-thumb" aria-label="预览 ${esc(item.name)}" disabled>${ICONS.spinner}</button>
        <button class="image-remove" aria-label="移除 ${esc(item.name)}">${ICONS.close}</button>`;
      const thumb=card.firstElementChild;
      if (item.dataUrl) {
        const img=new Image();
        img.src=item.dataUrl;
        img.alt=item.name;
        thumb.disabled=false;
        thumb.replaceChildren(img);
        thumb.onclick=()=>magnifyImage(item.dataUrl,item.name);
      }
      card.lastElementChild.onclick=()=>{
        removeImage(key,item);
        composer.focus();
      };
      imageTray.append(card);
    }
  }
  function removeImage(key,item) {
    const remaining=pendingImages(key).filter(x=>x!==item);
    if (remaining.length) imageDrafts.set(key,remaining);
    else imageDrafts.delete(key);
    renderImages(key);
  }
  function addImages(files) {
    const key=composer.dataset.images;
    if (!key || compose.hidden) return;
    const all=[...pendingImages(key),...files];
    if (all.length>4) return showToast('每条消息最多添加 4 张图片');
    if (files.some(f=>!imageTypes.includes(f.type))) return showToast('仅支持 PNG、JPEG、WebP 和 GIF 图片');
    if (files.some(f=>f.size>5*1024*1024)) return showToast('单张图片不能超过 5MB');
    if (all.reduce((sum,x)=>sum+x.size,0)>8*1024*1024) return showToast('图片总大小不能超过 8MB');
    for (const file of files) {
      const item={name:file.name,size:file.size,mimeType:file.type};
      imageDrafts.set(key,[...pendingImages(key),item]);
      const reader=new FileReader();
      reader.onload=()=>{item.dataUrl=reader.result;renderImages(key);};
      reader.onerror=()=>{removeImage(key,item);showToast('图片读取失败，请重新选择');};
      reader.readAsDataURL(file);
    }
    renderImages(key);
  }
  byId('add-chat-image').innerHTML=ICONS.image;
  byId('add-chat-image').onclick=()=>imagePicker.click();
  imagePicker.onchange=()=>{addImages([...imagePicker.files]);imagePicker.value='';};
  compose.addEventListener('paste',ev=>{
    const data=ev.clipboardData;
    if (!data) return;
    let files=[...data.items || []].filter(i=>i.kind==='file' && imageTypes.includes(i.type)).map(i=>i.getAsFile()).filter(Boolean);
    if (!files.length) files=[...data.files || []].filter(f=>imageTypes.includes(f.type));
    if (!files.length) return;
    const text=data.getData('text/plain').trim();
    if (!text || text.split(/\r?\n/).every(line=>files.some(f=>f.name===line.trim()) || /^[^\n\/\\]+\.(png|jpe?g|gif|webp)$/i.test(line.trim()) && files.some(f=>f.name==='image.png'))) ev.preventDefault();
    addImages(files);
  });
  const fileDrag=ev=>ev.dataTransfer.types.includes('Files') && !ev.dataTransfer.types.includes('application/x-mindflow-ctx');
  compose.addEventListener('dragover',ev=>{
    if (!fileDrag(ev)) return;
    ev.preventDefault();
    compose.classList.add('drop-hover');
  });
  compose.addEventListener('dragleave',ev=>{
    if (!compose.contains(ev.relatedTarget)) compose.classList.remove('drop-hover');
  });
  compose.addEventListener('drop',ev=>{
    compose.classList.remove('drop-hover');
    if (!fileDrag(ev)) return;
    ev.preventDefault();
    addImages([...ev.dataTransfer.files]);
  });

  function imageMarkup(images) {
    return images.map(i=>`<button disabled class="image-thumb" data-preview="${esc(i.path)}">［附图 · ${esc(i.name || i.path.split('/').pop())}］</button>`).join('');
  }
  async function loadPreviews(box) {
    const node=activePage()?.nodes.find(n=>n.id===ui.inspectorNodeId);
    if (!node) return;
    const request={pageId:activePage().id,nodeId:node.id,expectedSessionId:box.stepSid || node.orcaSessionId};
    for (const button of box.querySelectorAll('[data-preview]')) {
      if (!button.isConnected) return;
      const path=button.dataset.preview;
      const key=JSON.stringify([box.dataset.stream,request.expectedSessionId,path]);
      try {
        if (!imagePreviewCache.has(key)) {
          if (imagePreviewCache.size>=12) imagePreviewCache.delete(imagePreviewCache.keys().next().value);
          imagePreviewCache.set(key,callHub('mindflow.readImage',{...request,path}));
        }
        const {dataUrl,name}=await imagePreviewCache.get(key);
        if (!button.isConnected) return;
        if (!/^data:image\/(png|jpeg|webp|gif);base64,/.test(dataUrl)) throw Error();
        const img=new Image();
        img.alt=name;
        img.src=dataUrl;
        await img.decode();
        const follow=box.scrollHeight-box.clientHeight-box.scrollTop<90;
        button.disabled=false;
        button.replaceChildren(img);
        button.onclick=()=>magnifyImage(dataUrl,name);
        if (follow) box.scrollTop=box.scrollHeight;
      } catch {imagePreviewCache.delete(key);}
    }
  }
