package app.mindflow.mobile;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.Collections;
import java.util.UUID;

import static app.mindflow.mobile.WorkspaceProtocol.*;

/** Run main on an isolated Android runtime with WorkspaceProtocol and platform org.json. */
public final class WorkspaceProtocolTest {
    private static void check(boolean pass, String name) {
        if (!pass) throw new AssertionError(name);
    }

    public static void main(String[] args) throws Exception {
        JSONObject page=new JSONObject().put("id","canvas");
        JSONObject node=new JSONObject().put("id","task").put("orcaSessionId","session").put("agent","codex");
        JSONObject input=message(page,node,"hello","");
        check(input.length()==6 && input.getString("runtime").equals("orca"),"legacy runtime and no steer");
        check(input.getString("pageId").equals("canvas") && input.getString("nodeId").equals("task")
            && input.getString("expectedSessionId").equals("session"),"bound target");
        check(input.getString("promptOverride").equals("hello"),"plain prompt");
        UUID request=UUID.fromString(input.getString("requestId"));
        check(!request.equals(UUID.fromString(message(page,node,"hello","").getString("requestId"))),"distinct submissions");
        for (String runtime : new String[]{"orca","direct"}) {
            node.put("runtime",runtime);
            JSONObject answer=message(page,node,"> Review\n\nAllow","question");
            check(answer.getBoolean("answerQuestion") && answer.getBoolean("steer") &&
                answer.getString("questionId").equals("question") && answer.getString("runtime").equals(runtime)
                && answer.getString("expectedSessionId").equals("session"),"question identity");
        }
        check(commandIssue(node,null,"/goal pause").isEmpty(),"Codex pause");
        check(!commandIssue(node,null,"/status and more").isEmpty(),"command arguments");
        check(commandIssue(node,null,"/tmp/demo.txt").isEmpty(),"path");
        node.put("agent","antigravity");
        check(commands(node,null).equals(Collections.singletonList("help")),"unknown capabilities");
        JSONObject chat=new JSONObject().put("commandsKnown",true)
            .put("commands",new JSONArray().put("goal").put("unexpected"));
        check(commandIssue(node,chat,"/goal prepare notes").isEmpty(),"reported goal");
        for (String invalid : new String[]{"/goal","/goal pause","/goal clear","/goal resume","/unexpected","/compact"})
            check(!commandIssue(node,chat,invalid).isEmpty(),invalid);
        node.remove("orcaSessionId");
        check(target(page,node).getString("expectedSessionId").isEmpty(),"unbound target");
        JSONArray rows=new JSONArray().put(node);
        check(find(rows,"task")==node && find(rows,"")==null && find(rows.put(node),"task")==null,"unique task");
        check(busy("working") && busy("waiting") && !busy("done"),"activity");
        check(!guidance(node.put("sessionBlocked",true),"done").isEmpty(),"blocked guidance");
        System.out.println("WorkspaceProtocolTest passed");
    }
}
