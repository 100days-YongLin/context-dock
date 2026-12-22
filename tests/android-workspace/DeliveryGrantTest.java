package app.mindflow.mobile;

import org.json.JSONArray;
import org.json.JSONObject;

public final class DeliveryGrantTest {
    static int checks;
    private static void check(boolean ok) {
        if (!ok) throw new AssertionError("delivery check "+(checks+1));
        checks++;
    }
    private static DeliveryGrant grant(JSONObject row) {
        return DeliveryGrant.from("workspace","owner","link",row);
    }
    public static void main(String[] args) throws Exception {
        JSONObject hub=new JSONObject().put("id","hub.fake").put("name","摘要.PDF").put("source","hub");
        JSONObject chat=new JSONObject().put("files",new JSONArray().put(hub));
        DeliveryGrant g=grant(hub);
        check(g!=null && g.key.matches("[a-f0-9]{64}") && g.size==-1);
        check(g.accepts(DeliveryGrant.MAX) && !g.accepts(DeliveryGrant.MAX+1));
        check(g.matches("workspace","owner","link",new JSONObject(chat.toString())));
        check(!g.matches("other","owner","link",chat));
        check(!g.matches("workspace","other","link",chat));
        check(!g.matches("workspace","owner","other",chat));
        check(!g.matches("workspace","owner","link",new JSONObject().put("fileHint","摘要.PDF")));
        chat.getJSONArray("files").put(hub);
        check(!g.matches("workspace","owner","link",chat));
        chat.getJSONArray("files").remove(1);
        hub.put("name","other.pdf");
        check(!g.matches("workspace","owner","link",chat));
        hub.put("name","摘要.PDF").put("size",512);
        check(!g.matches("workspace","owner","link",chat));
        hub.remove("source");
        DeliveryGrant archive=grant(hub);
        check(archive.accepts(512) && !archive.accepts(511) && !archive.accepts(513));
        for (String bad:new String[]{"","../x.txt","x\\a.pdf","a\n.html","a\u202eb.pdf"})
            check(grant(hub.put("name",bad))==null);
        hub.put("name","readme.txt");
        for (Object bad:new Object[]{JSONObject.NULL, -1,DeliveryGrant.MAX+1,"512",1.2})
            check(grant(hub.put("size",bad))==null);
        hub.remove("size");
        check(grant(hub)==null);
        check(grant(null)==null);
        System.out.println("DeliveryGrantTest passed "+checks+" checks");
    }
}
