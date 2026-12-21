package app.mindflow.mobile;

import java.io.*;
import java.net.URL;
import java.security.cert.Certificate;
import java.util.concurrent.*;
import java.util.concurrent.atomic.AtomicInteger;
import javax.net.ssl.HttpsURLConnection;
import org.json.*;
import static java.nio.charset.StandardCharsets.UTF_8;

/** Synthetic mobile projection, including the opaque, session-bound worker handle. */
final class HistoryRelay extends HttpsURLConnection {
    static final String MINI="a".repeat(64), SOURCE="b".repeat(64);
    static final AtomicInteger catalogs=new AtomicInteger(),writes=new AtomicInteger(),runs=new AtomicInteger();
    static final CountDownLatch release=new CountDownLatch(1);
    static volatile String mode;
    static volatile int phase;
    static volatile Throwable failure;
    private final ByteArrayOutputStream sent=new ByteArrayOutputStream();
    private byte[] response;

    HistoryRelay(URL url) { super(url); }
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
        try { response=reply().toString().getBytes(UTF_8); return 200; }
        catch (Throwable t) { failure=t; throw new IOException(t); }
    }

    static void require(boolean ok,String reason) { if (!ok) throw new AssertionError(reason); }

    static boolean direct() { return mode.equals("direct"); }
    static boolean old() { return mode.equals("legacy") || mode.equals("same-old"); }
    static boolean authorized() { return !old() && !direct(); }
    static String sid() { return phase==2 && !direct()?"new-thread":"old-thread"; }
    static String state() { return phase==0 && authorized() && !mode.equals("online")?"offline":"idle"; }

    private JSONObject device(String id) throws JSONException {
        return new JSONObject().put("id",id).put("name","调研电脑").put("label","示例");
    }

    private JSONObject snapshot() throws JSONException {
        boolean legacy=!direct() && !mode.equals("offline") && phase==0;
        JSONObject node=new JSONObject().put("id","card").put("title","调研任务")
            .put("runtime",legacy?"orca":"direct").put("agent","codex")
            .put("model","fixture-model").put("backgroundBrowser",false)
            .put("effort","medium").put("host",phase==0 || direct()?"原设备":"Mini")
            .put("queueCount",0).put("orcaSessionId",sid()).put("liveState",state());
        if (authorized()) node.put("canConfigureExecution",true);
        if (phase==1) node.put("executionPending",true).put("workerId",MINI);
        JSONObject page=new JSONObject().put("id","canvas").put("title","示例").put("nodes",new JSONArray().put(node));
        return new JSONObject().put("activePageId","canvas").put("pages",new JSONArray().put(page));
    }

    private JSONObject catalog() throws JSONException {
        JSONObject old=new JSONObject().put("workerId",SOURCE).put("label","原设备").put("online",false)
            .put("ready",false).put("reason","设备离线或心跳过期").put("models",new JSONArray());
        JSONObject model=new JSONObject().put("model","fixture-model")
            .put("label","示例模型").put("efforts",new JSONArray().put("medium"));
        JSONObject mini=new JSONObject().put("workerId",MINI).put("label","Mini").put("online",true)
            .put("ready",!mode.equals("unready")).put("reason",mode.equals("unready")?"Codex 尚未登录":"")
            .put("backgroundBrowser",false).put("models",new JSONArray().put(model));
        JSONObject settings=new JSONObject().put("workerId",phase==0?SOURCE:MINI)
            .put("model","fixture-model").put("effort","medium").put("backgroundBrowser",false);
        return settings.put("workers",new JSONArray().put(old).put(mini)).put("affectedCount",1);
    }

    private JSONObject reply() throws Exception {
        JSONObject result=new JSONObject().put("ok",true);
        String path=url.getPath();
        if (path.endsWith("/login")) return result.put("username","fixture").put("token","offline-test")
            .put("expiresAt",System.currentTimeMillis()+3600000);
        String target=old()?"old":"hub";
        if (path.endsWith("/devices")) return result.put("devices",mode.startsWith("same-")
            ?new JSONArray().put(device("old")).put(device("hub")):new JSONArray().put(device(target)));
        if (path.endsWith("/stable.json")) return new JSONObject().put("versionCode",1);
        JSONObject envelope=new JSONObject(sent.toString("UTF-8"));
        require(path.endsWith("/request") && envelope.getString("deviceId").equals(target),"wrong destination");
        JSONObject body=envelope.getJSONObject("body"),input=body.getJSONObject("input");
        String op=body.getString("name");
        if (op.equals("mindflow.getSnapshot")) return result.put("output",snapshot().put("connectionId",(old()?"d":"c").repeat(64)));
        require("canvas".equals(input.getString("pageId")) && "card".equals(input.getString("nodeId")),"target");
        String sid=input.getString("expectedSessionId");
        require(sid().equals(sid),"wrong SID");
        switch (op) {
            case "mindflow.readChat":
                JSONArray entries=new JSONArray().put(message(phase==2?-1:1,"原卡历史"));
                if (phase==2) entries.put(message(2,direct()?"直连回执":"新线程正文"));
                return result.put("output",new JSONObject().put("orcaSessionId",sid)
                    .put("state",state()).put("entries",entries));
            case "mindflow.executionCatalog":
                require(authorized() && (input.length()==3 || input.length()==4 && "antigravity".equals(input.opt("agent"))),"catalog payload");
                if (catalogs.incrementAndGet()==1) require(release.await(12,TimeUnit.SECONDS),"blocked history");
                return result.put("output",catalog());
            case "mindflow.configureExecution":
                require(authorized() && !mode.equals("unready") && writes.incrementAndGet()==1 && phase==0 && input.length()==8,"unexpected config");
                require(MINI.equals(input.getString("workerId")) && "fixture-model".equals(input.getString("model"))
                    && "medium".equals(input.getString("effort")) && !input.getBoolean("backgroundBrowser")
                    && !input.getBoolean("includeChildren"),"option not from catalog");
                phase=1;
                return result.put("output",snapshot().put("affectedCount",1));
            case "mindflow.runNode":
                require((direct()?phase==0:phase==1) && runs.incrementAndGet()==1 && input.length()==6 && "direct".equals(input.getString("runtime"))
                    && !input.getString("requestId").isEmpty() && input.getString("promptOverride").equals("继续调研"),"unsafe send");
                phase=2;
                return result.put("output",snapshot().put("dispatchQueued",false));
            default: throw new AssertionError("unexpected operation");
        }
    }

    private JSONObject message(int ordinal,String text) throws JSONException {
        return new JSONObject().put("ordinal",ordinal).put("role","assistant").put("kind","message").put("text",text);
    }
}
