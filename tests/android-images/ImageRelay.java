package app.mindflow.mobile;

import android.graphics.*;
import android.util.Base64;
import java.io.*;
import java.net.URL;
import java.security.cert.Certificate;
import javax.net.ssl.HttpsURLConnection;
import org.json.*;
import static java.nio.charset.StandardCharsets.UTF_8;

/** No network permission. The fake relay accepts only the fixture page, card and thread. */
final class ImageRelay extends HttpsURLConnection {
    static String mode;
    static volatile String expectedColors,expectedPrompt;
    static volatile int attempts,accepted,queuedPhotos;
    static volatile boolean loseReceipt,revoked;
    static volatile Throwable failure;
    static final String MINI="a".repeat(64);
    private final ByteArrayOutputStream sent=new ByteArrayOutputStream();
    private byte[] response;
    private int status=200;
    public InputStream getErrorStream() { return new ByteArrayInputStream(response); }

    ImageRelay(URL url) { super(url); }
    public void connect() {}
    public void disconnect() {}
    public boolean usingProxy() { return false; }
    public Certificate[] getLocalCertificates() { return null; }
    public Certificate[] getServerCertificates() { return null; }
    public String getCipherSuite() { return "fixture"; }
    public OutputStream getOutputStream() { return sent; }
    public String getContentType() { return "application/json"; }
    public long getContentLengthLong() { return -1; }
    public InputStream getInputStream() { return new ByteArrayInputStream(response); }
    public int getResponseCode() throws IOException {
        try {
            JSONObject output=reply();
            if (output==null) throw new IOException("simulated lost receipt");
            response=output.toString().getBytes(UTF_8);
            return status;
        } catch (IOException e) { throw e; }
        catch (Throwable t) { failure=t; throw new IOException("unexpected fixture request"); }
    }

    static void check(boolean ok,String message) { if (!ok) throw new AssertionError(message); }
    static boolean queue() { return mode.equals("queue"); }
    static boolean transfer() { return mode.equals("handoff") && accepted==0; }
    static String sid(String card) { return card.equals("other")?"other-thread":mode.equals("handoff") && accepted>0?"new-thread":"first-thread"; }

    private JSONObject card(String id,boolean allowed) throws JSONException {
        boolean busy=allowed && queue();
        JSONObject n=new JSONObject().put("id",id).put("title",allowed?"色彩校对":"只读图片权限测试")
            .put("agent","codex").put("runtime","direct").put("host","Mini").put("model","demo")
            .put("workerId",MINI).put("effort","medium").put("backgroundBrowser",false)
            .put("orcaSessionId",sid(id)).put("liveState",busy?"working":"idle")
            .put("canConfigureExecution",true).put("canSendImages",allowed)
            .put("canQueue",busy).put("queueCount",busy?accepted:0);
        if (busy) n.put("queuedImageCount",queuedPhotos);
        if (revoked) n.remove("canSendImages");
        if (allowed && transfer()) n.put("executionPending",true);
        return n;
    }

    private JSONObject snapshot() throws JSONException {
        JSONObject page=new JSONObject().put("id","canvas").put("title","图片测试")
            .put("nodes",new JSONArray().put(card("card",true)).put(card("other",false)));
        return new JSONObject().put("activePageId","canvas").put("pages",new JSONArray().put(page));
    }

    private JSONObject catalog() throws JSONException {
        JSONObject model=new JSONObject().put("model","demo").put("label","Demo")
            .put("efforts",new JSONArray().put("medium").put("high"));
        JSONObject worker=new JSONObject().put("workerId",MINI).put("label","Mini").put("online",true)
            .put("ready",true).put("backgroundBrowser",true).put("models",new JSONArray().put(model));
        return new JSONObject().put("workerId",MINI).put("model","demo").put("effort","medium")
            .put("backgroundBrowser",false).put("workers",new JSONArray().put(worker)).put("affectedCount",1);
    }

    private void verify(JSONObject input) throws Exception {
        check(expectedColors!=null && expectedPrompt.equals(input.optString("promptOverride")),"unexpected send or prompt");
        check(!input.optString("requestId").isEmpty() && "direct".equals(input.optString("runtime")),"send binding");
        JSONArray images=input.getJSONArray("images");
        check(images.length()==expectedColors.length() && images.length()>0 && images.length()<=4,"lost or extra image");
        int total=0;
        for (int i=0;i<images.length();i++) {
            JSONObject item=images.getJSONObject(i);
            String mime=item.getString("mimeType"),uri=item.getString("dataUrl"),name=item.getString("name");
            check(mime.equals("image/jpeg") || mime.equals("image/png"),"invalid MIME");
            check(name.matches("image-[1-4]"+(mime.equals("image/png")?"[.]png":"[.]jpg")),"unexpected filename");
            String prefix="data:"+mime+";base64,";
            check(uri.startsWith(prefix),"invalid data URI");
            byte[] bytes=Base64.decode(uri.substring(prefix.length()),Base64.NO_WRAP);
            total+=bytes.length;
            check(bytes.length<=1048576 && total<=2097152,"compressed image limit");
            BitmapFactory.Options options=new BitmapFactory.Options();
            options.inSampleSize=4;
            Bitmap image=BitmapFactory.decodeByteArray(bytes,0,bytes.length,options);
            check(image!=null && mime.equals(options.outMimeType),"undecodable image or wrong type");
            int pixel=image.getPixel(image.getWidth()/2,image.getHeight()/2);
            image.recycle();
            int delta=Color.blue(pixel)-Color.red(pixel);
            check(expectedColors.charAt(i)=='A'?delta>70:delta< -70,"image order or content changed");
        }
    }

    private JSONObject reply() throws Exception {
        String path=url.getPath();
        JSONObject result=new JSONObject().put("ok",true);
        if (path.endsWith("/login")) return result.put("username","fixture").put("token","offline-test")
            .put("expiresAt",System.currentTimeMillis()+3600000);
        if (path.endsWith("/devices")) return result.put("devices",new JSONArray().put(
            new JSONObject().put("id","hub").put("name","测试服务器").put("label","图片测试")));
        if (path.endsWith("/stable.json")) return new JSONObject().put("versionCode",1);
        JSONObject envelope=new JSONObject(sent.toString("UTF-8"));
        check(path.endsWith("/request") && envelope.getString("deviceId").equals("hub"),"wrong device");
        JSONObject body=envelope.getJSONObject("body"),input=body.getJSONObject("input");
        String op=body.getString("name");
        if (op.equals("mindflow.getSnapshot")) return result.put("output",snapshot().put("connectionId","c".repeat(64)));
        String id=input.getString("nodeId");
        check("canvas".equals(input.getString("pageId")) && ("card".equals(id)||"other".equals(id))
            && sid(id).equals(input.getString("expectedSessionId")),"wrong target");
        switch (op) {
            case "mindflow.readChat":
                if (input.has("imageId")) {
                    JSONObject image=ImageHistory.fetch(input);
                    if (image!=null) return result.put("output",image);
                    status=404;
                    return new JSONObject().put("ok",false).put("error","图片不存在");
                }
                if (mode.startsWith("earlier") && input.has("historyToken")) return result.put("output",ImageHistory.earlier(input));
                JSONObject entry=new JSONObject().put("ordinal",1).put("role","assistant").put("kind","message")
                    .put("text",id.equals("other")?"独立任务":"请提供色卡样本");
                JSONArray entries=new JSONArray().put(entry);
                if (id.equals("card")) ImageHistory.append(entries);
                JSONObject head=new JSONObject().put("orcaSessionId",sid(id))
                    .put("state",queue()?"working":"idle").put("entries",entries);
                if (mode.startsWith("earlier") && id.equals("card")) {
                    ImageHistory.recent.incrementAndGet();
                    boolean advanced=ImageHistory.pages.get()>0;
                    JSONArray live=new JSONArray();
                    for (int i=advanced?24:23;i<52;i++) live.put(new JSONObject().put("ordinal",i)
                        .put("role","assistant").put("text","同步记录 "+i));
                    head.put("entries",live.put(entry.put("ordinal",52)));
                    head.put("olderToken",advanced?ImageHistory.NEW:ImageHistory.FIRST);
                }
                return result.put("output",head);
            case "mindflow.executionCatalog": return result.put("output",catalog());
            case "mindflow.runNode":
                check(id.equals("card"),"sent to other card");
                verify(input);
                attempts++;
                if (loseReceipt) { loseReceipt=false; return null; }
                if (queue()) queuedPhotos+=input.getJSONArray("images").length();
                ImageHistory.record(input);
                expectedColors=null;
                accepted++;
                return result.put("output",snapshot().put("dispatchQueued",queue()));
            default: throw new AssertionError("unexpected operation");
        }
    }
}
