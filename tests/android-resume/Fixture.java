package app.mindflow.mobile;

import java.io.*;
import java.util.concurrent.*;
import java.util.concurrent.atomic.*;
import java.net.*;
import java.security.cert.Certificate;
import javax.net.ssl.HttpsURLConnection;
import org.json.*;
import static java.nio.charset.StandardCharsets.UTF_8;

final class Fixture extends HttpsURLConnection {
    private final ByteArrayOutputStream sent=new ByteArrayOutputStream();
    private byte[] reply;
    static volatile int denied, historyError, writeError;
    private JSONObject failure(int code) throws IOException {
        if (code==-1) throw new SocketTimeoutException();
        status=code;
        return new JSONObject();
    }
    static volatile String unexpected="";
    Fixture(URL url) {super(url);}
    public void connect() {}
    public void disconnect() {}
    public boolean usingProxy() {return false;}
    public Certificate[] getLocalCertificates() {return null;}
    public Certificate[] getServerCertificates() {return null;}
    public String getCipherSuite() {return "fixture";}
    public OutputStream getOutputStream() {return sent;}
    public String getContentType() {return status>=500?"text/html":"application/json";}
    public long getContentLengthLong() {return -1;}
    public InputStream getInputStream() {return new ByteArrayInputStream(reply);}
    public int getResponseCode() throws IOException {
        try {
            reply=respond().toString().getBytes(UTF_8);
            return status;
        } catch(IOException e) {throw e;} catch(Exception e) {
            unexpected=url.getPath()+" "+e.getClass().getSimpleName();
            throw new IOException(e);
        }
    }
    private JSONObject respond() throws Exception {
        String path=url.getPath();
        String auth=getRequestProperty("Authorization");
        if (path.equals("/mindflow/updates/stable.json")) {
            if (auth!=null || getRequestProperty("Cookie")!=null || !getRequestMethod().equals("GET")) throw new IOException();
            return new JSONObject().put("versionCode",1).put("versionName","2.0.0")
                .put("notes","模拟更新 · 改善离线阅读体验").put("size",1048576)
                .put("sha256",new String(new char[64]).replace('\0','b'));
        }
        JSONObject result=new JSONObject().put("ok",true);
        if (path.equals("/mindflow/login")) {
            return result.put("username","fixture").put("token","fixture-only").put("expiresAt",System.currentTimeMillis()+3600000);
        }
        if (!"Bearer fixture-only".equals(auth)) throw new IOException();
        if (path.equals("/mindflow/devices")) {
            return result.put("devices",new JSONArray().put(new JSONObject().put("id","mac").put("name","调研电脑").put("label","公交调研")));
        }
        JSONObject req=new JSONObject(sent.toString("UTF-8"));
        if (!path.equals("/mindflow/request") || !"mac".equals(req.getString("deviceId"))) throw new JSONException("device");
        JSONObject body=req.getJSONObject("body"),input=body.getJSONObject("input");
        String op=body.getString("name");
        if ("mindflow.getSnapshot".equals(op)) {
            snapshots.incrementAndGet();
            if (fresh && gated) hold();
            android.os.SystemClock.sleep(delay);
            if (denied==-1) return failure(-1);
            if (denied!=0) {
                status=denied;
                return new JSONObject().put("ok",false).put("error","expired");
            }
            return result.put("output",snapshot());
        }
        String id=input.getString("nodeId"), sid=input.getString("expectedSessionId");
        boolean a=id.equals("A");
        if (!input.getString("pageId").equals("source") || (!a && !id.equals("B")) ||
            !(sid.equals("session"+id) || a && rebound && sid.equals("replacement"))) throw new JSONException("target");
        if ("mindflow.readChat".equals(op)) {
            reads.incrementAndGet();
            if (historyError!=0) return failure(historyError);
            String msg=!a?"乙正文":sid.equals("replacement")?"替换正文":denied!=0 || rebound?"禁止展示":fresh?"甲新正文":"甲旧正文";
            if (holdRead.compareAndSet(true,false)) {
                hold();
                msg="迟到旧消息";
            } else if (denied==0 && !rebound && !gated) android.os.SystemClock.sleep(delay);
            JSONObject entry=new JSONObject().put("role","assistant").put("kind","message").put("ordinal",1).put("text",msg);
            JSONArray rows=new JSONArray();
            if (anchor || gated) {
                int count=anchor?45:1;
                for (int i=1;i<=count;i++) rows.put(new JSONObject().put("role","assistant")
                    .put("kind","message").put("ordinal",i).put("text","甲旧正文 · 站点 "+i));
                if (fresh) rows.put(entry.put("ordinal",count+1));
            } else rows.put(entry);
            if (fresh && gated) historyReady.countDown();
            return result.put("output",new JSONObject().put("orcaSessionId",sid).put("state",a?"working":"done")
                .put("entries",rows));
        }
        writes.incrementAndGet();
        if (!"mindflow.runNode".equals(op) || !a || input.getString("requestId").isEmpty()
                || !"排队样例".equals(input.getString("promptOverride"))) throw new JSONException("unexpected write");
        if (writeError!=0) return failure(writeError);
        JSONObject receipt=snapshot().put("dispatchQueued",true);
        hold();
        return result.put("output",receipt);
    }

    static volatile boolean fresh, rebound, anchor, gated;
    static final CountDownLatch historyReady=new CountDownLatch(1);
    static volatile int delay;
    static final AtomicInteger snapshots=new AtomicInteger(), reads=new AtomicInteger(), writes=new AtomicInteger();
    static final AtomicBoolean holdRead=new AtomicBoolean();
    static final CountDownLatch entered=new CountDownLatch(1), release=new CountDownLatch(1), delivered=new CountDownLatch(1);
    private int status=200;
    @Override public InputStream getErrorStream(){return getInputStream();}

    // Ignore disconnect to simulate a reply already in transit when the activity pauses.
    private void hold() throws Exception {
        entered.countDown();
        if (!release.await(20,TimeUnit.SECONDS)) throw new JSONException("timeout");
        delivered.countDown();
    }
    private JSONObject snapshot() throws JSONException {
        JSONObject first=node("A","任务甲","working").put("canQueue",true);
        if (rebound) first.put("orcaSessionId","replacement");
        if (writes.get()>0) first.put("queueCount",1).put("queuePreview",new JSONArray().put("排队样例"));
        JSONObject page=new JSONObject().put("id","source").put("title","公交调研")
            .put("nodes",new JSONArray().put(first).put(node("B","任务乙","done")));
        return new JSONObject().put("connectionId","a".repeat(64)).put("activePageId","source")
            .put("pages",new JSONArray().put(page));
    }
    private JSONObject node(String id,String title,String live) throws JSONException {
        return new JSONObject().put("id",id).put("title",title).put("orcaSessionId","session"+id)
            .put("runtime","direct").put("agent","codex").put("liveState",live);
    }
}
