package app.mindflow.mobile;

import org.json.JSONArray;
import org.json.JSONObject;
import static app.mindflow.mobile.WorkspaceProtocol.*;

/** Synthetic mobile projections only. Run with the host layoutlib org.json. */
public final class WorkspaceTaskStateTest {
    private static int checks;
    private static void check(boolean ok,String message) {
        if (!ok) throw new AssertionError(message);
        checks++;
    }

    private static JSONObject running() throws Exception {
        return new JSONObject().put("id","task").put("orcaSessionId","sid")
            .put("liveState","working").put("canQueue",true);
    }

    private static void denied(JSONObject node,JSONObject chat,String label) {
        WorkspaceTaskState task=new WorkspaceTaskState(node,chat);
        check(!task.queue && !task.issue("hello").isEmpty(),label);
    }

    private static void queuePreviewLimit() throws Exception {
        JSONArray preview=new JSONArray();
        for (int i=1;i<=20;i++) preview.put("item "+i);
        JSONObject node=running().put("queueCount",20).put("queuePreview",preview);
        JSONArray rows=new JSONArray().put(node);
        JSONArray original=new JSONArray(rows.toString());
        check(sameRows(rows,original),"20 previews are valid");
        java.util.List<String> shown=queuePreviews(node,20);
        check(shown.size()==20 && shown.get(19).equals("item 20"),"show the 20th preview");
        preview.put(19,"updated");
        check(!sameRows(rows,original),"detect a change to the 20th preview");

        // Let the reported count exceed the limit so it cannot mask a missing cap.
        preview.put("item 21");
        node.put("queueCount",21);
        check(!sameRows(rows,new JSONArray(rows.toString())),"21 previews exceed the snapshot limit");
        shown=queuePreviews(node,21);
        check(shown.size()==20 && shown.get(19).equals("updated") && !shown.contains("item 21"),
            "exclude the 21st preview");
    }

    public static void main(String[] args) throws Exception {
        JSONObject history=new JSONObject().put("state","working");
        WorkspaceTaskState task=new WorkspaceTaskState(running(),new JSONObject().put("state","done"));
        check(task.queue && task.running && task.issue("hello").isEmpty(),"snapshot overrides stale chat");
        check(task.warning(running()).isEmpty(),"queue capability needs no warning");
        JSONObject empty=running().put("queueCount",0).put("queuePaused",true).put("queueFailed",true)
            .put("guidance","待发队列已暂停，请在 Mac 核对并恢复。");
        WorkspaceTaskState stale=new WorkspaceTaskState(empty,history);
        check(stale.running && stale.warning(empty).isEmpty(),"ignore stale pause on running task");
        denied(empty,history,"empty does not grant permission to send");
        empty.put("sessionBlocked",true).put("guidance","投递未确认。");
        check(new WorkspaceTaskState(empty,history).warning(empty).equals("投递未确认。"),"preserve delivery warning");
        String queued="消息正在排队，请等待送达，勿重复发送。";
        JSONObject waiting=running().put("guidance",queued);
        check(new WorkspaceTaskState(waiting,null).warning(waiting).equals(queued),"text-only host");
        waiting.put("queueCount",1);
        check(new WorkspaceTaskState(waiting,null).warning(waiting).isEmpty(),"queue row replaces routine warning");
        for (String warning:new String[]{"投递未确认。请核对原会话。","待发队列已暂停，请核对并恢复。"}) {
            waiting.put("guidance",warning);
            check(new WorkspaceTaskState(waiting,null).warning(waiting).equals(warning),"keep actionable guidance");
        }
        for (String text:new String[]{"/status","/goal hello","【后台浏览器】"})
            check(!task.issue(text).isEmpty(),"ordinary prompts only");
        for (Object flag:new Object[]{false,null,"true",1})
            denied(running().put("canQueue",flag),history,"explicit authorization");
        denied(running().put("orcaSessionId",""),history,"missing session");
        denied(running().put("planId","p"),history,"plan");
        for (String flag:new String[]{"sessionBlocked","blocked","hasPendingQuestion","queueFailed","queuePaused"})
            denied(running().put(flag,true),history,flag);
        for (String state:new String[]{"waiting","blocked","offline","paused"}) {
            denied(running().put("liveState",state),history,state);
            denied(running(),new JSONObject().put("state",state),"history "+state);
        }
        JSONObject node=running().put("liveState","done");
        task=new WorkspaceTaskState(node,history);
        check(!task.running && !task.queue && task.issue("hello").isEmpty(),"old tool cannot revive terminal snapshot");
        node.put("queueCount",2);
        check(new WorkspaceTaskState(node,history).queue,"respect existing backlog");
        denied(node.put("canQueue",false),history,"cannot bypass backlog");
        JSONObject q=new JSONObject().put("id","q").put("ordinal",4).put("questions",new JSONArray().put(new JSONObject()));
        history.put("pendingQuestion",q);
        denied(running(),history,"history question");
        node=running().put("pendingQuestionKey","sid:4");
        denied(node,null,"snapshot arrives before history");
        check(new WorkspaceTaskState(node,history).canAnswer(node,q),"matching question");
        node.put("pendingQuestionKey","sid:5");
        check(!new WorkspaceTaskState(node,history).canAnswer(node,q),"superseded question");
        node.put("pendingQuestionKey","sid:4").put("blocked",true);
        check(!new WorkspaceTaskState(node,history).canAnswer(node,q),"blocked answer");

        queuePreviewLimit();
        JSONArray preview=new JSONArray().put("first\nline").put("two").put("three");
        node=running().put("queueCount",4).put("queuePreview",preview);
        JSONArray rows=new JSONArray().put(node);
        check(sameRows(rows,new JSONArray(rows.toString())),"unchanged queue");
        preview.put("four");
        check(sameRows(rows,new JSONArray(rows.toString())),"four previews are valid beyond the header limit");
        String shown=new WorkspaceTaskState(node,null).preview(node);
        check(shown.equals(" · first line · two · three"),"bounded text preview");
        preview.remove(3);
        JSONArray old=new JSONArray(rows.toString());
        preview.put(1,"changed");
        check(!sameRows(rows,old),"queue change");
        preview.put(1,new JSONObject().put("raw","secret"));
        check(!sameRows(rows,new JSONArray(rows.toString())) && !new WorkspaceTaskState(node,null).preview(node).contains("secret"),
            "never stringify unknown entries");

        JSONObject page=new JSONObject().put("id","p");
        JSONObject input=message(page,running(),"hello","");
        check("sid".equals(input.opt("expectedSessionId")) && !str(input,"requestId").isEmpty()
            && !input.has("steer") && !input.has("answerQuestion") && !input.has("canQueue"),"unchanged wire format");
        JSONObject receipt=new JSONObject().put("activePageId","p").put("pages",new JSONArray().put(page));
        check(sentTo(receipt,"p") && sentTo(receipt.put("dispatchQueued",true),"p"),"legacy and queued receipt");
        check(!sentTo(receipt,"other") && !sentTo(null,"p") && !sentTo(receipt.put("dispatchQueued","true"),"p"),
            "foreign or malformed receipt retains draft");
        check(writeReason("执行失败 /private/example").isEmpty(),"raw errors never echoed");
        System.out.println("WorkspaceTaskStateTest passed "+checks+" checks");
    }
}
