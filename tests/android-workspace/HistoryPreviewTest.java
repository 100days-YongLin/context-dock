package app.mindflow.mobile;

import org.json.JSONArray;
import org.json.JSONObject;
import static app.mindflow.mobile.WorkspaceProtocol.*;

public final class HistoryPreviewTest {
    private static int checks;

    private static void check(boolean ok,String why) {
        if (!ok) throw new AssertionError(why);
        checks++;
    }

    private static JSONObject node(String session) throws Exception {
        return new JSONObject().put("id","node").put("orcaSessionId",session)
            .put("runtime","direct").put("agent","codex").put("lastAssistantMessage","snapshot");
    }

    private static JSONObject page(String id,JSONObject node) throws Exception {
        return new JSONObject().put("id",id).put("nodes",new JSONArray().put(node));
    }

    private static JSONObject snap(JSONObject page) throws Exception {
        return new JSONObject().put("activePageId",page.getString("id")).put("pages",new JSONArray().put(page));
    }

    private static JSONObject history(String session,String body) throws Exception {
        return new JSONObject().put("orcaSessionId",session).put("files",new JSONArray().put("private"))
            .put("pendingQuestion",new JSONObject().put("id","private"))
            .put("entries",new JSONArray()
                .put(new JSONObject().put("role","assistant").put("text",body).put("raw","private"))
                .put(new JSONObject().put("role","assistant").put("kind","tool").put("text","private"))
                .put(new JSONObject().put("role","system").put("text","private")));
    }

    private static String text(JSONObject value) {
        return str(array(value,"entries").optJSONObject(0),"text");
    }

    public static void main(String[] args) throws Exception {
        HistoryPreview cache=new HistoryPreview();
        JSONObject n=node("sid"), p=page("p",n), input=target(p,n);
        check(cache.preview(p,n,0)==null,"before grant");
        cache.snapshot(snap(p),0);
        check(text(cache.preview(p,n,1)).equals("snapshot"),"first tap");
        check(cache.preview(p,node("other"),2)==null,"different session");
        check(cache.preview(p,node("sid").put("runtime","orca"),2)==null,"different runtime");
        check(cache.preview(p,node("sid").put("agent","other"),2)==null,"different engine");
        check(cache.preview(p,node("sid").put("planId","plan"),2)==null,"plan");
        check(cache.preview(page("p",n),n,2)==null,"other snapshot with same IDs");
        check(cache.preview(p,n,30001)==null,"expired");
        check(cache.begin(target(p,node("foreign")))==null,"cross-session read");
        check(cache.begin(target(page("other",n),n))==null,"cross-page read");
        HistoryPreview.Read old=cache.begin(input);
        cache.begin(input).complete(history("sid","new"));
        old.complete(history("sid","old"));
        JSONObject preview=cache.preview(p,n,3);
        check(text(preview).equals("new"),"late reply");
        check(!preview.toString().contains("private"),"only displayable text");
        JSONObject fresh=page("p",node("sid"));
        cache.snapshot(snap(fresh),4);
        check(text(cache.preview(fresh,n,5)).equals("new"),"unchanged snapshot");
        check(cache.preview(p,n,5)==null,"stale page");
        cache.begin(input).complete(history("wrong","foreign"));
        check(!text(cache.preview(fresh,n,5)).equals("foreign"),"invalid history");
        cache.begin(input).complete(history("sid","old"));
        JSONObject changed=page("p",node("new"));
        cache.snapshot(snap(changed),6);
        check(cache.preview(changed,node("new"),6)==null,"same text carried across session replacement");
        cache.snapshot(snap(changed),7);
        check(cache.preview(changed,node("new"),7)==null,"repeated poll cannot legitimize stale text");
        cache.snapshot(snap(p),7);
        check(cache.preview(p,n,7)==null,"rebound node");
        cache.begin(input).complete(history("sid","verified"));
        check(text(cache.preview(p,n,7)).equals("verified"),"fresh session read after replacement");
        HistoryPreview.Read pending=cache.begin(input);
        cache.clear();
        check(cache.preview(p,n,8)==null,"revoked");
        cache.snapshot(snap(p),9);
        pending.complete(history("sid","old account"));
        check(text(cache.preview(p,n,9)).equals("snapshot"),"late prior grant");
        JSONObject duplicate=page("p",n);
        duplicate.getJSONArray("nodes").put(node("sid"));
        cache.snapshot(snap(duplicate),10);
        check(cache.preview(duplicate,n,10)==null,"ambiguous node");
        cache.snapshot(snap(p),11);
        cache.snapshot(snap(p).put("activePageId","invalid"),12);
        check(cache.preview(p,n,12)==null,"invalid snapshot");
        System.out.println("HistoryPreviewTest passed "+checks+" checks");
    }
}
