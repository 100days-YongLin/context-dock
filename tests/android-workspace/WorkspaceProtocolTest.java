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

    private static void layoutRows() throws Exception {
        JSONObject row=new JSONObject().put("id","node").put("extraParentIds",new JSONArray());
        JSONArray rows=new JSONArray().put(row);
        check(sameRows(rows,new JSONArray(rows.toString())),"empty parents after polling");
        row.put("extraParentIds",new JSONArray().put("a").put("b"));
        row.put("offset",new JSONObject().put("x",1.25).put("y",-8));
        JSONArray copy=new JSONArray(rows.toString());
        check(sameRows(rows,copy),"unchanged layout after polling");
        JSONObject other=copy.getJSONObject(0);
        other.put("offset",new JSONObject().put("y",-8).put("x",1.25));
        check(sameRows(rows,copy),"offset key order");
        for (JSONArray ids:new JSONArray[]{new JSONArray().put("b").put("a"),new JSONArray().put("a"),
                new JSONArray().put("a").put("c")}) {
            other.put("extraParentIds",ids);
            check(!sameRows(rows,copy),"parent order, length or value changed");
        }
        other.put("extraParentIds",new JSONArray().put("a").put("b"));
        other.remove("offset");
        check(!sameRows(rows,copy),"removed offset");
        for (JSONObject offset:new JSONObject[]{new JSONObject().put("x",2).put("y",-8),
                new JSONObject().put("x",1.25).put("y",8),
                new JSONObject().put("x","1.25").put("y",-8)}) {
            other.put("offset",offset);
            check(!sameRows(rows,copy),"coordinate or type changed");
        }
        for (JSONObject invalid:new JSONObject[]{
                new JSONObject().put("offset",new JSONObject().put("x",1)),
                new JSONObject().put("offset",new JSONObject().put("x",1).put("y",2).put("z",3)),
                new JSONObject().put("extraParentIds",new JSONArray().put(1)),
                new JSONObject().put("extraParentIds",new JSONArray().put(new JSONObject())),
                new JSONObject().put("unknown",new JSONObject()),
                new JSONObject().put("unknown",new JSONArray())}) {
            JSONArray data=new JSONArray().put(invalid);
            check(!sameRows(data,new JSONArray(data.toString())),"malformed or unknown nested field");
        }
    }

    public static void main(String[] args) throws Exception {
        layoutRows();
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
