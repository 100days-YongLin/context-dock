package app.mindflow.mobile;

import java.util.concurrent.*;
import java.util.concurrent.atomic.AtomicInteger;
import org.json.*;
import static app.mindflow.mobile.ImageRelay.*;

/** Messages carry opaque handles, never image bytes. Unknown handles and writes fail the fixture. */
final class ImageHistory {
    private static final String A="a3".repeat(32), B="b9".repeat(32);
    static final AtomicInteger requests=new AtomicInteger();
    static final CountDownLatch release=new CountDownLatch(1);
    static volatile boolean returned;
    private static final ConcurrentMap<String,String> data=new ConcurrentHashMap<>();
    static final String CAPTION="核对蓝色色卡";

    static boolean seed(boolean blue,byte[] bytes) {
        switch (mode) {
            case "earlier", "earlier-late", "night", "missing", "foreign", "late", "oversize", "mime" -> {
                data.put(blue?A:B,(blue?"data:image/png;base64,":"data:image/jpeg;base64,")+
                    android.util.Base64.encodeToString(bytes,android.util.Base64.NO_WRAP));
                return true;
            }
            default -> { return false; }
        }
    }

    static void record(JSONObject in) throws JSONException {
        if (mode.equals("history")) data.put(accepted==0?A:B,in.getJSONArray("images").getJSONObject(0).getString("dataUrl"));
    }

    private static JSONObject message(int ordinal,String text,String id) throws JSONException {
        JSONObject row=new JSONObject().put("ordinal",ordinal).put("kind","message").put("role","user")
            .put("text",text).put("imageCount",1);
        if (id!=null) row.put("imageIds",new JSONArray().put(id));
        return row;
    }

    static void append(JSONArray rows) throws JSONException {
        switch (mode) {
            case "history", "night" -> {
                if (data.containsKey(A)) rows.put(message(2,CAPTION,A));
                if (data.containsKey(B)) rows.put(message(3,"",B));
            }
            case "missing" -> {
                rows.put(message(2,"仅保留附图记录",null));
                rows.put(message(3,"图片已失效",A));
            }
            case "late", "foreign", "oversize", "mime" -> rows.put(message(2,"校对样例",A));
        }
    }

    static final String FIRST="older_0123456789", SECOND="next-page_123456", NEW="refreshed_123456";
    static final AtomicInteger recent=new AtomicInteger(),pages=new AtomicInteger();

    static JSONObject earlier(JSONObject input) throws Exception {
        int index=pages.incrementAndGet();
        check(input.length()==4 && "card".equals(input.get("nodeId")) && index<=2 &&
            (index==1?FIRST:SECOND).equals(input.get("historyToken")),"wrong history page");
        JSONObject result=new JSONObject().put("orcaSessionId",sid("card"));
        JSONArray entries=new JSONArray();
        if (index==1) {
            entries.put(message(2,"旧页色卡",A));
            for (int i=3;i<23;i++) entries.put(new JSONObject().put("ordinal",i)
                .put("role","assistant").put("text","旧页消息 "+i));
            result.put("olderToken",SECOND);
        } else entries.put(message(1,"",B));
        return result.put("entries",entries);
    }

    static JSONObject fetch(JSONObject in) throws Exception {
        String id=in.getString("imageId");
        check("card".equals(in.getString("nodeId")) && id.matches("[a-f0-9]{64}") && data.containsKey(id)
            && (id.equals(A) || mode.equals("history") || mode.equals("night") || mode.startsWith("earlier")),"unadvertised image");
        if (mode.startsWith("earlier")) check(in.length()==5 && (id.equals(A)?FIRST:SECOND).equals(in.get("historyToken")),
            "image used another page grant");
        else check(in.length()==4,"unexpected image fields");
        requests.incrementAndGet();
        if (mode.equals("missing")) return null;
        if (mode.equals("late") || mode.equals("earlier-late")) check(release.await(12,TimeUnit.SECONDS),"late response not released");
        String uri=data.get(id);
        if (mode.equals("oversize") || mode.equals("night") && id.equals(A)) {
            byte[] bytes=android.util.Base64.decode(uri.substring(uri.indexOf(',')+1),android.util.Base64.NO_WRAP);
            uri="data:image/png;base64,"+android.util.Base64.encodeToString(
                java.util.Arrays.copyOf(bytes,5*1024*1024+(mode.equals("oversize")?1:0)),android.util.Base64.NO_WRAP);
        }
        if (mode.equals("mime")) uri=uri.replace("image/png","image/jpeg");
        JSONObject result=new JSONObject().put("pageId","canvas").put("nodeId","card")
            .put("orcaSessionId",mode.equals("foreign")?"another-thread":sid("card"))
            .put("imageId",id).put("dataUrl",uri);
        returned=true;
        return result;
    }
}
