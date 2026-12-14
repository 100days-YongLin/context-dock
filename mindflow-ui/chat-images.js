  const imageDrafts=new Map(),imagePreviewCache=new Map(),wsFileCache=new Map();
  const compose=document.querySelector('.compose');
  const imagePicker=byId('chat-image-input');
  const imageTray=byId('compose-images');
  const atPopover=byId('at-file-popover');
  const imageTypes=['image/png','image/jpeg','image/webp','image/gif'];
  const pendingImages=key=>imageDrafts.get(key) || [];

  function formatFileSize(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1).replace(/\.0$/, '') + ' KB';
    return (n / (1024 * 1024)).toFixed(1) + ' MB';
  }

  function sniffBase64ImageMime(b64) {
    try {
      const bin = atob(String(b64 || '').slice(0, 24));
      if (bin.startsWith('\x89PNG\r\n\x1a\n')) return 'image/png';
      if (bin.startsWith('\xff\xd8\xff')) return 'image/jpeg';
      if (/^GIF8[79]a/.test(bin)) return 'image/gif';
      if (bin.startsWith('RIFF') && bin.slice(8, 12) === 'WEBP') return 'image/webp';
    } catch {}
    return '';
  }

  function normalizeAttachmentDataUrl(item, rawDataUrl) {
    const m = /^data:([^;,]*);base64,(.*)$/.exec(String(rawDataUrl || ''));
    if (!m) return rawDataUrl;
    const b64 = m[2];
    const sniffed = item.size <= 5 * 1024 * 1024 ? sniffBase64ImageMime(b64) : '';
    if (sniffed) {
      item.isImage = true;
      item.mimeType = sniffed;
      return `data:${sniffed};base64,${b64}`;
    }
    item.isImage = false;
    const safeMime = m[1] || item.mimeType || 'application/octet-stream';
    item.mimeType = safeMime;
    return `data:${safeMime};base64,${b64}`;
  }

  function magnifyImage(dataUrl,name) {
    openModal(`<div class="picker-head"><strong>${esc(name)}</strong><button class="mini-tool" data-action="close-modal">${ICONS.close}</button></div><img class="image-large" alt="">`);
    byId('modal-panel').querySelector('img').src=dataUrl;
  }

  function renderImages(key) {
    if (key!==composer.dataset.images) return;
    const items=pendingImages(key);
    updateSendAvailability();
    imageTray.hidden=!items.length;
    imageTray.replaceChildren();
    for (const item of items) {
      const card=document.createElement('span');
      if (item.isImage) {
        card.className='att-img-wrap';
        card.innerHTML=`<button type="button" class="image-thumb" aria-label="预览 ${esc(item.name)}" disabled>${ICONS.spinner}</button>
          <button type="button" class="image-remove" aria-label="移除 ${esc(item.name)}">${ICONS.close}</button>`;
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
      } else {
        card.className='att-file-chip';
        card.innerHTML=`${item.dataUrl ? ICONS.file : ICONS.spinner}<span class="att-file-name" title="${esc(item.name)}">${esc(item.name)}</span><small>${esc(formatFileSize(item.size))}</small><button type="button" class="att-file-rm" aria-label="移除 ${esc(item.name)}">${ICONS.close}</button>`;
        card.querySelector('.att-file-rm').onclick=()=>{
          removeImage(key,item);
          composer.focus();
        };
      }
      imageTray.append(card);
    }
  }

  function removeImage(key,item) {
    const remaining=pendingImages(key).filter(x=>x!==item);
    if (remaining.length) imageDrafts.set(key,remaining);
    else imageDrafts.delete(key);
    renderImages(key);
  }

  function checkAttachmentLimits(existing, incoming) {
    const nextAll = [...existing, ...incoming];
    const nextImgs = nextAll.filter(x => x.isImage);
    const nextFiles = nextAll.filter(x => !x.isImage);
    if (nextImgs.length > 4) { showToast('每条消息最多添加 4 张图片'); return false; }
    if (nextFiles.length > 8) { showToast('每条消息最多添加 8 个文件'); return false; }
    if (incoming.some(f => f.isImage && f.size > 5 * 1024 * 1024)) { showToast('单张预览图片不能超过 5MB'); return false; }
    if (incoming.some(f => !f.isImage && f.size > 15 * 1024 * 1024)) { showToast('单个附件文件不能超过 15MB'); return false; }
    if (nextImgs.reduce((s, x) => s + (x.size || 0), 0) > 8 * 1024 * 1024) { showToast('图片总大小不能超过 8MB'); return false; }
    if (nextFiles.reduce((s, x) => s + (x.size || 0), 0) > 24 * 1024 * 1024) { showToast('附件文件总大小不能超过 24MB'); return false; }
    return true;
  }

  function addImages(files) {
    const key=composer.dataset.images;
    if (!key || compose.hidden || !files?.length) return;
    const staged = files.map(file => {
      const looksImg = imageTypes.includes(file.type) || (!file.type && /\.(png|jpe?g|webp|gif)$/i.test(file.name || '') && file.size <= 5 * 1024 * 1024);
      return { rawFile: file, name: file.name || 'attachment', size: file.size || 0, mimeType: file.type || 'application/octet-stream', isImage: looksImg };
    });
    if (!checkAttachmentLimits(pendingImages(key), staged)) return;
    for (const s of staged) {
      const item={name:s.name,size:s.size,mimeType:s.mimeType,isImage:s.isImage};
      imageDrafts.set(key,[...pendingImages(key),item]);
      const reader=new FileReader();
      reader.onload=()=>{
        item.dataUrl=normalizeAttachmentDataUrl(item, reader.result);
        renderImages(key);
      };
      reader.onerror=()=>{removeImage(key,item);showToast('文件读取失败，请重新选择');};
      reader.readAsDataURL(s.rawFile);
    }
    renderImages(key);
  }

  function addPreloadedAttachments(items) {
    const key = composer.dataset.images;
    if (!key || compose.hidden || !Array.isArray(items) || !items.length) return;
    const normalized = items.map(x => {
      const entry = {
        name: x.name || 'clipboard-file',
        size: Number(x.size) || 0,
        mimeType: x.mimeType || 'application/octet-stream',
        isImage: Boolean(x.isImage || imageTypes.includes(x.mimeType))
      };
      entry.dataUrl = normalizeAttachmentDataUrl(entry, x.dataUrl);
      return entry;
    });
    if (!checkAttachmentLimits(pendingImages(key), normalized)) return;
    imageDrafts.set(key, [...pendingImages(key), ...normalized]);
    renderImages(key);
  }

  byId('add-chat-image').innerHTML=ICONS.paperclip || ICONS.image;
  byId('add-chat-image').onclick=()=>imagePicker.click();
  imagePicker.onchange=()=>{addImages([...imagePicker.files]);imagePicker.value='';};

  compose.addEventListener('paste',ev=>{
    const data=ev.clipboardData;
    if (!data) return;
    let files=[...data.items || []].filter(i=>i.kind==='file').map(i=>i.getAsFile()).filter(Boolean);
    if (!files.length) files=[...data.files || []];
    const rawPlain=data.getData('text/plain');
    const text=rawPlain.trim();
    if (files.length) {
      const onlyFilenames = !text || text.split(/\r?\n/).every(line =>
        files.some(f => f.name === line.trim()) ||
        (/^[^\n\/\\]+\.[a-z0-9]{1,12}$/i.test(line.trim()) && files.length > 0)
      );
      if (onlyFilenames) ev.preventDefault();
      addImages(files);
      return;
    }
    const types = [...(data.types || [])];
    const looksLikeNativeFileCopy =
      !rawPlain ||
      types.includes('Files') ||
      types.includes('text/uri-list') ||
      (text.length > 0 && text.length <= 400 && text.split(/\r?\n/).every(line => /^[^\r\n\/\\]{1,200}\.[a-z0-9]{1,12}$/i.test(line.trim())));
    if (!looksLikeNativeFileCopy) return;
    ev.preventDefault();
    const page = activePage();
    const node = page?.nodes?.find(n => n.id === ui.inspectorNodeId);
    void (async () => {
      try {
        const res = await callHub('clipboard.readFiles', {
          hintText: rawPlain,
          host: node?.sessionHost || node?.host || page?.projectHost || ''
        });
        if (res?.files?.length) {
          addPreloadedAttachments(res.files);
          return;
        }
      } catch {}
      if (rawPlain) {
        const start = composer.selectionStart ?? composer.value.length;
        const end = composer.selectionEnd ?? composer.value.length;
        composer.setRangeText(rawPlain, start, end, 'end');
        composer.dispatchEvent(new Event('input'));
      }
    })();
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

  /* ================= @ 引用工作区文件与资料联想菜单 ================= */
  let atState = { open: false, startIdx: -1, endIdx: -1, items: [], activeIdx: 0 };

  function closeAtPopover() {
    atState.open = false;
    if (atPopover) {
      atPopover.hidden = true;
      atPopover.innerHTML = '';
    }
  }

  async function loadWorkspaceFilesForNode(page, node) {
    const host = node?.sessionHost || node?.host || page?.projectHost || 'local';
    const workDir = node?.workDir || page?.workDir || '';
    if (!workDir) return [];
    const cacheKey = `${host}::${workDir}`;
    const hit = wsFileCache.get(cacheKey);
    if (hit && Date.now() - hit.at < 30000) return hit.files;
    try {
      const res = await callHub('mindflow.listWorkspaceFiles', { host, workDir });
      const list = Array.isArray(res?.files) ? res.files : [];
      wsFileCache.set(cacheKey, { at: Date.now(), files: list });
      return list;
    } catch {
      return [];
    }
  }

  function applyAtCandidate(idx) {
    const item = atState.items[idx];
    if (!item) return;
    const insertText = item.kind === 'shelf' ? `@[${item.label}] ` : `@${item.path} `;
    composer.setRangeText(insertText, atState.startIdx, atState.endIdx, 'end');
    if (item.kind === 'shelf' && item.shelfItem) {
      const page = activePage();
      const node = page?.nodes?.find(n => n.id === ui.inspectorNodeId);
      if (node) void quickMountShelfItem(item.shelfItem, node);
    }
    closeAtPopover();
    composer.focus();
    composer.dispatchEvent(new Event('input'));
  }

  function renderAtPopover() {
    if (!atPopover || !atState.open || !atState.items.length) {
      closeAtPopover();
      return;
    }
    atPopover.hidden = false;
    atPopover.innerHTML = atState.items.map((it, idx) => `
      <button type="button" class="at-item ${idx === atState.activeIdx ? 'active' : ''}" data-at-idx="${idx}">
        ${it.kind === 'shelf' ? ICONS.wiki : ICONS.file}
        <span class="at-item-path">${esc(it.label)}</span>
        <small>${esc(it.sub || '')}</small>
      </button>
    `).join('');
  }

  atPopover?.addEventListener('mousedown', (ev) => {
    const btn = ev.target.closest('[data-at-idx]');
    if (!btn) return;
    ev.preventDefault();
    applyAtCandidate(Number(btn.dataset.atIdx));
  });

  composer.addEventListener('input', () => {
    const pos = composer.selectionStart ?? 0;
    const before = composer.value.slice(0, pos);
    const m = /(?:^|[\s(])@([^\s@]{0,80})$/.exec(before);
    if (!m) {
      if (atState.open) closeAtPopover();
      return;
    }
    const query = m[1].toLowerCase();
    const atStart = pos - m[1].length - 1;
    const page = activePage();
    const node = page?.nodes?.find(n => n.id === ui.inspectorNodeId);
    void (async () => {
      const files = await loadWorkspaceFilesForNode(page, node);
      if ((composer.selectionStart ?? 0) !== pos) return;
      const fileHits = files
        .filter(f => !query || f.toLowerCase().includes(query))
        .slice(0, 7)
        .map(f => ({ kind: 'file', path: f, label: f, sub: '工作区文件' }));
      const shelfHits = (ui.snap?.shelf || [])
        .filter(s => !query || String(s.title || '').toLowerCase().includes(query))
        .slice(0, 3)
        .map(s => ({ kind: 'shelf', label: s.title, sub: '上下文资料', shelfItem: s }));
      const merged = [...fileHits, ...shelfHits].slice(0, 8);
      if (!merged.length) {
        closeAtPopover();
        return;
      }
      atState = { open: true, startIdx: atStart, endIdx: pos, items: merged, activeIdx: 0 };
      renderAtPopover();
    })();
  });

  composer.addEventListener('blur', () => {
    setTimeout(() => { if (atState.open) closeAtPopover(); }, 150);
  });

  function fileAttachmentMarkup(files = []) {
    if (!files.length) return '';
    return `<div class="msg-files">${files.map(f => `<span class="att-file-chip msg-chip" title="${esc(f.path)}">${ICONS.file}<span class="att-file-name">${esc(f.name || f.path.split('/').pop())}</span></span>`).join('')}</div>`;
  }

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
