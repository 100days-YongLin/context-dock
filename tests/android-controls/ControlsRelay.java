package app.mindflow.mobile;

import java.io.*;
import java.net.URL;
import java.security.cert.Certificate;
import java.util.concurrent.atomic.AtomicInteger;
import javax.net.ssl.HttpsURLConnection;
import org.json.*;
import static java.nio.charset.StandardCharsets.UTF_8;

/** Synthetic mobile projection, including the opaque, session-bound worker handle. */
final class ControlsRelay extends HttpsURLConnection {
    static final String WORKER="b".repeat(64), PIN="c".repeat(64);
    static final String FIRST="a1".repeat(32), SECOND="9e".repeat(32);
    static final AtomicInteger writes=new AtomicInteger(),refreshes=new AtomicInteger(),catalogs=new AtomicInteger();
    static volatile String mode,limit;
    static volatile boolean applied,conflict;
    static volatile int revision=27;
    private int status=200;
    static volatile Throwable failure;
    private final ByteArrayOutputStream sent=new ByteArrayOutputStream();
    private byte[] response;

    ControlsRelay(URL url) { super(url); }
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
    static boolean settings() { return mode.startsWith("access-"); }
    static boolean refreshQueue() { return mode.equals("queue-refresh"); }
    static boolean move() { return mode.equals("up") || mode.equals("down"); }
    static boolean uncertain() { return mode.endsWith("lost") || mode.equals("stale") || mode.equals("wrong-receipt"); }
    static boolean readonly() { return mode.equals("no-revision") || mode.equals("protected") || mode.equals("legacy") || mode.equals("denied") || mode.equals("missing"); }
    static String operation() {
        if (move()) return "reorder";
        if (mode.equals("lost") || mode.equals("stale") || mode.equals("wrong-receipt") || mode.equals("no-revision")) return "remove";
        return mode;
    }
    static String targetLimit() { return mode.equals("access-inherit")?"inherit":"default"; }

    private JSONObject item(String id,String text) throws JSONException {
        JSONObject row=new JSONObject().put("text",text);
        if (id==null) return row;
        row.put("itemId",id);
        if (!mode.equals("missing")) {
            boolean enabled=!applied && !conflict && !mode.equals("denied");
            row.put("canRemove",enabled && operation().equals("remove") && id.equals(FIRST))
                .put("canSendNow",enabled && mode.equals("sendNow") && id.equals(FIRST))
                .put("canMoveUp",enabled && mode.equals("up") && id.equals(SECOND))
                .put("canMoveDown",enabled && mode.equals("down") && id.equals(FIRST));
        }
        return row;
    }

    private JSONObject snapshot() throws JSONException {
        boolean paused=mode.equals("merge") || mode.equals("resume") && !applied || readonly();
        JSONObject n=new JSONObject().put("id","card").put("title","调研任务").put("runtime","direct")
            .put("agent","codex").put("model","fixture-model").put("effort","medium")
            .put("host","MacBook Pro").put("orcaSessionId","fixture-thread").put("canConfigureExecution",settings())
            .put("accessMode","full").put("liveState",settings() || paused || mode.equals("sendNow")?"idle":"working");
        JSONArray items=new JSONArray(), previews=new JSONArray();
        if (!settings()) {
            JSONObject a=item(FIRST,"甲号样例"),b=item(SECOND,conflict?"电脑已更新":"乙号样例");
            if (mode.equals("merge") && applied) items.put(item(FIRST,"甲号样例 乙号样例"));
            else if (refreshQueue()) {
                if (revision<30) items.put(a.put("canRemove",true));
                if (revision<31) items.put(b.put("canRemove",revision==30));
            } else if (applied && move()) items.put(b).put(a);
            else {
                if (!applied || mode.equals("resume") || (SteerCases.active() && !SteerCases.row())) items.put(a);
                items.put(b);
            }
            if (mode.equals("protected")) items.put(item(null,"受保护项"));
            if (SteerCases.active()) SteerCases.project(n,items);
            for (int i=0;i<items.length();i++) previews.put(items.getJSONObject(i).getString("text"));
            if (!mode.equals("legacy") && !(refreshQueue() && revision==28)) {
                if (mode.equals("merge")) n.put("canMergeQueue",!applied).put("queuedImageCount",2);
                else n.put("queueItems",items);
                if (!mode.equals("no-revision")) n.put("queueRevision",revision);
                if (!mode.equals("missing")) n.put("canResumeQueue",mode.equals("resume") && paused);
            }
        }
        n.put("queueCount",items.length()).put("queuePreview",previews).put("queuePaused",paused)
            .put("queueFailed",false).put("canQueue",!settings() && !paused);
        JSONObject page=new JSONObject().put("id","canvas").put("title","示例").put("nodes",new JSONArray().put(n));
        return new JSONObject().put("activePageId","canvas").put("connectionId",PIN).put("pages",new JSONArray().put(page));
    }

    private JSONObject catalog() throws JSONException {
        catalogs.incrementAndGet();
        JSONObject model=new JSONObject().put("model","fixture-model").put("label","示例模型")
            .put("isDefault",true).put("efforts",new JSONArray().put("medium")).put("defaultEffort","medium");
        JSONObject worker=new JSONObject().put("workerId",WORKER).put("label","MacBook Pro").put("online",true)
            .put("ready",true).put("backgroundBrowser",false).put("accessMode","full").put("models",new JSONArray().put(model));
        JSONObject result=new JSONObject().put("workerId",WORKER).put("model","fixture-model").put("effort","medium")
            .put("backgroundBrowser",false).put("workers",new JSONArray().put(worker)).put("affectedCount",1);
        if (!mode.equals("access-legacy")) result.put("accessLimit",mode.equals("access-invalid")?"full":limit);
        return result;
    }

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
            if (applied || conflict || (refreshQueue() && writes.get()>0)) refreshes.incrementAndGet();
            return ok.put("output",snapshot());
        }
        require("canvas".equals(in.getString("pageId")) && "card".equals(in.getString("nodeId"))
            && "fixture-thread".equals(in.getString("expectedSessionId")),"wrong binding");
        if (op.equals("mindflow.readChat")) return ok.put("output",SteerCases.history(new JSONObject()
            .put("orcaSessionId","fixture-thread").put("state",settings() || mode.equals("sendNow") || mode.equals("resume") || mode.equals("merge") || readonly()?"idle":"working")
            .put("entries",new JSONArray().put(new JSONObject().put("ordinal",1).put("kind","message")
                .put("role","assistant").put("text","原卡历史")))));
        if (op.equals("mindflow.executionCatalog")) {
            require(settings() && (in.length()==3 || in.length()==4 && "antigravity".equals(in.opt("agent"))),"unexpected catalog");
            return ok.put("output",catalog());
        }
        if (refreshQueue()) {
            int count=writes.incrementAndGet();
            require(count<=2 && revision==28+count && op.equals("mindflow.queue") &&
                in.length()==6 && "remove".equals(in.get("op")) &&
                Integer.valueOf(revision).equals(in.get("expectedQueueRevision")) &&
                (count==1?FIRST:SECOND).equals(in.get("itemId")),"stale or repeated removal");
            revision++;
            return ok.put("output",new JSONObject().put("snapshot",snapshot()));
        }
        require(writes.incrementAndGet()==1 && !readonly(),"implicit or repeated write");
        if (SteerCases.active()) {
            SteerCases.validate(op,in);
            Thread.sleep(300);
            if (SteerCases.error()) {
                conflict=true;
                if (mode.equals("steer-wrong-receipt")) {
                    JSONObject other=snapshot().put("dispatchQueued",false);
                    other.getJSONArray("pages").getJSONObject(0).getJSONArray("nodes").getJSONObject(0)
                        .put("orcaSessionId","unrelated-thread");
                    return ok.put("output",other);
                }
                status=mode.equals("steer-lost")?0:409;
                return new JSONObject().put("ok",false).put("error","当前轮次已变化");
            }
            applied=true;
            if (SteerCases.row() || SteerCases.ordinary()) revision++;
            return ok.put("output",SteerCases.row()?new JSONObject().put("snapshot",snapshot()):
                snapshot().put("dispatchQueued",SteerCases.ordinary()));
        }
        if (settings()) {
            require(op.equals("mindflow.configureExecution") && WORKER.equals(in.getString("workerId"))
                && "fixture-model".equals(in.getString("model")) && "medium".equals(in.getString("effort"))
                && Boolean.FALSE.equals(in.get("backgroundBrowser")) && Boolean.FALSE.equals(in.get("includeChildren")),
                "unexpected execution options");
            if (mode.equals("access-legacy") || mode.equals("access-invalid")) require(in.length()==8 && !in.has("accessLimit"),"legacy limit");
            else {
                require(in.length()==9 && targetLimit().equals(in.get("accessLimit")),"incorrect accessLimit");
                limit=targetLimit();
            }
        } else {
            require(op.equals("mindflow.queue") && operation().equals(in.get("op"))
                && Integer.valueOf(revision).equals(in.get("expectedQueueRevision")),"queue operation or revision");
            if (mode.equals("resume") || mode.equals("merge")) require(in.length()==5 && !in.has("itemId"),"whole queue payload");
            else require(in.length()==(move()?7:6) && (mode.equals("up")?SECOND:FIRST).equals(in.get("itemId"))
                && (!move() || mode.equals(in.get("dir"))),"wrong item or direction");
            revision++;
            if (mode.equals("wrong-receipt")) {
                conflict=true;
                JSONObject invalid=snapshot();
                invalid.getJSONArray("pages").getJSONObject(0).getJSONArray("nodes").getJSONObject(0)
                    .put("orcaSessionId","another-session");
                return ok.put("output",new JSONObject().put("snapshot",invalid));
            }
            if (mode.equals("stale")) {
                conflict=true;
                status=409;
                return new JSONObject().put("ok",false).put("error","队列已变化");
            }
        }
        applied=true;
        if (mode.endsWith("lost")) status=0;
        return ok.put("output",settings()?snapshot().put("affectedCount",1):new JSONObject().put("snapshot",snapshot()));
    }
}
