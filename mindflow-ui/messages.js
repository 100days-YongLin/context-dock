  function extractMessageFiles(raw) {
    const start = raw.lastIndexOf('\n\n【附件文件】\n');
    if (start < 0) return { text: raw, files: [] };
    const files = [];
    for (const line of raw.slice(start).trim().split('\n').slice(1)) {
      const match = line.match(/^- \[附件 (\d+): ([^\]\n]+)\] (\/.+)$/);
      if (!match || Number(match[1]) !== files.length + 1) return { text: raw, files: [] };
      files.push({ name: match[2], path: match[3] });
    }
    return { text: raw.slice(0, start), files };
  }
  function extractMessageImages(raw) {
    const { text: withoutFiles, files } = extractMessageFiles(raw);
    const start=withoutFiles.lastIndexOf('\n\n【附图】\n');
    if (start<0) return {text:withoutFiles,images:[],files};
    const images=[];
    for (const line of withoutFiles.slice(start).trim().split('\n').slice(1)) {
      const match=line.match(/^- \[附图 (\d+): ([^\]\n]+)\] (\/.+)$/);
      if (!match || Number(match[1])!==images.length+1) return {text:withoutFiles,images:[],files};
      images.push({name:match[2],path:match[3]});
    }
    return {text:withoutFiles.slice(0,start),images,files};
  }
  function unpackPrompt(raw) {
    const {text}=extractMessageImages(raw);
    const followUp = text.match(/^【当前节点团队拓扑】\n[\s\S]*?\n\n【(?:当前节点指令|用户指令)】\n([\s\S]*)$/);
    if ((followUp?.[1] ?? text).startsWith('【MindFlow停止指令】')) return '⏹ 已请求停止当前对话';
    if (followUp) return followUp[1];
    const match = text.match(/^(?:【(?:上游\/前序节点接力背景|本节点挂载的输入上下文|当前节点团队拓扑)】\n[\s\S]*?\n)?【当前节点任务：[^\n]+】\n([\s\S]+)\n\n（注：(?:(?:若上下文较多)?可调用 context_dock MCP 的 get_active_context；完成后请调用 record_task_output 归档核心结论与产出文件。|若本地挂载了 context_dock MCP 可调用 get_active_context；完成后可调用 record_task_output 归档结论与产出文件。)(?:节点标识：[^\r\n）]+。)?）$/);
    return match ? extractMessageImages(match[1]).text : text;
  }

  function isChildQuestionNotice(entry,owner) {
    if (entry?.role!=='user' || (entry.kind && entry.kind!=='message') || entry.answerQuestion ||
        entry.images?.length || entry.files?.length) return false;
    const raw=String(entry.text || entry.content || entry.summary || '');
    const heading='【MindFlow 直属子代理待确认】';
    if (!raw.includes(heading)) return false;
    const text=raw.trim().replace(/\r\n/g,'\n');
    const {images,files}=extractMessageImages(text);
    if (images.length || files.length) return false;
    const body=unpackPrompt(text);
    return body.startsWith(heading) && matchesChildQuestionEnvelope(body.slice(heading.length),owner);
  }

  // question-relay sends either a compact approval or a five-line question notice.
  // Match the complete routing envelope, not a permission title or changing policy prose.
  function matchesChildQuestionEnvelope(body,owner) {
    const lines=body.split('\n');
    const valid=id=>typeof id==='string' && id.length<=256 && !!id.trim();
    try {
      let args,childId,childSession;
      if (lines.length===1) {
        args=/^[^{}？?。]+待审批。[^{}]*\bdispatch_to_child_agent\s+(\{.*\})$/.exec(body)?.[1];
      } else {
        if (lines.length!==5 || !lines[0] || !lines[1].startsWith('来源 ') || !lines[3]) return false;
        const call=lines[4], start=call.indexOf('{'), end=call.lastIndexOf('}');
        if (start<0 || end<=start || !/\bcontext_dock\b.*\bdispatch_to_child_agent\b/.test(call.slice(0,start))) return false;
        const suffix=call.slice(end+1);
        if (!suffix.includes('prompt') || !/\bread_child_agent\b[^。]*。$/.test(suffix)) return false;
        const source=JSON.parse(lines[1].slice(3)), questions=JSON.parse(lines[2]);
        childId=source.nodeId;
        childSession=source.sessionId;
        if (!valid(childId) || !valid(source.sessionId) || !Array.isArray(questions) || !questions.length ||
            !questions.every(q=>typeof q.题干==='string' && ['单选','多选','自由回答'].includes(q.类型) && Array.isArray(q.选项))) return false;
        args=call.slice(start,end+1);
      }
      if (!args) return false;
      const {nodeId,parentSessionId,role,questionId}=JSON.parse(args);
      return valid(nodeId) && valid(parentSessionId) && valid(role) && role!==nodeId && childSession!==parentSessionId &&
        (!owner?.id || owner.id===nodeId) && (!owner?.orcaSessionId || owner.orcaSessionId===parentSessionId) &&
        (!childId || role===childId) &&
        typeof questionId==='string' && /^[a-f0-9]{32}$/.test(questionId) &&
        args===JSON.stringify({nodeId,parentSessionId,role,questionId});
    } catch { return false; }
  }

  const markdown = globalThis.markdownit({html:false, breaks:true, linkify:true});
  // Untrusted chat replies cannot start resource requests or invoke local protocols.
  function classifyChatLink(rawTarget) {
    if (!rawTarget || /[\x00-\x1f\\]/.test(rawTarget)) return null;
    if (/^https?:\/\/\S+$/i.test(rawTarget)) return {kind:'external',url:rawTarget};
    // file: URLs must have a local absolute path, never a network authority.
    const fileUrl=/^file:\/\/\/(?!\/)/i.test(rawTarget);
    let path;
    try {
      path=decodeURIComponent(fileUrl?rawTarget.slice(7).split(/[?#]/)[0]:rawTarget);
    } catch { return null; }
    if (/[\x00-\x1f\\]|^\/\/|:\/\//.test(path)) return null;
    const filePath=path.replace(/(?:#L\d+(?:-L?\d+)?|:\d+(?::\d+)?)$/i,'');
    if (!/^(?:\/(?!\/).+|~\/.+|\.\.?\/.+|[\w\u4e00-\u9fa5][\w.\u4e00-\u9fa5-]*\/.*|[\w.\u4e00-\u9fa5-]+\.[a-z0-9]{1,10})$/i.test(filePath)) return null;
    return {kind:'file',filePath,rawTarget,path};
  }

  function chatLinkOpen(href) {
    const link=classifyChatLink(href);
    if (!link) return '<a>';
    if (link.kind==='external') return '<a class="md-link" target="_blank" rel="noopener noreferrer" href="'+esc(link.url)+'">';
    return '<a href="#open-file" class="md-link md-file-link" data-file-link="'+esc(link.filePath)+
      '" data-raw-target="'+esc(link.rawTarget)+'" title="点击打开：'+esc(link.rawTarget)+'">';
  }

  markdown.validateLink = url => classifyChatLink(url)!==null;
  const rules = markdown.renderer.rules;
  rules.link_open = (tokens,i) => chatLinkOpen(tokens[i].attrGet('href'));
  rules.image = (tokens,i) => {
    const src=tokens[i].attrGet('src');
    return chatLinkOpen(src)+esc(tokens[i].content || (classifyChatLink(src)?.kind==='file'?'查看文件':'查看图片'))+'</a>';
  };
  rules.table_open = () => '<div class="md-table"><table>';
  rules.table_close = () => '</table></div>';
  rules.fence = rules.code_block = (tokens,i) => {
    const token = tokens[i];
    const lang = (token.info || '').trim().split(/\s+/)[0];
    return '<div class="code-block"><div>'+esc(lang)+
      '<button class="mini-tool" data-chat="code">复制代码</button></div><pre><code>'+
      esc(token.content.replace(/\n$/,''))+'</code></pre></div>';
  };
  const markdownCache = new Map();
  function formatMessageBodyHtml(text) {
    if (markdownCache.has(text)) return markdownCache.get(text);
    const html=markdown.render(text);
    if (html.length<32000 && text.length<32000) {
      markdownCache.set(text,html);
      if (markdownCache.size>128) markdownCache.delete(markdownCache.keys().next().value);
    }
    return html;
  }

  function updateTranscript(box,fullHtml,newScope) {
    const detailKey=d=>d.dataset.chatRow || d.textContent;
    const opened=new Set(box.lastHtml==null ? [] : [...box.querySelectorAll('details[open]')].map(detailKey));
    // Replacing a tall image with a skeleton can clamp the scroll position.
    const previewKey=el=>JSON.stringify([el.dataset.viewId,el.dataset.preview,el.dataset.idx,el.dataset.name]);
    const previews=new Map();
    if (!newScope && box.lastHtml!=null) for (const el of box.querySelectorAll('[data-preview]')) {
      if (el._imgItem || el.classList.contains('is-error')) previews.set(previewKey(el),el);
    }
    if (newScope || box.lastHtml==null) box.innerHTML=fullHtml;
    else patchTranscript(box,fullHtml);
    if (previews.size) for (const el of box.querySelectorAll('[data-preview]')) {
      const image=previews.get(previewKey(el));
      if (image && !image.isConnected) el.replaceWith(image);
    }
    for (const d of box.querySelectorAll('details')) {
      if (d.classList.contains('image-views')) {
        d.ontoggle=()=>{ if (d.open && d.isConnected) void loadPreviews(box,d); };
      }
      if (!d.open && opened.has(detailKey(d))) d.open=true;
    }
    prunePreviews(box);
    void loadPreviews(box);
  }

  // Reconcile by journal ordinal within one stream. Never detach an unchanged
  // paragraph: doing so discards native selections and nested scroll positions.
  function patchTranscript(box,html) {
    const template=document.createElement('template');
    template.innerHTML=html;
    const rows=[...template.content.children];
    const keyed=new Map([...box.children].filter(el=>el.dataset.chatRow).map(el=>[el.dataset.chatRow,el]));
    const keep=new Set();
    for (const [i,row] of rows.entries()) {
      const old=keyed.get(row.dataset.chatRow);
      if (!old || old.tagName!==row.tagName) continue;
      keyed.delete(row.dataset.chatRow);
      // Loading earlier history shifts copy/reuse indices without changing text.
      if (row.hasAttribute('data-index') && row.dataset.index!==old.dataset.index) old.dataset.index=row.dataset.index;
      if (old.open) row.open=true;
      if (old.isEqualNode(row)) {
        rows[i]=old;
        keep.add(old);
      }
    }
    const restore=bookmarkChatSelection(box,keep);
    for (const el of [...box.childNodes]) if (!keep.has(el)) el.remove();
    let cursor=box.firstChild;
    for (const row of rows) {
      if (row===cursor) cursor=cursor.nextSibling;
      else box.insertBefore(row,cursor);
    }
    restore?.();
  }

  function hasChatSelection(box) {
    const selection=window.getSelection();
    return selection && !selection.isCollapsed && box.contains(selection.anchorNode);
  }

  // A streaming reply can change its own markup (e.g. Markdown closes a span).
  // Recover endpoints only within the same rows and only for identical text.
  function bookmarkChatSelection(box,keep) {
    if (!hasChatSelection(box)) return;
    const selection=window.getSelection(), range=selection.getRangeAt(0);
    const rowOf=node=>(node.nodeType===1?node:node.parentElement)?.closest('[data-chat-row]');
    if (keep.has(rowOf(range.startContainer)) && keep.has(rowOf(range.endContainer))) return;
    const locate=(node,offset,trim=0)=>{
      const row=rowOf(node);
      if (!row || row.parentElement!==box) return;
      if (keep.has(row)) return ()=>[node,offset];
      const prefix=document.createRange();
      prefix.selectNodeContents(row);
      prefix.setEnd(node,offset);
      let left=prefix.toString().length-trim;
      return ()=>{
        const replacement=box.querySelector('[data-chat-row="'+CSS.escape(row.dataset.chatRow)+'"]');
        if (!replacement) return;
        const walker=document.createTreeWalker(replacement,NodeFilter.SHOW_TEXT);
        for (let part; (part=walker.nextNode()); left-=part.length) {
          if (left<=part.length) return [part,left];
        }
      };
    };
    // Markdown inserts a trailing newline after a paragraph. A selection of
    // the whole block should not absorb the next character during streaming.
    const raw=range.toString(), text=raw.replace(/\n+$/,'');
    if (!text) return;
    const start=locate(range.startContainer,range.startOffset);
    const end=locate(range.endContainer,range.endOffset,raw.length-text.length);
    if (!start || !end) return;
    const backwards=selection.anchorNode===range.endContainer && selection.anchorOffset===range.endOffset;
    return ()=>{
      const a=start(), b=end();
      if (!a || !b) return;
      const check=document.createRange();
      check.setStart(...a);
      check.setEnd(...b);
      if (check.toString()===text) selection.setBaseAndExtent(...(backwards?b:a),...(backwards?a:b));
    };
  }
