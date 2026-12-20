package app.mindflow.mobile;

import java.io.*;
import java.net.URL;
import java.security.cert.Certificate;
import java.util.concurrent.atomic.AtomicInteger;
import javax.net.ssl.HttpsURLConnection;
import org.json.*;
import static java.nio.charset.StandardCharsets.UTF_8;

/** Synthetic queue with a short preview and a separate full-text receipt. */
final class WithdrawRelay extends HttpsURLConnection {
    static final String PIN="c".repeat(64);
    static final String FIRST="a1".repeat(32);
    static final AtomicInteger writes=new AtomicInteger();
    static volatile String mode;
    static volatile boolean applied;
    static final java.util.concurrent.CountDownLatch release=new java.util.concurrent.CountDownLatch(1);
    private int status=200;
    static volatile Throwable failure;
    private final ByteArrayOutputStream sent=new ByteArrayOutputStream();
    private byte[] response;

    WithdrawRelay(URL url) { super(url); }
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
        if (status==0) throw new java.net.SocketTimeoutException("lost fixture receipt");
        return status;
    }
    public InputStream getErrorStream() { return new ByteArrayInputStream(response); }

    static void require(boolean ok,String reason) { if (!ok) throw new AssertionError(reason); }
    static final String FULL="  第一行\n\t"+"原始内容  ".repeat(22)+"\n末尾信息  ";

    private JSONObject snapshot(boolean foreign) throws JSONException {
        JSONObject item=new JSONObject().put("text","第一行 原始内容…").put("itemId",FIRST)
            .put("canWithdraw",true).put("canRemove",true);
        JSONObject node=new JSONObject().put("id","card").put("title","调研任务").put("runtime","direct")
            .put("agent","codex").put("host","测试设备").put("orcaSessionId",foreign?"other":"session")
            .put("liveState","working").put("canQueue",true).put("queueCount",applied?0:1);
        if (!applied) node.put("queueRevision",27).put("queueItems",new JSONArray().put(item));
        JSONObject page=new JSONObject().put("id","canvas").put("title","示例").put("nodes",new JSONArray().put(node));
        return new JSONObject().put("activePageId","canvas").put("connectionId",PIN).put("pages",new JSONArray().put(page));
    }

    private JSONObject reply() throws Exception {
        JSONObject ok=new JSONObject().put("ok",true);
        String path=url.getPath();
        if (path.endsWith("/login")) return ok.put("username","fixture").put("token","offline-test")
            .put("expiresAt",System.currentTimeMillis()+3600000);
        if (path.endsWith("/devices")) return ok.put("devices",new JSONArray().put(
            new JSONObject().put("id","hub").put("name","测试设备").put("label","示例")));
        if (path.endsWith("/stable.json")) return new JSONObject().put("versionCode",1);
        JSONObject body=new JSONObject(sent.toString("UTF-8")).getJSONObject("body");
        JSONObject in=body.getJSONObject("input");
        String op=body.getString("name");
        if (op.equals("mindflow.getSnapshot")) return ok.put("output",snapshot(false));
        require("canvas".equals(in.getString("pageId")) && "card".equals(in.getString("nodeId"))
            && "session".equals(in.getString("expectedSessionId")),"wrong binding");
        if (op.equals("mindflow.readChat")) return ok.put("output",new JSONObject()
            .put("orcaSessionId","session").put("state","working").put("entries",new JSONArray()
                .put(new JSONObject().put("ordinal",1).put("kind","message").put("role","assistant").put("text","原卡历史"))));
        require(op.equals("mindflow.queue") && in.length()==6 && "withdraw".equals(in.opt("op"))
            && FIRST.equals(in.opt("itemId")) && in.getLong("expectedQueueRevision")==27,"unexpected write");
        require(writes.incrementAndGet()==1,"duplicate write");
        require(release.await(10,java.util.concurrent.TimeUnit.SECONDS),"timeout waiting for test");
        if ("lost".equals(mode)) status=0;
        else applied=true;
        JSONObject output=new JSONObject().put("snapshot",snapshot("changed".equals(mode)));
        if (!"missing".equals(mode)) output.put("withdrawnText",FULL);
        return ok.put("output",output);
    }
}
