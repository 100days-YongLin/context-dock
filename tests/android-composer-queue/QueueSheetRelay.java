package app.mindflow.mobile;

import java.io.*;
import java.net.URL;
import java.security.cert.Certificate;
import java.util.concurrent.atomic.AtomicInteger;
import javax.net.ssl.HttpsURLConnection;
import org.json.*;
import static java.nio.charset.StandardCharsets.UTF_8;

/** Synthetic mobile projection, including the opaque, session-bound worker handle. */
final class QueueSheetRelay extends HttpsURLConnection {
    static final String PIN="c".repeat(64);
    static final AtomicInteger writes=new AtomicInteger(),refreshes=new AtomicInteger();
    static volatile String mode;
    static volatile boolean applied;
    static volatile int revision=27;
    static volatile Throwable failure;
    private final ByteArrayOutputStream sent=new ByteArrayOutputStream();
    private byte[] response;

    QueueSheetRelay(URL url) { super(url); }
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
    public InputStream getErrorStream() { return new ByteArrayInputStream(response); }

    static void require(boolean ok,String reason) { if (!ok) throw new AssertionError(reason); }
    static final String[] messages={
        "先把周五的安排发给我。",
        "请把沿途三个车站的无障碍入口和电梯位置标在图上，如果末班车赶不上，再补一条可以换乘公交的路线。",
        "最后整理成一页，方便打印。"
    };
    private static synchronized JSONObject snapshot() throws JSONException {
        boolean paused=mode.equals("paused") && !applied;
        JSONObject n=new JSONObject().put("id","card").put("title","调研任务").put("runtime","direct")
            .put("agent","codex").put("orcaSessionId","fixture-thread").put("liveState",paused?"idle":"working")
            .put("queuePaused",paused).put("canQueue",!paused).put("canResumeQueue",paused);
        JSONArray items=new JSONArray(),previews=new JSONArray();
        String[] messages=QueueSheetRelay.messages;
        if(applied && mode.equals("merge")) messages=new String[]{String.join(" ",messages)};
        if(applied && mode.equals("queue")) messages=new String[]{messages[0],messages[2]};
        if(applied && mode.equals("move")) messages=new String[]{messages[1],messages[0],messages[2]};
        for(int i=0;i<messages.length;i++) {
            previews.put(messages[i]);
            items.put(new JSONObject().put("itemId",String.valueOf(1+java.util.Arrays.asList(QueueSheetRelay.messages).indexOf(messages[i])).repeat(64)).put("text",messages[i])
                .put("canRemove",true).put("canWithdraw",true).put("canMoveDown",i+1<messages.length).put("canMoveUp",i>0)
                .put("canSendNow",!paused).put("canSteer",!paused));
        }
        n.put("queuePreview",previews).put("queueCount",items.length());
        if(mode.equals("summary") || mode.equals("refresh") && revision==28) n.put("queuedImageCount",2);
        else n.put("queueItems",items).put("queueRevision",revision).put("canMergeQueue",items.length()>1);
        JSONObject page=new JSONObject().put("id","canvas").put("title","示例").put("nodes",new JSONArray().put(n));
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
        JSONObject envelope=new JSONObject(sent.toString("UTF-8"));
        require(path.endsWith("/request") && "hub".equals(envelope.getString("deviceId")),"wrong device");
        JSONObject body=envelope.getJSONObject("body"),in=body.getJSONObject("input");
        String op=body.getString("name");
        if (op.equals("mindflow.getSnapshot")) {
            refreshes.incrementAndGet();
            return ok.put("output",snapshot());
        }
        require("canvas".equals(in.getString("pageId")) && "card".equals(in.getString("nodeId"))
            && "fixture-thread".equals(in.getString("expectedSessionId")),"wrong binding");
        if(op.equals("mindflow.readChat")) return ok.put("output",new JSONObject()
            .put("orcaSessionId","fixture-thread").put("state",mode.equals("paused")&&!applied?"idle":"working")
            .put("entries",new JSONArray().put(new JSONObject().put("ordinal",1).put("kind","message")
                .put("role","assistant").put("text","正在核对路线。"))));
        synchronized(QueueSheetRelay.class) {
            require(writes.incrementAndGet()==1 && op.equals("mindflow.queue"),"unexpected or repeated write");
            String action=switch(mode) {
                case "queue" -> "sendNow";
                case "paused" -> "resume";
                case "merge" -> "merge";
                case "move" -> "reorder";
                default -> throw new AssertionError("read-only scenario");
            };
            require(action.equals(in.get("op")) && Integer.valueOf(27).equals(in.get("expectedQueueRevision")),"wrong op/revision");
            if(mode.equals("queue") || mode.equals("move")) {
                require("2".repeat(64).equals(in.get("itemId")),"wrong row");
                require(mode.equals("move")?in.length()==7 && "up".equals(in.get("dir")):in.length()==6,"wrong fields");
            } else require(in.length()==5,"unexpected item handle");
            applied=true;
            revision++;
            return ok.put("output",new JSONObject().put("snapshot",snapshot()));
        }
    }
}
