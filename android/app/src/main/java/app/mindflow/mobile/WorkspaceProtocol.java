package app.mindflow.mobile;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.UUID;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** Only the phone gateway's projected fields and operations belong here. */
final class WorkspaceProtocol {
    private WorkspaceProtocol() {}

    static String str(JSONObject o, String key) {
        return o != null && o.opt(key) instanceof String ? o.optString(key) : "";
    }

    static JSONArray array(JSONObject o, String key) {
        JSONArray rows = o == null ? null : o.optJSONArray(key);
        return rows == null ? new JSONArray() : rows;
    }

    private static final Pattern IMAGE_ID=Pattern.compile("[0-9a-f]{64}");
    // History reads are independent of the smaller composer upload limits.
    private static final int HISTORY_IMAGES=10;
    static final int IMAGE_BYTES=5*1024*1024;
    private static final String[] IMAGE_TYPES={"image/png","image/jpeg","image/gif","image/webp"};
    static final int IMAGE_REPLY_LIMIT=8*1024*1024;
    static final String IMAGE_ERROR="图片不可用，请刷新对话后重试";

    static boolean validImageId(Object id) {
        return id instanceof String && IMAGE_ID.matcher((String)id).matches();
    }

    private static int count(Object value) {
        if (!(value instanceof Integer || value instanceof Long)) return 0;
        long n=((Number)value).longValue();
        return n>0 && n<=Integer.MAX_VALUE?(int)n:0;
    }

    static int queuedImageCount(JSONObject node) {
        return node==null?0:count(node.opt("queuedImageCount"));
    }

    static int imageCount(JSONObject entry) {
        if (entry==null) return 0;
        return entry.has("imageCount")?count(entry.opt("imageCount")):imageIds(entry).length();
    }

    // A count is useful even if the server withheld some or all handles.
    static JSONArray imageIds(JSONObject entry) {
        JSONArray source=array(entry,"imageIds"), copy=new JSONArray();
        if (source.length()>HISTORY_IMAGES || (entry!=null && entry.has("imageCount")
                && source.length()>count(entry.opt("imageCount")))) return copy;
        for (int i=0;i<source.length();i++) {
            if (!validImageId(source.opt(i))) return new JSONArray();
            copy.put(source.opt(i));
        }
        return copy;
    }

    static JSONObject imageRequest(JSONObject page,JSONObject node,String imageId) {
        if (!validImageId(imageId)) return null;
        JSONObject input=target(page,node);
        try { input.put("imageId",imageId); }
        catch (JSONException invalid) { return null; }
        return checkedImageInput(input);
    }

    private static final Pattern HISTORY_TOKEN=Pattern.compile("[a-zA-Z0-9_-]{16,256}");
    static final String HISTORY_ERROR="无法读取更早消息，请返回并刷新当前对话";
    static boolean historyToken(String token) { return HISTORY_TOKEN.matcher(token).matches(); }

    static boolean canPage(JSONObject node) {
        return direct(node) && !historical(node) && !handoff(node) && !unconfirmed(node)
            && !node.optBoolean("archived") && !str(node,"orcaSessionId").isEmpty()
            && str(node,"planId").isEmpty() && !"offline".equals(node.opt("liveState"));
    }

    static boolean detailRead(JSONObject input) {
        return input!=null && (input.has("imageId") || input.has("historyToken"));
    }

    static JSONObject checkedImageInput(JSONObject input) {
        return input!=null && input.has("imageId")?checkedDetailInput(input):null;
    }

    // Freeze exact bindings before crossing a thread or polling boundary.
    static JSONObject checkedDetailInput(JSONObject input) {
        if (!detailRead(input)) return null;
        JSONObject copy=new JSONObject();
        try {
            for (String field:new String[]{"pageId","nodeId","expectedSessionId"}) {
                String id=str(input,field);
                if (id.isEmpty() || id.length()>256 || !id.equals(id.trim()) || id.indexOf('\0')>=0) return null;
                copy.put(field,id);
            }
            if (input.has("historyToken")) {
                if (!historyToken(str(input,"historyToken"))) return null;
                copy.put("historyToken",input.opt("historyToken"));
            }
            if (input.has("imageId")) {
                if (!validImageId(input.opt("imageId"))) return null;
                copy.put("imageId",input.opt("imageId"));
            }
            return input.length()==copy.length()?copy:null;
        } catch (JSONException invalid) { return null; }
    }

    static JSONObject detailReply(JSONObject input,JSONObject output) {
        if (input.has("imageId")) return imageReply(input,output);
        if (checkedDetailInput(input)==null || output==null || output.optJSONArray("entries")==null
                || !input.opt("expectedSessionId").equals(output.opt("orcaSessionId"))) return null;
        boolean more=output.has("olderToken");
        if (output.length()!=(more?3:2) || more && (!historyToken(str(output,"olderToken"))
                || input.opt("historyToken").equals(output.opt("olderToken")))) return null;
        return output;
    }

    // Called on the transport thread. Never return a partial or legacy chat response.
    static JSONObject imageReply(JSONObject input,JSONObject output) {
        if (checkedImageInput(input)==null || output==null || output.length()!=5
                || !input.opt("pageId").equals(output.opt("pageId"))
                || !input.opt("nodeId").equals(output.opt("nodeId"))
                || !input.opt("expectedSessionId").equals(output.opt("orcaSessionId"))
                || !input.opt("imageId").equals(output.opt("imageId"))) return null;
        return historyMime(str(output,"dataUrl"))==null?null:output;
    }

    // Validate canonical base64 and the declared container without allocating a
    // second multi-MiB copy. Only the decoder thread expands the complete body.
    static String historyMime(String url) {
        for (String mime:IMAGE_TYPES) {
            String prefix="data:"+mime+";base64,";
            if (!url.startsWith(prefix)) continue;
            int start=prefix.length(), n=url.length()-start;
            if (n<8 || n%4!=0 || n>4*((IMAGE_BYTES+2)/3)) return null;
            int pad=url.endsWith("==")?2:url.endsWith("=")?1:0;
            int bytes=n/4*3-pad, end=url.length()-pad;
            if (bytes>IMAGE_BYTES) return null;
            for (int i=start;i<end;i++) {
                char c=url.charAt(i);
                if (!(c>='A' && c<='Z' || c>='a' && c<='z' || c>='0' && c<='9' || c=='+' || c=='/')) return null;
            }
            if (pad>0) {
                int last="ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".indexOf(url.charAt(end-1));
                if ((last & (pad==2?15:3))!=0) return null;
            }
            byte[] header=java.util.Base64.getDecoder().decode(url.substring(start,start+Math.min(24,n)));
            java.nio.ByteBuffer b=java.nio.ByteBuffer.wrap(header);
            boolean matches=switch (mime) {
                case "image/png" -> bytes>=33 && b.getLong()==0x89504e470d0a1a0aL && b.getInt(12)==0x49484452;
                case "image/jpeg" -> bytes>=4 && b.getShort()==(short)0xffd8 && b.get()==(byte)0xff;
                case "image/gif" -> bytes>=13 && b.getInt()==0x47494638 && (header[4]=='7' || header[4]=='9') && header[5]=='a';
                case "image/webp" -> bytes>=16 && b.getInt()==0x52494646 && b.getInt(8)==0x57454250 && switch (b.getInt(12)) {
                    case 0x56503820,0x5650384c,0x56503858 -> true;
                    default -> false;
                };
                default -> false;
            };
            return matches?mime:null;
        }
        return null;
    }

    private static final int MAX_QUEUE_PREVIEWS=20;
    private static final Pattern PREVIEW_SPACING=Pattern.compile("[\\p{C}\\s]+");

    // The gateway may omit private items. A preview is never a queue position.
    static List<String> queuePreviews(JSONObject node,int count) {
        List<String> result=new ArrayList<>();
        JSONArray rows=array(node,"queuePreview");
        for (int i=0;i<Math.min(count,MAX_QUEUE_PREVIEWS) && i<rows.length();i++) {
            Object entry=rows.opt(i);
            if (!(entry instanceof String)) continue;
            String text=(String)entry;
            if (text.length()>160) continue;
            text=PREVIEW_SPACING.matcher(text).replaceAll(" ").trim();
            if (text.isEmpty() || text.codePointCount(0,text.length())>80) continue;
            result.add(text);
        }
        return result;
    }

    // The projected ceiling can exceed the task's own limit.
    static String accessLabel(JSONObject node) {
        if (historical(node) && !handoff(node)) return "历史对话不代表当前执行设备的权限";
        if ((direct(node) || handoff(node)) && str(node,"planId").isEmpty() && (handoff(node) || !"offline".equals(str(node,"liveState")))
                && !str(node,"orcaSessionId").isEmpty()) {
            return deviceLimit(node);
        }
        return "设备授权上限未确认";
    }

    static String accessInfo(JSONObject node) {
        return accessLabel(node)+"。手机不能更改设备授权，任务的实际权限还可能受到限制。\n\n"
            +"默认权限\n遵循引擎的默认限制。\n\n"
            +"完全访问权限\n允许读写工作区外的文件、执行命令。\n\n"
            +"执行机的本机 Dashboard 可设置权限，开启完全访问需在该设备确认，Hub 管理员仍可限制权限。\n\n"
            +"设置从下一轮起生效，适用于这台电脑所有项目的直连任务，包括手机派发的任务和各级直连子任务。不会自动答复待确认问题。其他设备的权限各自独立。";
    }

    static boolean validLimit(String value) {
        return "default".equals(value) || "inherit".equals(value);
    }

    // Only the top-level catalog field advertises task control. A worker's
    // accessMode and the effective execution settings cannot grant it.
    static String taskLimit(JSONObject catalog) {
        String value=str(catalog,"accessLimit");
        return validLimit(value)?value:"";
    }

    static String deviceLimit(JSONObject worker) {
        String mode=str(worker,"accessMode");
        String ceiling="full".equals(mode)?"完全访问权限":"default".equals(mode)?"默认权限":"未确认";
        return "设备授权上限 · "+ceiling;
    }

    // Only compare known nested shapes projected by mobile-actions.
    // Unknown or malformed nested values must still trigger a redraw.
    private static boolean sameField(String key, Object left, Object right) {
        if ("imageIds".equals(key) || "extraParentIds".equals(key) || "queuePreview".equals(key) || "taskAgents".equals(key)) {
            if (!(left instanceof JSONArray) || !(right instanceof JSONArray)) return false;
            JSONArray a=(JSONArray)left, b=(JSONArray)right;
            if ("imageIds".equals(key) && a.length()>HISTORY_IMAGES) return false;
            if (a.length()!=b.length() || ("queuePreview".equals(key) && a.length()>MAX_QUEUE_PREVIEWS)) return false;
            for (int i=0;i<a.length();i++) {
                Object id=a.opt(i);
                if ("imageIds".equals(key) && !validImageId(id)) return false;
                if (!(id instanceof String) || !id.equals(b.opt(i))) return false;
            }
            return true;
        }
        if ("offset".equals(key)) {
            if (!(left instanceof JSONObject) || !(right instanceof JSONObject)) return false;
            JSONObject a=(JSONObject)left, b=(JSONObject)right;
            return a.length()==2 && b.length()==2
                && sameCoordinate(a.opt("x"),b.opt("x")) && sameCoordinate(a.opt("y"),b.opt("y"));
        }
        if (left instanceof JSONObject || right instanceof JSONObject ||
                left instanceof JSONArray || right instanceof JSONArray) return false;
        return java.util.Objects.equals(left,right);
    }

    private static boolean sameCoordinate(Object a, Object b) {
        return a instanceof Number && Math.abs(((Number)a).doubleValue())<=100000 && a.equals(b);
    }

    static boolean sameRows(JSONArray a, JSONArray b) {
        if (a==b) return true;
        if (a==null || b==null || a.length()!=b.length()) return false;
        for (int i=0;i<a.length();i++) {
            JSONObject left=a.optJSONObject(i), right=b.optJSONObject(i);
            if (left==null || right==null || left.length()!=right.length()) return false;
            java.util.Iterator<String> keys=left.keys();
            while (keys.hasNext()) {
                String key=keys.next();
                if (!right.has(key) || !sameField(key,left.opt(key),right.opt(key))) return false;
            }
        }
        return true;
    }

    static JSONObject find(JSONArray rows, String id) {
        if (id.isEmpty()) return null;
        JSONObject found = null;
        for (int i=0; i<rows.length(); i++) {
            JSONObject row = rows.optJSONObject(i);
            if (!id.equals(str(row, "id"))) continue;
            if (found != null) return null;
            found = row;
        }
        return found;
    }

    static JSONObject target(JSONObject page, JSONObject node) {
        try {
            return new JSONObject().put("pageId", str(page,"id")).put("nodeId", str(node,"id"))
                .put("expectedSessionId", str(node,"orcaSessionId"));
        } catch (JSONException e) { throw new IllegalArgumentException(e); }
    }

    // Worker handles are scoped to a grant, page, task and session. They are
    // never labels and must not be reconstructed from the visible host name.
    static String optionId(JSONArray options,int i) {
        Object value=options.opt(i);
        if (value instanceof String) return (String)value;
        JSONObject row=options.optJSONObject(i);
        if (row!=null && row.has("workerId")) return str(row,"workerId");
        return row!=null && row.has("model")?str(row,"model"):str(row,"id");
    }

    static JSONObject option(JSONArray options,String id) {
        for (int i=0;i<options.length();i++)
            if (id.equals(optionId(options,i))) return options.optJSONObject(i);
        return null;
    }

    static JSONObject effective(JSONObject catalog) {
        JSONObject setting=catalog.optJSONObject("effective");
        return setting==null?catalog:setting;
    }

    static boolean readyWorker(JSONObject worker) {
        return worker!=null && Boolean.TRUE.equals(worker.opt("online"))
            && Boolean.TRUE.equals(worker.opt("ready"))
            && array(worker,"models").length()>0;
    }

    static boolean browserSupported(JSONObject worker) {
        return worker!=null && Boolean.TRUE.equals(worker.opt("backgroundBrowser"));
    }

    static String unavailableWorkers(JSONObject catalog) {
        JSONArray rows=array(catalog,"workers");
        StringBuilder names=new StringBuilder();
        for (int i=0;i<rows.length();i++) {
            JSONObject row=rows.optJSONObject(i);
            if (readyWorker(row)) continue;
            String why=str(row,"reason");
            if (why.length()>96 || why.contains("/") || why.contains("\\")) why="";
            if (why.isEmpty()) why=row.optBoolean("online",true)?"暂不可用":"离线";
            if (names.length()>0) names.append("\n");
            names.append(str(row,"label")).append(" · ").append(why);
        }
        return names.toString();
    }

    static boolean catalogMatches(JSONObject catalog,JSONObject page,JSONObject node) {
        JSONObject request=target(page,node);
        for (String key:new String[]{"pageId","nodeId","expectedSessionId"})
            if (catalog.has(key) && !request.opt(key).equals(catalog.opt(key))) return false;
        JSONArray workers=catalog.optJSONArray("workers");
        if (workers==null || workers.length()>256 || !(effective(catalog).opt("backgroundBrowser") instanceof Boolean)) return false;
        java.util.HashSet<String> ids=new java.util.HashSet<>();
        for (int i=0;i<workers.length();i++) {
            JSONObject worker=workers.optJSONObject(i);
            String id=str(worker,"workerId");
            if (!id.matches("[0-9a-f]{64}") || !ids.add(id) || str(worker,"label").trim().isEmpty()
                    || worker.optJSONArray("models")==null) return false;
            JSONArray models=array(worker,"models");
            java.util.HashSet<String> keys=new java.util.HashSet<>();
            for (int j=0;j<models.length();j++) {
                JSONObject row=models.optJSONObject(j);
                String model=optionId(models,j);
                if (row==null || !model.matches("[a-zA-Z0-9][a-zA-Z0-9._+-]{0,159}") || !keys.add(model)) return false;
                JSONArray levels=array(row,"efforts");
                for (int k=0;k<levels.length();k++)
                    if (!optionId(levels,k).matches("[a-z][a-z0-9_-]{0,31}")) return false;
            }
        }
        return true;
    }

    static JSONArray onlineWorkers(JSONObject catalog) {
        JSONArray rows=array(catalog,"workers"),result=new JSONArray();
        for (int i=0;i<rows.length();i++) {
            JSONObject row=rows.optJSONObject(i);
            if (readyWorker(row)) result.put(row);
        }
        return result;
    }

    static String selectedModel(JSONObject worker,String selected) {
        JSONArray models=array(worker,"models");
        if (option(models,selected)!=null) return selected;
        for (int i=0;i<models.length();i++)
            if (models.optJSONObject(i).optBoolean("isDefault")) return optionId(models,i);
        return optionId(models,0);
    }

    private static JSONObject group(String current,JSONArray rows) throws JSONException {
        JSONArray choices=new JSONArray();
        for (int i=0;i<rows.length();i++) {
            String id=optionId(rows,i),label=str(rows.optJSONObject(i),"label");
            choices.put(new JSONObject().put("id",id).put("label",label.isEmpty()?id:label));
        }
        return new JSONObject().put("current",current).put("includeChildren",true).put("options",choices);
    }

    static JSONObject executionControls(JSONObject catalog) {
        try {
            JSONArray workers=onlineWorkers(catalog);
            JSONObject setting=effective(catalog);
            String host=str(setting,"workerId");
            JSONObject groups=new JSONObject().put("host",group(host,workers));
            if (catalog.has("explicitEngine")) groups.put("singleEngineTask",true);
            JSONObject worker=option(workers,host);
            if (worker==null) return groups;
            JSONArray models=array(worker,"models");
            String model=str(setting,"model");
            groups.put("model",group(model,models));
            JSONObject row=option(models,model);
            if (row==null) return groups;
            JSONArray levels=array(row,"efforts");
            if (levels.length()>0) groups.put("effort",group(str(setting,"effort"),levels));
            if (!browserSupported(worker)) return groups;
            JSONArray toggles=new JSONArray().put(new JSONObject().put("model","on").put("label","开启"))
                .put(new JSONObject().put("model","off").put("label","关闭"));
            return groups.put("browser",group(setting.optBoolean("backgroundBrowser")?"on":"off",toggles));
        } catch (JSONException e) { throw new IllegalArgumentException(e); }
    }

    static boolean executionInput(JSONObject input,boolean configure) {
        if (input==null) return false;
        boolean limited=input.has("accessLimit");
        if (limited && (!configure || taskLimit(input).isEmpty())) return false;
        boolean explicit=input.has("agent");
        if (explicit && (!("codex".equals(input.opt("agent")) || "antigravity".equals(input.opt("agent")))
                || str(input,"expectedSessionId").trim().isEmpty() || limited
                || configure && (!Boolean.FALSE.equals(input.opt("includeChildren"))
                    || "antigravity".equals(input.opt("agent")) && !Boolean.FALSE.equals(input.opt("backgroundBrowser"))))) return false;
        if (input.length()!=(configure?(limited?9:8):3)+(explicit?1:0) || str(input,"pageId").trim().isEmpty()
                || str(input,"nodeId").trim().isEmpty() || !(input.opt("expectedSessionId") instanceof String)) return false;
        return !configure || (str(input,"workerId").matches("[0-9a-f]{64}") && str(input,"model").matches("[a-zA-Z0-9][a-zA-Z0-9._+-]{0,159}")
            && input.opt("effort") instanceof String && str(input,"effort").matches("(?:[a-z][a-z0-9_-]{0,31})?")
            && input.opt("backgroundBrowser") instanceof Boolean
            && input.opt("includeChildren") instanceof Boolean);
    }

    static JSONObject execution(JSONObject page,JSONObject node,String workerId,String model,String effort,
                                boolean browser,boolean children) {
        try {
            return target(page,node).put("workerId",workerId).put("model",model).put("effort",effort)
                .put("backgroundBrowser",browser).put("includeChildren",children);
        } catch (JSONException e) { throw new IllegalArgumentException(e); }
    }

    static JSONObject withTaskLimit(JSONObject input,JSONObject catalog,String selected) {
        if (taskLimit(catalog).isEmpty() || !validLimit(selected)) throw new IllegalArgumentException();
        try { return input.put("accessLimit",selected); }
        catch (JSONException e) { throw new IllegalArgumentException(e); }
    }

    static JSONObject message(JSONObject page, JSONObject node, String text, String questionId) {
        try {
            JSONObject input = target(page,node).put("promptOverride",text)
                .put("runtime",direct(node) || handoff(node) ? "direct" : "orca")
                .put("requestId",UUID.randomUUID().toString());
            if (!questionId.isEmpty()) input.put("answerQuestion",true).put("steer",true).put("questionId",questionId);
            return input;
        } catch (JSONException e) { throw new IllegalArgumentException(e); }
    }

    // LAN and cloud return the same projection for runNode. Legacy gateways
    // can omit dispatchQueued, but an invalid flag or foreign page is not a receipt.
    static boolean sentTo(JSONObject result, String pageId) {
        JSONArray pages=array(result,"pages");
        return !pageId.isEmpty() && pages.length()==1 && pageId.equals(str(pages.optJSONObject(0),"id"))
            && pageId.equals(str(result,"activePageId"))
            && (!result.has("dispatchQueued") || result.opt("dispatchQueued") instanceof Boolean);
    }

    // Only fixed client diagnostics may appear beside a draft. Relay errors
    // can contain execution details, and a missing receipt never implies retry.
    static String writeReason(String error) {
        if ("状态已变化，请刷新核对".equals(error)) return "任务状态已变化。";
        if ("请求过于频繁，请稍后重试".equals(error) || "请求处理中，请稍后重试".equals(error))
            return "请求繁忙，请稍后核对。";
        if ("Mac 未允许此操作，请核对连接".equals(error)) return "电脑未允许此操作。";
        return "";
    }

    static boolean direct(JSONObject node) { return "direct".equals(str(node,"runtime")); }

    static boolean handoff(JSONObject node) {
        return node!=null && Boolean.TRUE.equals(node.opt("executionPending"));
    }

    static String executionWorker(JSONObject node) {
        String handle=str(node,"workerId");
        return handle.isEmpty()?str(node,"executionWorkerId"):handle;
    }

    static boolean unconfirmed(JSONObject node) {
        return node!=null && node.optBoolean("executionUnconfirmed");
    }

    static boolean newThread(JSONObject next,String previous,String agent) {
        String sid=str(next,"orcaSessionId");
        return !sid.isEmpty() && !previous.equals(sid) && direct(next) && ("codex".equals(agent) || "antigravity".equals(agent)) && agent.equals(str(next,"agent"))
            && !handoff(next) && !unconfirmed(next) && !historical(next) && str(next,"planId").isEmpty();
    }

    static boolean historical(JSONObject node) {
        return node!=null && ("orca".equals(str(node,"runtime")) || node.optBoolean("historical"));
    }

    static String executionHost(JSONObject node) {
        String name=str(node,"workerName");
        return name.isEmpty()?str(node,"host"):name;
    }

    static String engine(JSONObject node) {
        if (historical(node)) return "orca".equals(str(node,"runtime"))?"Orca · 历史":"历史对话";
        return direct(node) ? ("codex".equals(str(node,"agent")) ? "Codex" : "Antigravity") + " 直连" : "未配置执行机";
    }

    static boolean busy(String state) {
        return "working".equals(state) || "waiting".equals(state) || "blocked".equals(state);
    }

    static String label(String state) {
        switch (state) {
            case "working": return "运行中";
            case "waiting": return "待确认";
            case "blocked": return "需处理";
            case "done": return "已就绪";
            case "failed": return "执行失败";
            case "offline": return "设备离线";
            case "paused": return "已暂停";
            case "cancelled":
            case "stopped":
            case "interrupted": return "已停止";
            default: return "待启动";
        }
    }

    // A previous turn can leave a dispatch lock after the last item is gone.
    // Only suppress presentation for an explicit zero. Never grant write access.
    static boolean emptyQueue(JSONObject node) {
        return Integer.valueOf(0).equals(node.opt("queueCount")) && queuedImageCount(node)==0
            && array(node,"queueItems").length()==0;
    }

    static String guidance(JSONObject node, String state) {
        String hint = str(node,"guidance");
        if (emptyQueue(node) && ("待发队列已暂停，请在 Mac 核对并恢复。".equals(hint)
                || "消息正在排队，请等待送达，勿重复发送。".equals(hint))) hint="";
        if (!hint.isEmpty()) return hint;
        if (node.optBoolean("sessionBlocked")) return "派发已暂停，请在电脑核对会话。";
        if (node.optBoolean("hasPendingQuestion")) return "等待答复，请核对提问。";
        switch (state) {
            case "failed": return "执行失败，请在电脑核对记录后再决定是否重试。";
            case "offline": return "请检查执行电脑的网络。";
            case "paused": return "请在电脑检查暂停原因。";
            case "waiting":
            case "blocked": return "请在执行电脑检查待确认请求。";
            default: return "";
        }
    }

    private static final Pattern COMMAND = Pattern.compile("^/([a-zA-Z][\\w-]*)(?=\\s|$)");
    private static final List<String> COMMANDS = Arrays.asList("goal","status","compact","skills","model","usage","help");

    static List<String> commands(JSONObject node, JSONObject chat) {
        List<String> result = new ArrayList<>();
        if (!direct(node) || handoff(node) || unconfirmed(node)) return result;
        JSONArray names = array(chat,"commands");
        boolean known = chat != null && chat.optBoolean("commandsKnown",names.length()>0);
        boolean agy = "antigravity".equals(str(node,"agent"));
        for (String name : COMMANDS) {
            if (agy && name.equals("help")) { result.add(name); continue; }
            if (agy && (!known || !(name.equals("goal") || name.equals("compact")))) continue;
            if (!known) result.add(name);
            else for (int i=0; i<names.length(); i++) {
                if (name.equals(names.optString(i))) { result.add(name); break; }
            }
        }
        return result;
    }

    static String commandIssue(JSONObject node, JSONObject chat, String prompt) {
        if (handoff(node)) return prompt.startsWith("/") || prompt.startsWith("【后台浏览器")
            ? "请用普通消息启动新线程。":"";
        if (!direct(node)) return "";
        if (prompt.equals("/")) return "请选择一条指令。";
        Matcher m = COMMAND.matcher(prompt);
        if (!m.find()) return "";
        if (!commands(node,chat).contains(m.group(1))) return "当前引擎未提供此指令。输入 / 查看可用项。";
        if (prompt.contains("\n") || prompt.contains("\r") || prompt.contains("\0") ||
                (!"goal".equals(m.group(1)) && !prompt.equals(m.group()))) return "请单独发送一行指令，仅 /goal 支持参数。";
        if ("antigravity".equals(str(node,"agent")) && prompt.matches("(?i)/goal(?:\\s+(?:pause|resume|clear))?"))
            return "Antigravity 需要具体目标文本。";
        return "";
    }
}
