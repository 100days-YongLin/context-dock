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
final class ExecutionRelay extends HttpsURLConnection {
    static final String MINI="a".repeat(64), SOURCE="b".repeat(64);
    static final AtomicInteger catalogs=new AtomicInteger(),writes=new AtomicInteger(),runs=new AtomicInteger();
    static final CountDownLatch release=new CountDownLatch(1);
    static volatile String mode;
    static volatile int phase;
    static volatile Throwable failure;
    private final ByteArrayOutputStream sent=new ByteArrayOutputStream();
    private byte[] response;

    ExecutionRelay(URL url) { super(url); }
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

    private JSONObject snapshot() throws JSONException {
        boolean legacy=mode.equals("legacy") || mode.equals("raw");
        JSONObject node=new JSONObject().put("id","card").put("title","调研任务")
            .put("runtime",legacy && (phase==0 || phase==1 && mode.equals("raw"))?"orca":"direct")
            .put("agent","codex").put("model","fixture-model").put("backgroundBrowser",false)
            .put("effort","medium").put("host",phase==0?"原设备":"Mini")
            .put("canConfigureExecution",true).put("queueCount",0)
            .put("orcaSessionId",phase==2?"new-thread":"old-thread")
            .put("liveState",phase==0 || mode.equals("raw") && phase==1?"offline":"idle");
        if (phase==1) node.put("executionPending",true).put(mode.equals("raw")?"executionWorkerId":"workerId",MINI);
        if (phase==1 && mode.equals("uncertain")) {
            node.remove("canConfigureExecution");
            node.put("blocked",true).put("sessionBlocked",true).put("guidance","接手结果未确认");
        }
        if (mode.equals("revoked")) node.put("canConfigureExecution",false);
        JSONObject page=new JSONObject().put("id","canvas").put("title","示例").put("nodes",new JSONArray().put(node));
        return new JSONObject().put("activePageId","canvas").put("pages",new JSONArray().put(page));
    }

    private JSONObject catalog() throws JSONException {
        JSONObject old=new JSONObject().put("workerId",SOURCE).put("label","原设备").put("online",false)
            .put("ready",false).put("reason","设备离线或心跳过期").put("models",new JSONArray());
        JSONObject model=new JSONObject().put(mode.equals("raw")?"id":"model","fixture-model")
            .put("label","示例模型").put("efforts",new JSONArray().put("medium"));
        JSONObject mini=new JSONObject().put("workerId",MINI).put("label","Mini").put("online",true)
            .put("ready",!mode.equals("unready")).put("reason","Codex 尚未登录")
            .put("backgroundBrowser",false).put("models",new JSONArray().put(model));
        JSONObject settings=new JSONObject().put("workerId",phase==0 || mode.equals("wrongWorker")?SOURCE:MINI)
            .put("model","fixture-model").put("effort","medium").put("backgroundBrowser",false);
        JSONObject view=mode.equals("raw")?new JSONObject().put("effective",settings):settings;
        return view.put("workers",new JSONArray().put(old).put(mini)).put("affectedCount",1);
    }

    private JSONObject reply() throws Exception {
        JSONObject result=new JSONObject().put("ok",true);
        String path=url.getPath();
        if (path.endsWith("/login")) return result.put("username","fixture").put("token","offline-test")
            .put("expiresAt",System.currentTimeMillis()+3600000);
        if (path.endsWith("/devices")) return result.put("devices",new JSONArray().put(
            new JSONObject().put("id","hub").put("name","测试服务器").put("label","示例")));
        if (path.endsWith("/stable.json")) return new JSONObject().put("versionCode",1);
        JSONObject envelope=new JSONObject(sent.toString("UTF-8"));
        require(path.endsWith("/request") && envelope.getString("deviceId").equals("hub"),"wrong destination");
        JSONObject body=envelope.getJSONObject("body"),input=body.getJSONObject("input");
        String op=body.getString("name");
        if (op.equals("mindflow.getSnapshot")) return result.put("output",snapshot().put("connectionId","c".repeat(64)));
        require("canvas".equals(input.getString("pageId")) && "card".equals(input.getString("nodeId")),"target");
        String sid=input.getString("expectedSessionId");
        require((phase==2?"new-thread":"old-thread").equals(sid),"wrong SID");
        switch (op) {
            case "mindflow.readChat":
                JSONArray entries=new JSONArray().put(message(phase==2?-1:1,"原卡历史"));
                if (phase==2) entries.put(message(2,"新线程正文"));
                return result.put("output",new JSONObject().put("orcaSessionId",sid)
                    .put("state",phase==0 || phase==1 && mode.equals("raw")?"offline":"idle").put("entries",entries));
            case "mindflow.executionCatalog":
                require(input.length()==3,"catalog payload");
                if (catalogs.incrementAndGet()==1) require(release.await(12,TimeUnit.SECONDS),"blocked history");
                return result.put("output",catalog());
            case "mindflow.configureExecution":
                require(writes.incrementAndGet()==1 && phase==0 && input.length()==8,"unexpected config");
                require(MINI.equals(input.getString("workerId")) && "fixture-model".equals(input.getString("model"))
                    && "medium".equals(input.getString("effort")) && !input.getBoolean("backgroundBrowser")
                    && !input.getBoolean("includeChildren"),"option not from catalog");
                phase=1;
                return result.put("output",snapshot().put("affectedCount",1));
            case "mindflow.runNode":
                require(phase==1 && runs.incrementAndGet()==1 && input.length()==6 && "direct".equals(input.getString("runtime"))
                    && !input.getString("requestId").isEmpty() && input.getString("promptOverride").equals("继续调研"),"unsafe send");
                if (!mode.equals("stale")) phase=2;
                return result.put("output",snapshot().put("dispatchQueued",false));
            default: throw new AssertionError("unexpected operation");
        }
    }

    private JSONObject message(int ordinal,String text) throws JSONException {
        return new JSONObject().put("ordinal",ordinal).put("role","assistant").put("kind","message").put("text",text);
    }
}
