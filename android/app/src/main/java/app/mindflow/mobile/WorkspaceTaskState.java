package app.mindflow.mobile;

import org.json.JSONArray;
import org.json.JSONObject;

import static app.mindflow.mobile.WorkspaceProtocol.*;

/** A single decision for the status line, composer and final dispatch guard. */
final class WorkspaceTaskState {
    final String state;
    final boolean pending, blocked, queue, running, plan, unavailable;
    final int count;
    final boolean paused, failed;

    WorkspaceTaskState(JSONObject node, JSONObject chat) {
        String live=str(node,"liveState"), history=str(chat,"state");
        plan=!str(node,"planId").isEmpty();
        pending=node.optBoolean("hasPendingQuestion") || !str(node,"pendingQuestionKey").isEmpty()
            || (chat!=null && chat.optJSONObject("pendingQuestion")!=null);
        unavailable="offline".equals(live) || "offline".equals(history) || (chat!=null && chat.optBoolean("unavailable"));
        blocked=node.optBoolean("sessionBlocked") || node.optBoolean("blocked") || "blocked".equals(live)
            || "blocked".equals(history);
        count=Math.max(0,node.optInt("queueCount"));
        paused=node.optBoolean("queuePaused");
        failed=node.optBoolean("queueFailed");
        // A tool still marked running must not revive a completed snapshot.
        if ("offline".equals(live) || "offline".equals(history)) state="offline";
        else if ("failed".equals(live) || "interrupted".equals(live) || "stopped".equals(live)
                || "cancelled".equals(live)) state=live;
        else if (blocked) state="blocked";
        else if (pending || "waiting".equals(live) || "waiting".equals(history)) state="waiting";
        else if ("paused".equals(live) || "paused".equals(history)) state="paused";
        else if (!live.isEmpty() && !"idle".equals(live)) state=live;
        else state=history.isEmpty()?live:history;
        running="working".equals(state);
        boolean needsQueue="working".equals(live) || (count>0 && ("idle".equals(live) || "done".equals(live)));
        queue=needsQueue && Boolean.TRUE.equals(node.opt("canQueue"))
            && !str(node,"orcaSessionId").isEmpty() && !plan && !restricted();
    }

    private boolean restricted() {
        return blocked || unavailable || pending || "waiting".equals(state) || "blocked".equals(state)
            || "paused".equals(state) || paused || failed;
    }

    boolean compose() { return !plan && !blocked && !unavailable && !pending; }

    String warning(JSONObject node) {
        String hint=guidance(node,state);
        // The queue row already shows the count and preview. Older hosts may
        // supply only the text, and any other guidance can require action.
        if (count>0 && queue && "消息正在排队，请等待送达，勿重复发送。".equals(hint)) return "";
        return hint;
    }

    String issue(String prompt) {
        if (plan || restricted()) return "当前无法发送，请先核对任务和队列状态。";
        if ((running || count>0) && !queue) return "请等待当前任务和队列完成后再发送。";
        if (queue && (prompt.startsWith("/") || prompt.startsWith("【后台浏览器"))) return "只能排队发送普通消息，请在任务结束后使用指令。";
        return "";
    }

    boolean canAnswer(JSONObject node, JSONObject q) {
        String key=str(node,"pendingQuestionKey");
        return "waiting".equals(state) && pending && !plan && !blocked && !unavailable
            && !str(node,"orcaSessionId").isEmpty() && !str(q,"id").isEmpty()
            && array(q,"questions").length()>0 && (key.isEmpty() ||
                (q.has("ordinal") && key.equals(str(node,"orcaSessionId")+":"+q.optLong("ordinal",-1))));
    }

    String preview(JSONObject node) {
        StringBuilder out=new StringBuilder();
        JSONArray preview=array(node,"queuePreview");
        for (int i=0;i<Math.min(3,count) && i<preview.length();i++) {
            if (!(preview.opt(i) instanceof String)) continue;
            String text=preview.optString(i).replaceAll("\\s+"," ").trim();
            if (text.isEmpty()) continue;
            if (text.codePointCount(0,text.length())>40) text=text.substring(0,text.offsetByCodePoints(0,40))+"…";
            out.append(" · ").append(text);
        }
        return out.toString();
    }
}
