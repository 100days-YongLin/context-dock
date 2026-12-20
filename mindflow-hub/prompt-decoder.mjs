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

export { unpackPrompt }
