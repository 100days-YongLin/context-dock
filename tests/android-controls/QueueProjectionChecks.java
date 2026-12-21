package app.mindflow.mobile;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import static app.mindflow.mobile.ControlsRelay.*;

/** Protocol edge cases exercised by the queue-refresh instrumentation scenario. */
final class QueueProjectionChecks {
    static void verify() throws JSONException {
        JSONObject page=new JSONObject().put("id","page");
        JSONObject row=new JSONObject().put("itemId",FIRST).put("text","示例").put("canRemove","true");
        JSONObject node=new JSONObject().put("id","card").put("runtime","direct").put("agent","codex")
            .put("orcaSessionId","sid").put("liveState","working").put("queueCount",1)
            .put("queueRevision",9).put("queueItems",new JSONArray().put(row));
        require(QueueControls.read(node).items.get(0).actions.isEmpty(),"missing capability");
        row.put("canSendNow",true).put("canRemove",true);
        QueueControls.Item item=QueueControls.read(node).items.get(0);
        require(item.actions.size()==1,"busy sendNow");
        QueueControls.Change remove=item.actions.get(0);
        JSONObject input=remove.request(page,node);
        require(input.length()==6 && "remove".equals(input.getString("op")),"remove shape");
        require(FIRST.equals(input.getString("itemId")),"projected handle only");
        row.put("canRemove",false);
        require(remove.request(page,node)==null,"permission revoked without revision change");
        row.put("canRemove",true);
        require(!QueueControls.acknowledged(input,node),"stale receipt");
        node.put("queueRevision",10).put("orcaSessionId","changed");
        require(!QueueControls.acknowledged(input,node) && remove.request(page,node)==null,"foreign session");
        node.put("orcaSessionId","sid");
        require(remove.request(page,node)==null,"stale action");
        require(!QueueControls.valid(input.put("promptOverride","draft")),"extra field");
        require(QueueControls.read(node.put("queueCount",2))==null,"partial list");
        node.getJSONArray("queueItems").put(row);
        require(QueueControls.read(node)==null,"duplicate handle");
        node.put("queueItems",new JSONArray().put(row)).put("queueCount",1);
        require(QueueControls.read(node.put("queueRevision","10"))==null,"non-numeric revision");
        node.put("queueRevision",10).put("canMergeQueue",true);
        require(QueueControls.read(node).merge==null,"single item merge");
        node.put("queueCount",2).getJSONArray("queueItems").put(new JSONObject().put("itemId",SECOND).put("text","另一条"));
        QueueControls.Change merge=QueueControls.read(node).merge;
        JSONObject request=merge.request(page,node);
        require(request.length()==5 && "merge".equals(request.getString("op")) && !request.has("itemId")
            && request.getLong("expectedQueueRevision")==10 && merge.prompt.isEmpty(),"merge request");
        require(!QueueControls.valid(request.put("itemId",FIRST)),"merge cannot target one item");
        require(merge.request(page,node.put("canMergeQueue","true"))==null,"nonboolean capability");
        require(merge.request(page,node.put("canMergeQueue",true).put("queueRevision",11))==null,"stale merge");
        row.put("itemId","raw");
        require(QueueControls.read(node.put("queueRevision",10))==null,"raw item id");
    }
}
