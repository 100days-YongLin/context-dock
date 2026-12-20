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

    // Only the projected mode includes both the worker setting and Hub limit.
    static String accessLabel(JSONObject node) {
        if ("orca".equals(str(node,"runtime"))) return "Orca 会话权限独立";
        if (direct(node) && str(node,"planId").isEmpty() && !"offline".equals(str(node,"liveState"))
                && !str(node,"orcaSessionId").isEmpty()) {
            if ("default".equals(str(node,"accessMode"))) return "执行设备下次直连的有效范围为默认权限";
            if ("full".equals(str(node,"accessMode"))) return "执行设备下次直连的有效范围为完全访问权限";
        }
        return "服务器未确认执行设备下次直连的有效范围";
    }

    static String accessInfo(JSONObject node) {
        return accessLabel(node)+"。手机只能查看，不能更改权限。\n\n"
            +"默认权限\n遵循引擎的默认限制。\n\n"
            +"完全访问权限\n允许读写工作区外的文件、执行命令。\n\n"
            +"在执行任务的电脑上打开 MindFlow 本机 Dashboard，进入任务聊天，点击输入框旁的「权限」。开启完全访问需在电脑上确认，Hub 管理员仍可限制权限。\n\n"
            +"设置从下一轮起生效，适用于这台电脑所有项目的直连任务，包括手机派发的任务和各级直连子任务。不会自动答复待确认问题。Orca 会话和其他电脑的权限各自独立。";
    }

    // Only compare known nested shapes projected by mobile-actions.
    // Unknown or malformed nested values must still trigger a redraw.
    private static boolean sameField(String key, Object left, Object right) {
        if ("extraParentIds".equals(key) || "queuePreview".equals(key)) {
            if (!(left instanceof JSONArray) || !(right instanceof JSONArray)) return false;
            JSONArray a=(JSONArray)left, b=(JSONArray)right;
            if (a.length()!=b.length() || ("queuePreview".equals(key) && a.length()>MAX_QUEUE_PREVIEWS)) return false;
            for (int i=0;i<a.length();i++) {
                Object id=a.opt(i);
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

    static JSONObject message(JSONObject page, JSONObject node, String text, String questionId) {
        try {
            JSONObject input = target(page,node).put("promptOverride",text)
                .put("runtime",direct(node) ? "direct" : "orca")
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

    static String engine(JSONObject node) {
        return direct(node) ? ("codex".equals(str(node,"agent")) ? "Codex" : "Antigravity") + " 直连" : "Orca";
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

    static String guidance(JSONObject node, String state) {
        String hint = str(node,"guidance");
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
        if (!direct(node)) return result;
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
