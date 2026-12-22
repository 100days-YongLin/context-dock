package app.mindflow.mobile;

import org.json.JSONArray;
import org.json.JSONObject;
import static app.mindflow.mobile.MindMapLayout.*;

/** Same JDK/layoutlib runner as ActiveTasksTest. All summaries are synthetic. */
public final class OverviewGraphTest {
    private static int checks;
    private static void check(boolean ok,String reason) {
        if (!ok) throw new AssertionError(reason);
        checks++;
    }

    private static JSONObject node(String id,String sid,String parent) throws Exception {
        return new JSONObject().put("id",id).put("title","重复标题").put("parentId",parent)
            .put("orcaSessionId",sid).put("liveState","idle").put("extraParentIds",new JSONArray());
    }
    private static JSONObject part(String id,JSONObject... nodes) throws Exception {
        return new JSONObject().put("pageId",id).put("nodes",new JSONArray(nodes));
    }
    private static ActiveTasks read(JSONObject... parts) throws Exception {
        JSONArray tabs=new JSONArray();
        for (JSONObject part:parts) tabs.put(new JSONObject().put("id",part.getString("pageId"))
            .put("groupTitle","项目"+part.getString("pageId")).put("title","画布"));
        return ActiveTasks.read(tabs,new JSONObject().put("parts",new JSONArray(parts)).put("count",parts.length));
    }

    public static void main(String[] args) throws Exception {
        JSONObject root=node("r","A1","").put("offset",new JSONObject().put("x",316).put("y",632));
        JSONObject child=node("c","A2","r").put("liveState","working")
            .put("extraParentIds",new JSONArray().put("s").put("s").put("foreign"));
        JSONObject second=node("s","A3","");
        JSONObject a=part("A",root,child,second);
        JSONObject b=part("B",node("r","B1",""),node("c","B2","r").put("hasPendingQuestion",true),
            node("foreign","B3","c"));
        String before=a.toString();
        ActiveTasks data=read(a,b);
        OverviewGraph model=new OverviewGraph(data);
        MindMapLayout graph=model.graph;
        check(graph.cards.size()==6 && graph.roots.size()==3,"duplicate IDs scoped by page");
        check(model.bands.get("A").title.equals("项目A · 画布"),"project title");
        check(model.bands.get("A").bottom<model.bands.get("B").top,"separate frames");
        check(graph.height==model.bands.get("B").bottom && graph.width>=2*DX+WIDTH,"fit includes frames");
        check(graph.questions==1,"pending count");
        Card first=graph.roots.get(0),last=graph.roots.get(2);
        check(first.x==OverviewGraph.INSET && first.y==OverviewGraph.HEADER,"ignore offsets");
        check(first.children.get(0).extra.size()==1 && first.children.get(0).extra.contains(graph.roots.get(1)),
            "extra links local and deduplicated");
        check(first.children.get(0).executing && !last.children.get(0).executing,"separate run lights");
        check(first.children.get(0).parent==first && last.children.get(0).parent==last,"no cross-project links");
        check(graph.lastColumn.parent.parent==last,"last column");
        check(model.owner(graph.hit(last.x+10,last.y+10)).session.equals("B1"),"tap correct session");
        check(model.owner(last).pageId.equals("B") && model.owner(last).id.equals("r"),"do not send rendering key");
        check(data.resolve(model.owner(last),new JSONObject().put("id","A").put("nodes",a.getJSONArray("nodes")))==null,
            "wrong current page");
        check(data.resolve(model.owner(last),new JSONObject().put("id","B").put("nodes",b.getJSONArray("nodes")))!=null,
            "actual page checked");
        check(a.toString().equals(before),"no mutation");
        check(new MindMapLayout(a).roots.get(0).x==WIDTH,"regular map retains offsets");
        OverviewGraph grown=new OverviewGraph(read(part("A",root,child,second,node("new","new","")),b));
        Card anchor=model.anchor(grown,last.x,last.y,WIDTH,HEIGHT);
        check(anchor==last && grown.graph.cards.get(last.id).y>last.y,"preserve reader after earlier project growth");
        check(grown.owner(last)==null,"ignore stale card");
        OverviewGraph rebound=new OverviewGraph(read(a,part("B",node("r","B-new",""))));
        check(model.anchor(rebound,last.x,last.y,WIDTH,HEIGHT)==null,"changed session cannot anchor");
        check(new OverviewGraph(read()).bands.isEmpty(),"empty");
        OverviewGraph cyclic=new OverviewGraph(read(part("loop",node("1","x","2"),node("2","y","1"))));
        check(cyclic.graph.roots.size()==1 && cyclic.graph.cards.size()==2,"cycle safe");
        OverviewGraph collision=new OverviewGraph(read(part("AB",node("C","abc1","")),part("A",node("BC","abc2",""))));
        check(collision.graph.cards.size()==2,"ambiguous concatenation");
        System.out.println("OverviewGraphTest passed "+checks+" checks");
    }
}
