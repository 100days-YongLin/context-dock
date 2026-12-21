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

    static void seed(boolean blue,byte[] bytes) {
        switch (mode) {
            case "night", "missing", "foreign", "late", "oversize", "mime" ->
                data.put(blue?A:B,(blue?"data:image/png;base64,":"data:image/jpeg;base64,")+
                    android.util.Base64.encodeToString(bytes,android.util.Base64.NO_WRAP));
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

    static JSONObject fetch(JSONObject in) throws Exception {
        String id=in.getString("imageId");
        check("card".equals(in.getString("nodeId")) && id.matches("[a-f0-9]{64}") && data.containsKey(id)
            && (id.equals(A) || mode.equals("history") || mode.equals("night")),"unadvertised image");
        check(in.length()==4,"unexpected image fields");
        requests.incrementAndGet();
        if (mode.equals("missing")) return null;
        if (mode.equals("late")) check(release.await(12,TimeUnit.SECONDS),"late response not released");
        String uri=data.get(id);
        if (mode.equals("oversize")) {
            byte[] bytes=android.util.Base64.decode(uri.substring(uri.indexOf(',')+1),android.util.Base64.NO_WRAP);
            uri="data:image/png;base64,"+android.util.Base64.encodeToString(
                java.util.Arrays.copyOf(bytes,1048577),android.util.Base64.NO_WRAP);
        }
        if (mode.equals("mime")) uri=uri.replace("image/png","image/jpeg");
        JSONObject result=new JSONObject().put("pageId","canvas").put("nodeId","card")
            .put("orcaSessionId",mode.equals("foreign")?"another-thread":sid("card"))
            .put("imageId",id).put("dataUrl",uri);
        returned=true;
        return result;
    }
}
