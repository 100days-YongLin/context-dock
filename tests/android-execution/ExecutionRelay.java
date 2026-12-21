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
    private int code=200;
    public InputStream getErrorStream() { return getInputStream(); }
    public int getResponseCode() throws IOException {
        try {
            response=reply().toString().getBytes(UTF_8);
            if (mode.equals("engine403") && sent.toString("UTF-8").contains("antigravity")) return 403;
            return code;
        }
        catch (Throwable t) { failure=t; throw new IOException(t); }
    }

    static void require(boolean ok,String reason) { if (!ok) throw new AssertionError(reason); }

    static boolean engine() { return mode.startsWith("engine"); }
    static String targetAgent() { return mode.equals("engineGPT")?"codex":"antigravity"; }
    static String current() { return phase==0?(mode.equals("engineGPT")?"antigravity":"codex"):targetAgent(); }
    static String model(String a) { return a.equals("codex")?"gpt-test":"gemini-test"; }
    static String effort(String a) { return mode.equals("engineEmpty")?"":a.equals("codex")?"medium":"high"; }
    static String photo;
    static volatile boolean changed;

    private JSONObject engineCatalog(JSONObject input) throws JSONException {
        String agent=input.optString("agent","codex");
        require(input.has("agent") || current().equals("codex") && phase!=1,"implicit fallback");
        String host=mode.equals("engineHost") && agent.equals(targetAgent())?SOURCE:MINI;
        JSONObject model=new JSONObject().put("model",model(agent)).put("efforts",new JSONArray().put(effort(agent)))
            .put("defaultEffort",effort(agent));
        if (effort(agent).isEmpty()) model.put("efforts",new JSONArray()).remove("defaultEffort");
        JSONObject worker=new JSONObject().put("workerId",host).put("label","Mini").put("online",true)
            .put("ready",true).put("models",new JSONArray().put(model));
        JSONObject result=new JSONObject().put("workers",new JSONArray().put(worker)).put("workerId",host)
            .put("model",agent.equals(current())?model(agent):"").put("effort",agent.equals(current())?effort(agent):"")
            .put("backgroundBrowser",false).put("affectedCount",1);
        if (input.has("agent") && !mode.equals("engineOld")) result.put("agent",agent);
        return result;
    }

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
        if (engine()) {
            node.put("agent",current()).put("model",model(current())).put("effort",effort(current()))
                .put("liveState","idle").put("host","Mini").put("canSendImages",true);
            if (phase==1) node.put("executionAgent",current()).put("executionModel",model(current()))
                .put("executionEffort",effort(current()));
        }
        if (changed) node.put("executionModel","unrelated");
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
                    .put("state",!engine() && phase==0 || phase==1 && mode.equals("raw")?"offline":"idle").put("entries",entries));
            case "mindflow.executionCatalog":
                require(input.length()==3 || input.length()==4 && input.has("agent"),"catalog payload");
                if (catalogs.incrementAndGet()==1) require(release.await(12,TimeUnit.SECONDS),"blocked history");
                return result.put("output",engine()?engineCatalog(input):catalog());
            case "mindflow.configureExecution":
                if (engine()) {
                    String agent=targetAgent();
                    require(writes.incrementAndGet()==1 && phase==0 && input.length()==9 && agent.equals(input.opt("agent"))
                        && MINI.equals(input.getString("workerId")) && model(agent).equals(input.opt("model"))
                        && effort(agent).equals(input.opt("effort")) && !input.getBoolean("backgroundBrowser")
                        && !input.getBoolean("includeChildren"),"wrong engine configuration");
                    phase=1;
                    JSONObject receipt=snapshot().put("agent",agent).put("affectedCount",1);
                    if (mode.equals("engineWrong")) receipt.getJSONArray("pages").getJSONObject(0)
                        .getJSONArray("nodes").getJSONObject(0).put("executionAgent","codex");
                    return result.put("output",receipt);
                }
                require(writes.incrementAndGet()==1 && phase==0 && input.length()==8,"unexpected config");
                require(MINI.equals(input.getString("workerId")) && "fixture-model".equals(input.getString("model"))
                    && "medium".equals(input.getString("effort")) && !input.getBoolean("backgroundBrowser")
                    && !input.getBoolean("includeChildren"),"option not from catalog");
                phase=1;
                return result.put("output",snapshot().put("affectedCount",1));
            case "mindflow.runNode":
                require(phase==1 && runs.incrementAndGet()==1 && input.length()==(engine()?8:6) && "direct".equals(input.getString("runtime"))
                    && !input.getString("requestId").isEmpty() && input.getString("promptOverride").equals("继续调研"),"unsafe send");
                if (engine()) {
                    require(photo.equals(input.getJSONArray("images").getJSONObject(0).getString("dataUrl")),"photo changed");
                    JSONObject pin=input.getJSONObject("expectedEngine");
                    require(pin.length()==3 && current().equals(pin.opt("agent")) && model(current()).equals(pin.opt("model"))
                        && effort(current()).equals(pin.opt("effort")),"missing or wrong engine binding");
                    if (mode.equals("engineCancel") || mode.equals("engineConflict")) {
                        // The last snapshot still matched. Simulate a concurrent write before dispatch.
                        if (mode.equals("engineCancel")) phase=0;
                        else changed=true;
                        code=409;
                        return result.put("ok",false).put("error","接手目标已变化");
                    }
                } else require(!input.has("expectedEngine"),"legacy handoff must remain unpinned");
                if (!mode.equals("stale")) phase=2;
                return result.put("output",snapshot().put("dispatchQueued",false));
            default: throw new AssertionError("unexpected operation");
        }
    }

    private JSONObject message(int ordinal,String text) throws JSONException {
        return new JSONObject().put("ordinal",ordinal).put("role","assistant").put("kind","message").put("text",text);
    }
}
