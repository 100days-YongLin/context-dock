  // Parse only, never render. Linkification would turn filenames such as notes.md
  // into websites. Keep original targets for the chat opener and its access checks.
  const deliveryParser=globalThis.markdownit({html:false,linkify:false});
  deliveryParser.normalizeLink=value=>value;
  const deliveryExtensions=new Set((
    'pdf doc docx odt rtf pages md markdown txt epub html htm tex bib '+
    'xls xlsx xlsm ods csv tsv numbers ppt pptx odp key '+
    'png jpg jpeg gif webp svg bmp tiff tif avif heic psd ico '+
    'mp3 wav flac m4a aac ogg mp4 m4v mov webm avi mkv '+
    'zip tar gz tgz bz2 xz rar 7z '+
    'py ipynb js mjs cjs ts tsx jsx vue svelte css scss java kt swift go rs c h cpp hpp cs rb php sql sh r m json yaml yml xml'
  ).split(' '));
  const deliveryCue=/交付|在线(?:演示|预览)|查看(?:报告|成品|成果|最终|演示|文档)|成品|成果|产出|最终|定稿|审阅版|修订版|下载|已(?:为你)?(?:完成|更新|创建|发布|部署|上传|修改)|生成|导出|保存(?:到|为|在)|写入|输出|制作完成|\b(?:deliverables?|download|exported|generated|created|saved|published|final|outputs?)\b/i;
  const deliveryNoise=/归档记录|供查阅|参考|参见|相关链接|资料来源|对照原稿|依赖|另见|文献链接|引用|来源|原文|原始|输入|上游|过程|日志|缓存|临时|中间产物|调试|历史|旧版|上一轮|上轮|旧稿|原稿|示例|未(?:能|完成|生成|交付)|失败|即将|准备|计划生成|正在|稍后|将会|待生成|尚未|请勿|不(?:是|作为)交付|\b(?:sources?|references?|inputs?|logs?|cache|draft|example|failed)\b/i;

  const unsafeDeliveryText=/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069<>]/;
  function internalDeliveryPath(path) {
    return /(?:^|\/)(?:result\.md|brief\.md|run\.json|package-lock\.json|[^/]+\.log)$/i.test(path) ||
      /(?:^|\/)(?:\.[^./][^/]*|node_modules|__pycache__|logs?|caches?|agent-session-attachments)(?:\/|$)/i.test(path);
  }

  function deliveryFile(path) {
    const title=path.split('/').pop();
    const ext=title.split('.').pop().toLowerCase();
    if (!title.includes('.') || !deliveryExtensions.has(ext) || internalDeliveryPath(path)) return;
    return {title,type:ext==='tex'?'TeX':ext.toUpperCase()};
  }

  // Only prose, links, inline paths and images are candidates. Markdown-it
  // keeps quoted material, code blocks and link destinations separate.
  function scanDeliveryText(text,visit) {
    let section='',intro='',quoted=0,heading=false;
    for (const token of deliveryParser.parse(text,{})) {
      if (token.type==='blockquote_open') quoted++;
      if (token.type==='blockquote_close') quoted--;
      if (quoted) continue;
      if (token.type==='heading_open') { heading=true; intro=''; section=''; }
      if (token.type==='heading_close') heading=false;
      if (token.type!=='inline') continue;
      let parts=[''],candidates=[],label='',href=null;
      function mark(target,name='',linked=false) {
        candidates.push({target,name,linked});
        parts.push('');
      }
      function endLine() {
        const summary=parts.join(' ').trim();
        const standalone=!summary.replace(/[\s，。！、,.;:：]/g,'');
        let scope=intro || section;
        for (const [i,{target,name,linked}] of candidates.entries()) {
          const before=parts[i].split(/[。；;，,！、]/).at(-1);
          const after=parts[i+1].split(/[。；;，,！、]/,1)[0];
          if (deliveryNoise.test(before) || deliveryCue.test(before)) scope=before;
          if (deliveryNoise.test(before+' '+name+' '+after) || deliveryNoise.test(scope)) continue;
          const explicit=deliveryCue.test(name) || deliveryCue.test(scope) || deliveryCue.test(after);
          if (explicit || (linked && standalone)) visit(target,name,explicit,linked);
        }
        if (heading) section=summary;
        if (!candidates.length && summary) intro=summary.length<90 && /[:：]$/.test(summary)?summary:'';
        parts=[''];
        candidates=[];
      }
      for (const part of token.children) {
        if (part.type==='link_open') { href=part.attrGet('href'); label=''; }
        else if (part.type==='link_close') { mark(href,label,true); href=null; }
        else if (href!==null) label+=part.content;
        else if (part.type==='image') mark(part.attrGet('src'),part.content,true);
        else if (part.type==='code_inline') mark(part.content.trim());
        else if (part.type==='softbreak' || part.type==='hardbreak') endLine();
        else if (part.type==='text') {
          const pattern=/(?:^|[\s：:、，,（「])((?:https?:\/\/|file:\/\/\/)[^\s，。；、）」<>]+|(?:~?\/|\.\.?\/)?[\w\p{L}./-]+\.[a-z0-9]{1,10})(?=$|[\s，。；、）」（,;.!])/giu;
          let last=0;
          for (const match of part.content.matchAll(pattern)) {
            parts[parts.length-1]+=part.content.slice(last,match.index);
            mark(match[1]);
            last=match.index+match[0].length;
          }
          parts[parts.length-1]+=part.content.slice(last);
        }
      }
      endLine();
    }
  }

  function deliveryWebsite(target,label='') {
    let url,path;
    try {
      url=new URL(target);
      path=decodeURIComponent(url.pathname);
    } catch { return; }
    if (url.username || url.password || !url.hostname || unsafeDeliveryText.test(path) || internalDeliveryPath(path)) return;
    const title=label.trim() || url.hostname;
    const type=deliveryFile(path)?.type || (/\/(?:docx?|wiki|sheets?|document|spreadsheets|presentation)\//i.test(url.pathname)?'云文档':'网页');
    return {key:url.href,title,type,kind:'url'};
  }

  function collectTurnDeliverables({entries,node={},page={},cursor}={}) {
    if (!Array.isArray(entries) || node.hasPendingQuestion || (node.liveState && node.liveState!=='done')) return [];
    const start=entries.findLastIndex(e=>e?.role==='user' && !isChildQuestionNotice(e,node));
    // journalPage keeps completed tools at the tail. A cursor proves the
    // latest page was truncated; without it a missing user boundary is unsafe.
    let end=entries.length-1;
    while (isChildQuestionNotice(entries[end],node) || (entries[end]?.kind==='tool' && entries[end].state!=='running')) end--;
    const reply=entries[end];
    if (start<0 && (!Number.isSafeInteger(cursor?.before) || node.liveState!=='done')) return [];
    if (end<=start || reply?.role!=='assistant' || (reply.kind && reply.kind!=='message')) return [];
    const user=entries[start] || {},workDir=node.workDir || page.workDir || '';
    const key=path=>outputPathKey(!workDir || /^(?:\/|~\/)/.test(path)?path:workDir+'/'+path);
    const attached=extractMessageImages(typeof user.text==='string'?user.text:'');
    const inputs=new Set();
    for (const file of [...attached.files,...attached.images,...(user.images || []),...(user.files || []),...(node.inputs || [])]) {
      const path=file?.path || file?.filePath;
      if (typeof path==='string') inputs.add(key(classifyChatLink(path)?.filePath || path));
    }
    // Outputs span the whole session. Resolve only a unique filename actually
    // named in this answer; summaries and neighboring files are not evidence.
    const recorded=new Map();
    for (const output of node.outputs || []) {
      if (typeof output?.filePath!=='string') continue;
      const link=classifyChatLink(output.filePath);
      if (link?.kind!=='file' || unsafeDeliveryText.test(link.path)) continue;
      const name=link.filePath.split('/').pop();
      if (!recorded.has(name)) recorded.set(name,new Map());
      recorded.get(name).set(key(link.filePath),output.filePath);
    }
    const items=new Map();
    function add(target,label,explicit,linked=true) {
      if (typeof target!=='string' || (!explicit && start<0)) return;
      let link=classifyChatLink(target);
      if (!link || unsafeDeliveryText.test(link.path || target) || unsafeDeliveryText.test(label)) return;
      if (link.kind==='external') {
        if (!explicit) return;
        const web=deliveryWebsite(target,label);
        if (web && !items.has(web.key)) items.set(web.key,{kind:'url',target,title:web.title,type:web.type,ordinal:reply.ordinal});
        return;
      }
      if (!linked && !link.filePath.includes('/') && recorded.has(link.filePath)) {
        const matches=recorded.get(link.filePath);
        if (matches.size!==1) return;
        target=matches.values().next().value;
        link=classifyChatLink(target);
      }
      const info=deliveryFile(link.filePath),id=key(link.filePath);
      if (!info || inputs.has(id) || items.has(id)) return;
      if (!explicit && label!==info.title && !/^(?:PDF|DOCX?|XLSX?|PPTX?|TeX|ZIP|PNG|JPE?G|WEBP|MP[34])$/.test(info.type)) return;
      items.set(id,{kind:'file',target,...info,ordinal:reply.ordinal});
    }
    if (typeof reply.text==='string') scanDeliveryText(reply.text,add);
    for (const file of [...(reply.files || []),...(reply.images || [])]) add(file?.path || file?.filePath,'',true);
    return [...items.values()];
  }

  // Deduplicate within a task only. The same path on two workers can refer to
  // entirely different files. Archives describe paths, not immutable versions.
  function taskDeliveries(page,node,current) {
    const result=new Map(),dir=node.workDir || page.workDir;
    const resolve=path=>outputPathKey(!dir || /^(?:\/|~\/)/.test(path)?path:dir+'/'+path);
    const inputs=new Set();
    for (const input of node.inputs || []) {
      const path=input?.filePath || input?.path || input?.url;
      if (typeof path!=='string') continue;
      const link=classifyChatLink(path);
      if (link?.kind==='file') inputs.add(resolve(link.filePath));
      if (link?.kind==='external') inputs.add(deliveryWebsite(path)?.key);
    }
    function add(item,history) {
      if (typeof item.target!=='string' || unsafeDeliveryText.test(item.target)) return;
      const link=classifyChatLink(item.target);
      if (!link) return;
      let key,info;
      if (link.kind==='external') {
        info=deliveryWebsite(link.url);
        if (!info) return;
        key=info.key;
      } else {
        if (unsafeDeliveryText.test(link.path) || internalDeliveryPath(link.filePath)) return;
        key=resolve(link.filePath);
        info={kind:'file',...deliveryFile(link.filePath)};
        if (!info.title) return;
      }
      if (!inputs.has(key) && !result.has(key)) result.set(key,{...info,...item,key,history,link});
    }
    for (const file of current) add(file,false);
    for (const output of cleanNodeOutputs(node.outputs)) add({target:output.filePath || output.url},true);
    return [...result.values()];
  }
