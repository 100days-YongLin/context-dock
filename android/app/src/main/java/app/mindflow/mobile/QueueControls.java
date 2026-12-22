package app.mindflow.mobile;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.regex.Pattern;
import static app.mindflow.mobile.WorkspaceProtocol.*;

/** Only a complete projection may grant controls. Preview text is never an identifier. */
final class QueueControls {
    private static final Pattern HANDLE=Pattern.compile("[0-9a-f]{64}");
    private static final Pattern UNSAFE=Pattern.compile("[\\p{C}]");
    // Match the gateway's plain-text withdrawal policy while retaining newlines and tabs.
    private static final Pattern UNSAFE_DRAFT=Pattern.compile(
        "[[\\p{Cc}\\p{Cs}]&&[^\\t\\r\\n]]|[\\u061c\\u200e\\u200f\\u202a-\\u202e\\u2066-\\u2069]");
    private final String key;
    private final long revision;
    private final boolean working;
    final List<Item> items=new ArrayList<>();
    final Change resume,merge;

    static final class Item {
        final String text,preview;
        final List<Change> actions=new ArrayList<>();
        Item(int number,String text) {
            this.text=text;
            preview=number+".  "+text;
        }

        Change primary() {
            for (Change change:actions) if ("sendNow".equals(change.op)) return change;
            return null;
        }
    }

    final class Change {
        final String label,prompt;
        private final String op,id,dir;
        Change(String label,String prompt,String op,String id,String dir) {
            this.label=label;
            this.prompt=prompt;
            this.op=op;
            this.id=id;
            this.dir=dir;
        }

        boolean withdraws() { return "withdraw".equals(op); }

        boolean steersTurn() { return working && "sendNow".equals(op); }

        JSONObject request(JSONObject page,JSONObject node) {
            if (!QueueControls.this.equals(read(node))) return null;
            try {
                JSONObject input=target(page,node).put("op",op).put("expectedQueueRevision",revision);
                if (id!=null) input.put("itemId",id);
                if (dir!=null) input.put("dir",dir);
                return valid(input)?input:null;
            } catch (JSONException e) { return null; }
        }
    }

    private static boolean identifier(String id) {
        return id.length()<=256 && !id.trim().isEmpty() && !UNSAFE.matcher(id).find();
    }

    private static long revision(Object value) {
        if (!(value instanceof Integer || value instanceof Long)) return -1;
        long number=((Number)value).longValue();
        return number>=0 && number<9007199254740991L?number:-1;
    }

    static boolean valid(JSONObject input) {
        if (input==null || !identifier(str(input,"pageId")) || !identifier(str(input,"nodeId"))
                || !identifier(str(input,"expectedSessionId")) || revision(input.opt("expectedQueueRevision"))<0) return false;
        String op=str(input,"op");
        if ("resume".equals(op) || "merge".equals(op)) return input.length()==5;
        if (!HANDLE.matcher(str(input,"itemId")).matches()) return false;
        if ("reorder".equals(op)) return input.length()==7 &&
            ("up".equals(input.opt("dir")) || "down".equals(input.opt("dir")));
        return ("remove".equals(op) || "withdraw".equals(op) || "sendNow".equals(op)) && input.length()==6;
    }

    // A preview is lossy. Reject text the composer would truncate, and never
    // infer a removal from the presence of a string alone.
    static String withdrawnText(JSONObject result,JSONObject input,JSONObject updated) {
        String text=str(result,"withdrawnText");
        if (!"withdraw".equals(input.opt("op")) || !acknowledged(input,updated)
                || text.length()>12000 || text.trim().isEmpty() || UNSAFE_DRAFT.matcher(text).find()) return null;
        JSONArray remaining=array(updated,"queueItems");
        for (int i=0;i<remaining.length();i++)
            if (str(input,"itemId").equals(str(remaining.optJSONObject(i),"itemId"))) return null;
        return text;
    }

    static boolean acknowledged(JSONObject input,JSONObject updated) {
        if (updated==null || !direct(updated) || !str(input,"nodeId").equals(str(updated,"id"))
                || !str(input,"expectedSessionId").equals(str(updated,"orcaSessionId"))
                || revision(updated.opt("queueCount"))<0) return false;
        // Empty queues and queues no longer safe to manage lose the optional projection.
        if (updated.has("queueItems") && (updated.optJSONArray("queueItems")==null
                || array(updated,"queueItems").length()!=revision(updated.opt("queueCount")))) return false;
        if ((updated.has("queueItems") || updated.has("queueRevision"))
                && revision(updated.opt("queueRevision"))<=revision(input.opt("expectedQueueRevision"))) return false;
        if ("merge".equals(input.opt("op"))) return revision(updated.opt("queueCount"))==1;
        return !"resume".equals(input.opt("op")) || Boolean.FALSE.equals(updated.opt("queuePaused"));
    }

    private QueueControls(JSONObject node,JSONArray rows,long revision,boolean paused,boolean mergeable) {
        this.revision=revision;
        working="working".equals(node.opt("liveState"));
        key=new JSONArray().put(str(node,"id")).put(str(node,"orcaSessionId")).put(str(node,"agent"))
            .put(str(node,"host")).put(str(node,"liveState")).put(revision).put(paused).put(mergeable).put(node.optBoolean("queuePaused")).put(rows).toString();
        merge=mergeable?new Change("合并待发","","merge",null,null):null;
        resume=paused?new Change("恢复队列","确认继续按顺序发送这 "+rows.length()+" 条待发消息？","resume",null,null):null;
    }

    static QueueControls read(JSONObject node) {
        if (node==null || !direct(node) || !identifier(str(node,"id"))
                || !identifier(str(node,"orcaSessionId")) || node.optBoolean("queueFailed")
                || node.optBoolean("blocked") || node.optBoolean("sessionBlocked") || node.optBoolean("hasPendingQuestion")
                || !str(node,"pendingQuestionKey").isEmpty() || !str(node,"planId").isEmpty()
                || historical(node) || node.optBoolean("executionPending") || node.optBoolean("executionUnconfirmed")) return null;
        String state=str(node,"liveState");
        boolean working="working".equals(state);
        if (!working && !"idle".equals(state) && !"done".equals(state) && !"interrupted".equals(state)) return null;
        JSONArray rows=node.optJSONArray("queueItems");
        long rev=revision(node.opt("queueRevision"));
        long count=revision(node.opt("queueCount"));
        if (rev<0 || count<1 || count>20) return null;
        boolean mergeable=count>1 && Boolean.TRUE.equals(node.opt("canMergeQueue"));
        // A whole-queue capability never grants item handles for attachment rows.
        if (!node.has("queueItems") && mergeable)
            return new QueueControls(node,null,rev,false,true);
        if (rows==null || count!=rows.length()) return null;
        boolean paused=Boolean.TRUE.equals(node.opt("canResumeQueue")) && Boolean.TRUE.equals(node.opt("queuePaused"));
        QueueControls controls=new QueueControls(node,rows,rev,paused,mergeable);
        Set<String> ids=new HashSet<>();
        for (int i=0;i<rows.length();i++) {
            JSONObject row=rows.optJSONObject(i);
            String id=str(row,"itemId"), text=str(row,"text").trim();
            if (!HANDLE.matcher(id).matches() || !ids.add(id) || text.isEmpty() || text.length()>160
                    || text.codePointCount(0,text.length())>80 || UNSAFE.matcher(text).find()) return null;
            Item item=new Item(i+1,text);
            if (i>0 && Boolean.TRUE.equals(row.opt("canMoveUp")))
                item.actions.add(controls.new Change("上移","","reorder",id,"up"));
            if (i+1<rows.length() && Boolean.TRUE.equals(row.opt("canMoveDown")))
                item.actions.add(controls.new Change("下移","","reorder",id,"down"));
            if (Boolean.TRUE.equals(row.opt("canSendNow"))) {
                if (working && !node.optBoolean("queuePaused") && Boolean.TRUE.equals(row.opt("canSteer")))
                    item.actions.add(controls.new Change("插队","将这条消息插入当前轮？\n\n"+item.preview,"sendNow",id,null));
                else if (!working)
                    item.actions.add(controls.new Change("立即发送","跳过等待，立即发送这条消息？\n\n"+item.preview,"sendNow",id,null));
            }
            if (Boolean.TRUE.equals(row.opt("canWithdraw")))
                item.actions.add(controls.new Change("撤回修改","从待发队列撤回这条消息？完整原文将放入输入框，修改后需手动发送。\n\n"+item.preview,"withdraw",id,null));
            if (Boolean.TRUE.equals(row.opt("canRemove")))
                item.actions.add(controls.new Change("移除","从队列移除这条消息？此操作无法撤销。\n\n"+item.preview,"remove",id,null));
            controls.items.add(item);
        }
        return controls;
    }

    @Override public boolean equals(Object other) { return other instanceof QueueControls && key.equals(((QueueControls)other).key); }
    @Override public int hashCode() { return key.hashCode(); }
}
