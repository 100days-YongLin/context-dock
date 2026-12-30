package app.mindflow.mobile;

import org.json.JSONArray;
import org.json.JSONObject;
import static app.mindflow.mobile.ActiveTasks.*;

/** JDK 17, Android Studio layoutlib.jar. Compile with the Android sources and android.jar,
 * then run app.mindflow.mobile.ActiveTasksTest with the classes directory and layoutlib.jar. */
public final class ActiveTasksTest {
    private static int checks;
    private static void check(boolean ok,String problem) {
        if (!ok) throw new AssertionError(problem);
        checks++;
    }

    private static JSONObject node(String id,String sid,String state,long at) throws Exception {
        return new JSONObject().put("id",id).put("title","同名").put("orcaSessionId",sid)
            .put("liveState",state).put("extraParentIds",new JSONArray()).put("lastActivityAt",at);
    }
    private static JSONObject part(String page,JSONObject... nodes) throws Exception {
        return new JSONObject().put("pageId",page).put("nodes",new JSONArray(nodes));
    }
    private static JSONObject summary(int count,JSONObject... parts) throws Exception {
        return new JSONObject().put("count",count).put("parts",new JSONArray(parts));
    }

    public static void main(String[] args) throws Exception {
        JSONArray index=new JSONArray("[{\"id\":\"A\",\"groupTitle\":\"研发\",\"title\":\"文档\"},{\"id\":\"B\",\"title\":\"文档\"}]");
        JSONObject a=node("same","thread-A","working",1000);
        JSONObject child=node("child","child-A","failed",0).put("parentId","same").put("lastActivityAt","1970-01-01T00:00:03Z");
        JSONObject b=node("same","thread-B","idle",2000).put("hasPendingQuestion",true);
        JSONObject q=node("queue","queue-B","idle",1000).put("queueCount",2);
        JSONObject snapshot=new JSONObject(summary(3,part("B",b,q),part("A",a,child)).toString());
        ActiveTasks model=read(index,snapshot);
        check(model.count==3 && model.tasks.size()==4 && model.partitions.size()==2,"roots not nodes");
        check(model.live && model.failed,"badges");
        check(model.partitions.get("A").equals("研发 · 文档"),"directory title");
        check(model.rows("",Filter.ALL,Order.PROJECT).get(0).pageId.equals("A"),"PC project order");
        check(model.rows("",Filter.ALL,Order.RECENT).get(0).id.equals("child"),"ISO activity");
        check(model.rows("",Filter.ALL,Order.RECENT).get(1).session.equals("thread-B"),"numeric activity");
        check(model.rows("",Filter.ALL,Order.RECENT).get(2).session.equals("thread-A"),"stable ties");
        check(model.rows("",Filter.ALL,Order.STATUS).get(0).waiting,"priority");
        for (Filter filter:Filter.values()) if (filter!=Filter.ALL)
            check(model.rows("",filter,Order.PROJECT).size()==1,"filter "+filter);
        check(model.rows("B",Filter.WORKING,Order.PROJECT).isEmpty(),"empty partition filter");
        Task chosen=model.rows("B",Filter.WAITING,Order.PROJECT).get(0);
        JSONObject page=new JSONObject().put("id","B").put("nodes",new JSONArray().put(b));
        JSONObject onlyB=summary(1,part("B",b));
        JSONArray scope=singleScope(page,onlyB);
        check(scope.length()==1 && !scope.getJSONObject(0).has("nodes"),"single display scope only");
        check(singleScope(page,null)==null && singleScope(null,onlyB)==null,"legacy and closed have no entry");
        ActiveTasks local=read(scope,onlyB);
        check(local.resolve(chosen,page)==b,"single grant and LAN can open current task");
        check(read(scope,snapshot)==null && read(scope,summary(1,part("A",a)))==null,"reject foreign partitions");
        check(read(scope,summary(1,part("B",a))).resolve(chosen,page)==null,"fresh summary session changed");
        check(read(scope,summary(0)).resolve(chosen,page)==null,"expired single item");
        check(read(scope,summary(0)).tasks.isEmpty(),"empty single overview");
        ActiveTasks remote=read(index,summary(1,part("A",a)));
        check(fastPoll(true,remote,page) && !fastPoll(false,remote,page),"other canvas runs only accelerate visible overview");
        JSONObject busy=new JSONObject().put("nodes",new JSONArray().put(a));
        check(!fastPoll(true,read(index,summary(0)),busy) && fastPoll(false,null,busy),"map and overview poll independently");
        check(!fastPoll(true,null,busy),"unavailable overview stays slow");
        check(model.resolve(chosen,page)==b,"resolve original");
        check(model.resolve(chosen,new JSONObject(page.toString()).put("id","A"))==null,"same node other page");
        check(model.resolve(chosen,new JSONObject(page.toString()).put("nodes",new JSONArray().put(a)))==null,"changed SID");
        check(model.resolve(chosen,new JSONObject(page.toString()).put("nodes",new JSONArray().put(b).put(b)))==null,"ambiguous node");
        check(read(index,summary(0)).resolve(chosen,page)==null,"expired target");
        check(read(index,summary(1,part("foreign",b)))==null,"unknown page");
        check(read(index,summary(2,part("A",a),part("A",a)))==null,"duplicate page");
        check(read(index,summary(2,part("A",a,a)))==null,"duplicate node");
        check(read(null,snapshot)==null && read(index,null)==null,"single grant or old server");
        check(unavailable(null).contains("升级"),"old gateway upgrade hint");
        check(!unavailable(new JSONObject()).contains("升级"),"invalid data is not a legacy gateway");
        check(read(index,new JSONObject().put("parts",new JSONArray()))==null,"never infer root count from rows");
        check(read(index,summary(0)).tasks.isEmpty(),"empty overview");
        JSONObject fresh=new JSONObject(snapshot.toString());
        check(same(snapshot,fresh),"stable poll");
        fresh.getJSONArray("parts").getJSONObject(1).getJSONArray("nodes").getJSONObject(0).put("liveState","done");
        check(!same(snapshot,fresh),"refresh status");
        check(!same(snapshot,new JSONObject(snapshot.toString()).put("count",2)),"refresh count");
        // Round-trip the same 13-digit numeric values as the gateway, including a 1 ms tie-break.
        long ms=1_735_689_600_000L;
        JSONObject stale=node("empty","s0","working",ms).put("queuePaused",true).put("queueFailed",true).put("queueCount",0);
        Task active=new Task("A","",stale);
        check(active.working && !active.failed && "working".equals(active.state),"empty queue cannot fail an active turn");
        check(!WorkspaceWidgets.queueIssue(stale) && WorkspaceWidgets.queueLabel(stale).isEmpty(),"no empty failure badge");
        stale.put("queueCount",1);
        check(WorkspaceWidgets.queueIssue(stale) && WorkspaceWidgets.queueLabel(stale).equals("队列失败 · 1"),"real failure retained");
        Task backlog=new Task("A","",stale);
        check(backlog.working && backlog.failed && "working".equals(backlog.state),"separate turn from failed backlog");
        stale.put("queueCount",0).put("liveState","failed");
        check(new Task("A","",stale).failed,"real turn failure retained");
        JSONObject paused=node("paused","s1","idle",ms).put("queuePaused",true).put("queueCount",2);
        JSONObject pending=node("pending","s2","working",ms+1).put("hasPendingQuestion",true);
        JSONObject iso=node("iso","s3","done",0).put("lastActivityAt","2025-01-01T00:00:00Z");
        JSONObject unknown=node("unknown","s4","idle",0).put("lastActivityAt","invalid");
        ActiveTasks recent=read(index,new JSONObject(summary(4,part("A",unknown,paused,iso),part("B",pending)).toString()));
        var sorted=recent.rows("",Filter.ALL,Order.RECENT);
        check(sorted.get(0).time==ms+1 && sorted.get(0).id.equals("pending"),"13-digit millisecond precision");
        check(sorted.get(1).id.equals("paused") && sorted.get(2).time==ms,"ISO and millisecond stable ties");
        check(sorted.get(3).time==0,"unknown dates sort last");
        check(sorted.get(0).waiting && !sorted.get(0).working && sorted.get(0).state.equals("waiting"),"pending wins over working");
        check(sorted.get(1).state.equals("paused") && recent.rows("",Filter.QUEUED,Order.RECENT).size()==1,"paused queue retained");
        check(!read(index,summary(1,part("A",paused))).live,"paused queue alone is not running");
        check(WorkspaceWidgets.queueLabel(paused).equals("队列暂停 · 2") && WorkspaceWidgets.queueIssue(paused),"paused queue label");
        check(!new Task("A","",node("approval","s5","waiting",ms).put("hasPendingQuestion",false)).waiting,"approval is not a question");
        for (String state:new String[]{"failed","interrupted","stopped","cancelled","offline"})
            check(!new Task("A","",node("ended","s6",state,ms).put("hasPendingQuestion",true)).waiting,"stale question "+state);
        // The first displayed row can move twice while a chat hides the list.
        JSONArray reordered=new JSONArray().put(index.get(1)).put(index.get(0))
            .put(new JSONObject().put("id","C").put("title","第三页"));
        JSONObject c=node("same","thread-C","working",4000);
        JSONObject moved=summary(4,part("C",c),part("B",b,q),part("A",a,child));
        JSONArray original=new JSONArray().put(index.get(0)).put(index.get(1)).put(reordered.get(2));
        ActiveTasks pinned=read(reordered,moved,read(original,snapshot));
        check(String.join(",",pinned.partitions.keySet()).equals("A,B,C"),"pin survivors and append new page");
        check(String.join(",",read(reordered,moved).partitions.keySet()).equals("B,A,C"),"fresh visit follows PC order");
        check(position(pinned.rows("",Filter.ALL,Order.RECENT),chosen)==2,"same id on other canvas is not the anchor");
        ActiveTasks again=read(reordered,summary(2,part("B",b),part("A",a)),pinned);
        check(position(again.rows("",Filter.ALL,Order.RECENT),chosen)==0,"anchor after another refresh");
        check(again.rows("B",Filter.WAITING,Order.RECENT).size()==1,"filter after refresh");
        check(again.rows("B",Filter.WORKING,Order.RECENT).isEmpty(),"empty filter must not broaden");
        JSONObject replacement=node("same","replacement","waiting",5000);
        ActiveTasks rebound=read(index,summary(1,part("B",replacement)),again);
        check(position(rebound.tasks,chosen)==-1,"rebound session cannot take the anchor");
        check(rebound.resolve(chosen,page)==null,"new projection and obsolete full page");
        check(rebound.resolve(chosen,new JSONObject().put("id","B").put("nodes",new JSONArray().put(replacement)))==null,
            "delayed tap after rebind");
        ActiveTasks pruned=read(new JSONArray().put(index.get(1)),summary(1,part("B",b)),model);
        check(pruned.resolve(model.tasks.get(0),page)==null,"revocation drops old targets");
        check(read(index,snapshot,pruned).tasks.get(0).pageId.equals("A"),"new grant restores directory order");
        check(read(new JSONArray().put(index.get(0)),moved,pinned)==null,"pinned order never grants access");
        JSONObject missing=node("same","thread-B","idle",0);
        missing.remove("orcaSessionId");
        check(read(index,summary(1,part("B",missing)))==null,"missing summary binding");
        JSONObject unbound=node("same","","idle",0);
        ActiveTasks unboundModel=read(index,summary(1,part("B",unbound)));
        check(unboundModel.resolve(unboundModel.tasks.get(0),new JSONObject().put("id","B")
            .put("nodes",new JSONArray().put(missing)))==null,"missing full binding is not an empty SID");
        check(read(index,null,pinned)==null,"legacy refresh drops all targets");
        Selection selection=new Selection();
        for (Filter status:Filter.values()) {
            selection.filter(status);
            check(!selection.partition("",model) && selection.status()==status,"repeat all pages "+status);
            check(selection.partition("A",model) && selection.status()==status,"select A "+status);
            check(!selection.partition("A",model) && selection.status()==status,"repeat A "+status);
            check(!selection.reconcile(index,model) && selection.page().equals("A"),"poll retains A");
            check(selection.partition("",model) && selection.status()==status,"all pages retains "+status);
        }
        selection.partition("A",model);
        selection.filter(Filter.ALL);
        check(!selection.filter(Filter.ALL) && selection.page().equals("A"),"repeat all statuses retains A");
        selection.filter(Filter.WAITING);
        check(!selection.reconcile(index,null) && !selection.partition("B",null),"legacy disables choices");
        check(!selection.reconcile(index,model) && selection.page().equals("A") && selection.status()==Filter.WAITING,"legacy recovery");
        check(selection.reconcile(index,pruned) && selection.page().isEmpty() && selection.status()==Filter.WAITING,"inactive A");
        check(!selection.partition("A",pruned) && selection.page().isEmpty(),"stale partition tap");
        selection.partition("A",model);
        check(selection.reconcile(new JSONArray().put(index.get(1)),null),"revocation during legacy response");
        check(!selection.reconcile(index,model) && selection.page().isEmpty() && selection.status()==Filter.WAITING,"no resurrected selection");
        System.out.println("ActiveTasksTest passed "+checks+" checks");
    }
}
