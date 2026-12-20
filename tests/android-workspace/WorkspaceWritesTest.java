package app.mindflow.mobile;

import org.json.JSONArray;
import org.json.JSONObject;
import static app.mindflow.mobile.WorkspaceProtocol.*;

/** Host JVM, layoutlib org.json. No transport, Android services or real user data. */
public final class WorkspaceWritesTest {
    private static int checks;
    private static void check(boolean ok,String reason) {
        if (!ok) throw new AssertionError(reason);
        checks++;
    }

    private static JSONObject node() throws Exception {
        return new JSONObject().put("id","card").put("orcaSessionId","sid").put("runtime","direct")
            .put("agent","codex").put("host","fixture").put("liveState","working");
    }

    private static JSONObject reply(JSONObject n) throws Exception {
        JSONObject page=new JSONObject().put("id","page").put("nodes",new JSONArray().put(n));
        return new JSONObject().put("activePageId","page").put("pages",new JSONArray().put(page));
    }

    private static JSONObject retry(WorkspaceWrites writes,String owner,String text,String image) throws Exception {
        JSONObject input=message(new JSONObject().put("id","page"),node(),text,"");
        if (!image.isEmpty()) input.put("images",new JSONArray().put(new JSONObject().put("dataUrl",image)));
        writes.claim(owner,input,"");
        return input;
    }

    private static void retries() throws Exception {
        WorkspaceWrites writes=new WorkspaceWrites();
        JSONObject input=message(new JSONObject().put("id","page"),node(),"sample","");
        TurnSteer.attach(input,"ab".repeat(32));
        String key=writes.claim("a",input,""), first=str(input,"requestId");
        check(!first.isEmpty() && writes.unresolved("a",input,""),"claim before pause");
        JSONObject next=retry(writes,"a","sample","");
        check(!next.has("steerToken") && !next.has("steer") && first.equals(str(next,"requestId")),"manual queue retry after steer");
        check(!first.equals(str(retry(writes,"b","sample",""),"requestId")),"separate owner");
        check(!first.equals(str(retry(writes,"a","edited",""),"requestId")),"edited text");
        String photo=str(retry(writes,"a","sample","x"),"requestId");
        check(!first.equals(photo) && photo.equals(str(retry(writes,"a","sample","x"),"requestId")),"photo retry");
        check(!photo.equals(str(retry(writes,"a","sample","y"),"requestId")),"changed photo");
        check(first.equals(str(retry(writes,"a","sample",""),"requestId")),"earlier pending write");
        writes.confirmed("a",key);
        check(!writes.unresolved("a",input,"") && !first.equals(str(retry(writes,"a","sample",""),"requestId")),"new intentional send");
        writes.prune("a");
        check(!writes.unresolved("a",input,"") && writes.unresolved("b",input,""),"page removal");
        writes.prune("");
        check(!writes.unresolved("b",input,""),"close");
    }

    private static void receipts() throws Exception {
        JSONObject n=node(), in=target(new JSONObject().put("id","page"),n);
        check(WorkspaceWrites.receipt(reply(n),in,n,"c")==n,"legacy success");
        check(WorkspaceWrites.receipt(null,in,n,"c")==null,"lost receipt");
        for (String field:new String[]{"id","orcaSessionId","host","agent","runtime","planId"})
            check(WorkspaceWrites.receipt(reply(node().put(field,"other")),in,n,"c")==null,field);
        for (String field:new String[]{"executionPending","executionUnconfirmed","historical"})
            check(WorkspaceWrites.receipt(reply(node().put(field,true)),in,n,"c")==null,field);
        check(WorkspaceWrites.receipt(reply(n).put("connectionId","other"),in,n,"c")==null,"connection");
        check(WorkspaceWrites.receipt(reply(n).put("activePageId","other"),in,n,"c")==null,"page");
        JSONObject duplicate=reply(n);
        duplicate.getJSONArray("pages").getJSONObject(0).getJSONArray("nodes").put(node());
        check(WorkspaceWrites.receipt(duplicate,in,n,"c")==null,"duplicate node");
        JSONObject blank=node().put("orcaSessionId","");
        in.put("expectedSessionId","");
        check(WorkspaceWrites.receipt(reply(n),in,blank,"c")==n,"first message binds");
        check(WorkspaceWrites.receipt(reply(n).put("dispatchQueued",true),in,blank,"c")==null,"cannot queue unbound");
    }

    private static void queue() throws Exception {
        WorkspaceWrites writes=new WorkspaceWrites();
        JSONObject page=new JSONObject().put("id","page");
        JSONObject row=new JSONObject().put("text","sample").put("itemId","ab".repeat(32))
            .put("canSendNow",true).put("canSteer",true).put("canWithdraw",true);
        JSONObject other=new JSONObject(row.toString()).put("itemId","cd".repeat(32));
        JSONObject n=node().put("queueCount",2).put("queueRevision",9).put("queueItems",new JSONArray().put(row).put(other));
        QueueControls controls=QueueControls.read(n);
        QueueControls.Change action=controls.items.get(0).actions.get(0);
        JSONObject in=action.request(page,n);
        check(action.steersTurn() && writes.claimQueue("a",in,n),"first sendNow");
        check(!writes.claimQueue("a",in,n) && writes.claimQueue("b",in,n),"lost response, separate session");
        check(writes.claimQueue("a",controls.items.get(1).actions.get(0).request(page,n),n),"independent row");
        check(action.request(page,node().put("host","other").put("queueRevision",9)
            .put("queueCount",2).put("queueItems",n.opt("queueItems")))==null,"host changed");
        row.put("itemId","ef".repeat(32));
        check(action.request(page,n)==null,"stale handle");
        JSONObject withdraw=QueueControls.read(n).items.get(0).actions.get(1).request(page,n);
        check(!writes.claimQueue("a",withdraw,n),"rotated handle same revision");
        n.put("queueRevision",10);
        withdraw=QueueControls.read(n).items.get(0).actions.get(1).request(page,n);
        check(writes.claimQueue("a",withdraw,n) && !writes.claimQueue("a",withdraw,n),"withdraw once");
        JSONObject updated=node().put("queueCount",0);
        String valid="  一\n\t二\r\n🌍  ";
        JSONObject result=new JSONObject().put("withdrawnText",valid);
        check(valid.equals(QueueControls.withdrawnText(result,withdraw,updated)),"verbatim");
        for (String invalid:new String[]{"\u202e","\u2067","\u0001","\u007f","\ud800"})
            check(QueueControls.withdrawnText(new JSONObject().put("withdrawnText","x"+invalid),withdraw,updated)==null,"unsafe text");
        check(QueueControls.withdrawnText(result,withdraw,updated.put("queueRevision",11)
            .put("queueItems",new JSONArray().put(row)))==null,"contradictory count");
        check(QueueControls.withdrawnText(result,withdraw,updated.put("queueCount",1))==null,"still present");
    }

    public static void main(String[] args) throws Exception {
        retries();
        receipts();
        queue();
        System.out.println("WorkspaceWritesTest passed "+checks+" checks");
    }
}
