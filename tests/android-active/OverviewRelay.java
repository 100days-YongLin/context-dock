package app.mindflow.mobile;

import java.io.*;
import java.net.URL;
import java.security.cert.Certificate;
import java.util.concurrent.atomic.AtomicInteger;
import javax.net.ssl.HttpsURLConnection;
import org.json.*;
import static java.nio.charset.StandardCharsets.UTF_8;

/** Isolated HTTPS transport. Serve only projected snapshots and the one authorized test conversation. */
final class OverviewRelay extends HttpsURLConnection {
    static volatile String version="base",active="";
    static volatile boolean rebindOnSwitch,expireOnSwitch,rotated;
    static final AtomicInteger snapshots=new AtomicInteger(),reads=new AtomicInteger();
    static final java.util.List<String> visited=new java.util.concurrent.CopyOnWriteArrayList<>();
    static volatile Throwable failure;
    private final ByteArrayOutputStream sent=new ByteArrayOutputStream();
    private byte[] response;

    OverviewRelay(URL url) { super(url); }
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
            response=reply().toString().getBytes(UTF_8);
        } catch (Throwable t) { failure=t; throw new IOException(t); }
        return 200;
    }
    static void require(boolean ok,String reason) { if (!ok) throw new AssertionError(reason); }

    private JSONObject reply() throws Exception {
        JSONObject ok=new JSONObject().put("ok",true);
        String path=url.getPath();
        if (path.endsWith("/login")) return ok.put("username","fixture").put("token","offline-test")
            .put("expiresAt",System.currentTimeMillis()+3600000);
        if (path.endsWith("/devices")) return ok.put("devices",new JSONArray().put(
            new JSONObject().put("id","hub").put("name","测试设备").put("label","示例")));
        if (path.endsWith("/stable.json")) return new JSONObject().put("versionCode",1);
        JSONObject envelope=new JSONObject(sent.toString("UTF-8"));
        require(path.endsWith("/request") && "hub".equals(envelope.getString("deviceId")),"wrong device");
        JSONObject body=envelope.getJSONObject("body"),in=body.getJSONObject("input");
        String op=body.getString("name");
        if (op.equals("mindflow.getSnapshot")) {
            String id=in.optString("pageId",active.isEmpty()?"A":active);
            require(in.length()==(in.has("pageId")?1:0),"unexpected snapshot inputs");
            if (rebindOnSwitch && id.equals("B") && version.equals("base")) version="rebound";
            if(expireOnSwitch && id.equals("B") && !active.equals("B")) version="expired";
            boolean legacy=version.equals("legacy");
            JSONObject data=new JSONObject(Scenario.data((legacy?"paused":version)+id)).put("connectionId",(rotated?"d":"c").repeat(64));
            if (legacy) data.remove("activeOverview");
            if (!active.equals(id)) visited.add(id);
            active=id;
            snapshots.incrementAndGet();
            return ok.put("output",data);
        }
        require(op.equals("mindflow.readChat"),"unexpected write or operation");
        require(!rebindOnSwitch && !rotated && (version.equals("base") || version.equals("shifted")) && active.equals("B") && in.getString("pageId").equals(active)
            && in.getString("nodeId").equals("shared")
            && in.getString("expectedSessionId").equals("sid-B-shared"),"cross-canvas history");
        reads.incrementAndGet();
        JSONObject entry=new JSONObject().put("ordinal",1).put("role","assistant").put("kind","message")
            .put("text","交付组专属正文");
        return ok.put("output",new JSONObject().put("orcaSessionId","sid-B-shared").put("state","waiting")
            .put("entries",new JSONArray().put(entry)));
    }
}
