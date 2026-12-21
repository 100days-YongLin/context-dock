package app.mindflow.mobile;

import java.io.*;
import java.net.URL;
import java.security.cert.Certificate;
import java.util.concurrent.atomic.AtomicInteger;
import javax.net.ssl.HttpsURLConnection;
import org.json.*;
import static java.nio.charset.StandardCharsets.UTF_8;

/** Isolated HTTPS transport. Only the active page carries a task and chat. */
final class TabsRelay extends HttpsURLConnection {
    static volatile String mode,directory=DirectoryData.base,active="";
    static final AtomicInteger snapshots=new AtomicInteger(),reads=new AtomicInteger();
    static final java.util.List<String> visited=new java.util.concurrent.CopyOnWriteArrayList<>();
    static volatile Throwable failure;
    private final ByteArrayOutputStream sent=new ByteArrayOutputStream();
    private byte[] response;
    private boolean drop;
    static final AtomicInteger attempts=new AtomicInteger();

    TabsRelay(URL url) { super(url); }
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
        if (drop) throw new java.net.SocketTimeoutException("fixture timeout");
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
            String id=in.optString("pageId","A2");
            require(in.length()==(in.has("pageId")?1:0),"snapshot carried action fields");
            if (mode.equals("timeout") && id.equals("B1") && attempts.incrementAndGet()==1) {
                drop=true;
                return ok;
            }
            JSONObject data=new JSONObject(directory);
            JSONArray index=data.getJSONArray("canvasIndex");
            String title=null;
            for (int i=0;i<index.length();i++) {
                JSONObject row=index.getJSONObject(i);
                if (row.getString("id").equals(id)) title=row.getString("title");
            }
            require(title!=null,"requested outside directory");
            if (mode.equals("single")) {
                require(id.equals("A2"),"single canvas escaped");
                data=new JSONObject();
            } else {
                data.put("allPages",true);
                if (mode.equals("legacy")) data.remove("canvasGroups");
                if (mode.equals("invalid"))
                    data.getJSONArray("canvasGroups").getJSONObject(0).getJSONArray("pageIds").put("foreign");
            }
            JSONObject node=new JSONObject().put("id","same-card").put("title","任务 "+id)
                .put("runtime","direct").put("agent","codex").put("liveState","idle")
                .put("orcaSessionId","same-session").put("queueCount",0);
            JSONObject page=new JSONObject().put("id",id).put("title",title).put("nodes",new JSONArray().put(node));
            if (mode.equals("theme")) {
                node.put("title","夏季出行调研");
                String[] labels={"访谈提纲","问卷整理","数据复核","撰写报告"};
                String[] states={"done","working","waiting","idle"};
                for (int i=0;i<labels.length;i++) page.getJSONArray("nodes").put(new JSONObject()
                    .put("id","child-"+i).put("parentId","same-card").put("title",labels[i])
                    .put("agent","codex").put("runtime","direct").put("liveState",states[i])
                    .put("hasPendingQuestion",i==2));
            }
            data.put("activePageId",id).put("connectionId","c".repeat(64)).put("pages",new JSONArray().put(page));
            if (!active.equals(id)) visited.add(id);
            active=id;
            snapshots.incrementAndGet();
            return ok.put("output",data);
        }
        require(op.equals("mindflow.readChat"),"unexpected write or operation");
        require(in.getString("pageId").equals(active) && in.getString("nodeId").equals("same-card")
            && in.getString("expectedSessionId").equals("same-session"),"chat binding");
        reads.incrementAndGet();
        JSONObject entry=new JSONObject().put("ordinal",1).put("role","assistant").put("kind","message")
            .put("text","正文 "+active);
        return ok.put("output",new JSONObject().put("orcaSessionId","same-session").put("state","idle")
            .put("entries",new JSONArray().put(entry)));
    }
}
