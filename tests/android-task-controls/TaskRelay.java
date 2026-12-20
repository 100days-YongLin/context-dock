package app.mindflow.mobile;

import java.io.*;
import java.net.URL;
import java.security.cert.Certificate;
import java.util.concurrent.*;
import java.util.concurrent.atomic.AtomicInteger;
import javax.net.ssl.HttpsURLConnection;
import org.json.*;
import static java.nio.charset.StandardCharsets.UTF_8;

/** A single synthetic workspace per instrumentation process. No real network permission. */
final class TaskRelay extends HttpsURLConnection {
    static final String ORIGINAL="调研任务", DRAFT="尚未发送的草稿", TITLE="春季调研";
    static final String SID="fixture-source", PIN="a".repeat(64);
    static final CountDownLatch arrived=new CountDownLatch(1), release=new CountDownLatch(1);
    static final AtomicInteger writes=new AtomicInteger();
    static volatile String mode;
    static volatile boolean applied;
    static volatile Throwable failure;
    private final ByteArrayOutputStream sent=new ByteArrayOutputStream();
    private byte[] response;

    TaskRelay(URL url) { super(url); }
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
    public synchronized int getResponseCode() throws IOException {
        if (response==null) {
            try { response=reply().toString().getBytes(UTF_8); }
            catch (Throwable t) { failure=t; throw new IOException(t); }
        }
        return 200;
    }
    static void check(boolean ok,String why) { if (!ok) throw new AssertionError(why); }
    static volatile String requestId;
    static volatile boolean retryAllowed;
    static boolean retry() { return "retry".equals(mode); }
    static String operation() { return retry()?"child":"sibling-root".equals(mode)?"sibling":mode; }
    static boolean rename() { return "rename".equals(mode); }
    static String sourceParent() { return "sibling-root".equals(mode)?"":"root"; }

    private JSONObject node(String id,String title,String parent,String sid) throws JSONException {
        JSONObject n=new JSONObject().put("id",id).put("title",title).put("parentId",parent.isEmpty()?JSONObject.NULL:parent)
            .put("runtime","direct").put("agent","codex").put("model","fixture")
            .put("host","示例电脑").put("queueCount",0).put("liveState","idle").put("orcaSessionId",sid);
        if (!"legacy".equals(mode)) {
            boolean editable=id.equals("source") && !"denied".equals(mode);
            n.put("canCreateChild",editable).put("canCreateSibling",editable).put("canRenameTask",editable)
                .put("taskAgents",editable?new JSONArray().put("codex"):new JSONArray());
        }
        return n;
    }

    private JSONObject snapshot() throws JSONException {
        boolean changed=applied;
        JSONArray nodes=new JSONArray().put(node("root","调研计划","","fixture-root"))
            .put(node("source",changed && rename()?TITLE:ORIGINAL,sourceParent(),SID));
        if (changed && !rename()) nodes.put(node("created",TITLE,"child".equals(operation())?"source":sourceParent(),""));
        JSONObject page=new JSONObject().put("id","canvas").put("title","示例").put("nodes",nodes);
        return new JSONObject().put("connectionId",PIN).put("activePageId","canvas")
            .put("pages",new JSONArray().put(page));
    }

    private JSONObject reply() throws Exception {
        JSONObject ok=new JSONObject().put("ok",true);
        String path=url.getPath();
        if (path.endsWith("/login")) return ok.put("username","fixture").put("token","test-only")
            .put("expiresAt",System.currentTimeMillis()+3600000);
        if (path.endsWith("/devices")) return ok.put("devices",new JSONArray().put(
            new JSONObject().put("id","hub").put("name","示例电脑").put("label","示例")));
        if (path.endsWith("/stable.json")) return new JSONObject().put("versionCode",1);
        JSONObject envelope=new JSONObject(sent.toString("UTF-8"));
        check(path.endsWith("/request") && "hub".equals(envelope.getString("deviceId")),"wrong destination");
        JSONObject body=envelope.getJSONObject("body"), input=body.getJSONObject("input");
        String op=body.getString("name");
        if (op.equals("mindflow.getSnapshot")) return ok.put("output",snapshot());
        check("canvas".equals(input.getString("pageId")),"page");
        String id=input.getString("nodeId");
        if (op.equals("mindflow.readChat")) {
            check("source".equals(id) || ("created".equals(id) && applied && !rename()),"unexpected chat");
            String sid="source".equals(id)?SID:"";
            check(sid.equals(input.getString("expectedSessionId")),"chat owner");
            JSONArray messages=new JSONArray();
            if (!sid.isEmpty()) messages.put(new JSONObject().put("ordinal",1).put("role","assistant")
                .put("kind","message").put("text","原卡历史"));
            return ok.put("output",new JSONObject().put("orcaSessionId",sid).put("state","idle").put("entries",messages));
        }
        check(op.equals("mindflow.manageTask"),"unexpected action, possible draft submission");
        int attempt=writes.incrementAndGet();
        check(attempt==1 || (retry() && attempt==2 && retryAllowed),"duplicate manageTask");
        check("source".equals(id) && SID.equals(input.getString("expectedSessionId")),"source binding");
        check((input.length()==6 && !input.has("agent") || input.length()==7 && !rename()
            && "codex".equals(input.opt("agent"))) && operation().equals(input.opt("op")) && TITLE.equals(input.opt("title")),"operation or title");
        check(input.opt("requestId") instanceof String key && !key.trim().isEmpty(),"requestId");
        if (attempt==1) requestId=input.getString("requestId");
        else check(requestId.equals(input.getString("requestId")),"retry changed requestId");
        arrived.countDown();
        check(release.await(10,TimeUnit.SECONDS),"reply latch");
        if (retry() && attempt==1)
            return ok.put("output",new JSONObject().put("taskId","unknown").put("snapshot",snapshot()));
        applied=true;
        return ok.put("output",new JSONObject().put("taskId",rename()?"source":"created").put("snapshot",snapshot()));
    }
}
