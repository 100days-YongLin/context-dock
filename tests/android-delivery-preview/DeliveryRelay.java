package app.mindflow.mobile;

import java.io.*;
import java.net.URL;
import java.security.cert.Certificate;
import java.util.concurrent.atomic.AtomicInteger;
import javax.net.ssl.HttpsURLConnection;
import org.json.*;
import static java.nio.charset.StandardCharsets.UTF_8;

/** Synthetic mobile projection, including the opaque, session-bound worker handle. */
final class DeliveryRelay extends HttpsURLConnection {
    static final String PIN="c".repeat(64);
    static final AtomicInteger claims=new AtomicInteger(),refreshes=new AtomicInteger();
    static volatile String mode;
    static volatile Throwable failure;
    private final ByteArrayOutputStream sent=new ByteArrayOutputStream();
    private byte[] response;

    DeliveryRelay(URL url) { super(url); }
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
        return status;
    }
    public InputStream getErrorStream() { return new ByteArrayInputStream(response); }

    static void require(boolean ok,String reason) { if (!ok) throw new AssertionError(reason); }
    private int status=200;
    static final String[] names={"滨江线换乘指南.pdf","车站导览.html","周末班次.HTM","出行清单.txt","线路附录.pdf"};
    static final byte[][] contents=new byte[names.length][];
    static final java.util.concurrent.atomic.AtomicIntegerArray reads=new java.util.concurrent.atomic.AtomicIntegerArray(names.length);
    static volatile boolean revoked,failNext;
    static final String session="fixture-thread";
    static volatile int expected=-1;
    static String id(int i){return String.valueOf(i+1).repeat(64);}

    static void samples() throws Exception {
        var pdf=new android.graphics.pdf.PdfDocument();
        try(var bytes=new ByteArrayOutputStream()) {
            for(int i=1;i<=2;i++){
                var page=pdf.startPage(new android.graphics.pdf.PdfDocument.PageInfo.Builder(420,540,i).create());
                var c=page.getCanvas();
                var p=new android.graphics.Paint(1);
                p.setColor(0xff135952);
                c.drawRect(0,0,420,105,p);
                p.setColor(0xffffffff);
                p.setTextSize(24);
                c.drawText("滨江线  /  换乘指南",24,50,p);
                p.setTextSize(14);
                c.drawText(i==1?"01   去程 · 周五":"02   返程 · 周日",24,82,p);
                p.setColor(0xff183744);
                p.setTextSize(19);
                c.drawText(i==1?"09:20   码头站  →  滨江公园":"16:40   滨江公园  →  码头站",24,155,p);
                p.setTextSize(15);
                c.drawText("无障碍电梯在东侧出口，预留 10 分钟换乘。",24,200,p);
                pdf.finishPage(page);
            }
            pdf.writeTo(bytes);
            contents[0]=bytes.toByteArray();
        } finally { pdf.close(); }
        contents[1]=("<!doctype html><html><meta charset=utf-8><h1>车站导览</h1><p>沿江步道向东 300 米</p>"+
            "<ul><li>南出口 · 公交站</li><li>北出口 · 轮渡</li></ul><script>document.body.innerText='SCRIPT_RAN'</script></html>").getBytes(UTF_8);
        contents[2]="<!doctype html><meta charset=utf-8><h2>周末班次</h2><p>首班 07:30　末班 19:45</p>".getBytes(UTF_8);
        contents[3]="出行清单\n\n1. 确认电梯开放时间\n2. 带上雨具和饮用水\n3. 提前十分钟到站".getBytes(UTF_8);
        contents[4]="%PDF-1.4 truncated".getBytes(UTF_8);
    }

    private JSONObject snapshot() throws Exception {
        JSONObject n=new JSONObject().put("id","card").put("title","滨江线周末出行").put("runtime","direct")
            .put("agent","codex").put("orcaSessionId",session).put("liveState","idle").put("queueCount",0);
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
            && session.equals(in.getString("expectedSessionId")),"wrong binding");
        if(op.equals("mindflow.readChat")) {
            JSONArray files=new JSONArray();
            if(!revoked) for(int i=0;i<names.length;i++) {
                JSONObject row=new JSONObject().put("id",id(i)).put("name",names[i]).put("source","hub");
                if(i!=0) row.put("size",contents[i].length);
                files.put(row);
            }
            return ok.put("output",new JSONObject().put("orcaSessionId",session).put("state","idle")
                .put("files",files).put("entries",new JSONArray().put(new JSONObject().put("ordinal",1)
                .put("kind","message").put("role","assistant").put("text","换乘指南和出行清单已整理好。"))));
        }
        int index=expected;
        require(!revoked && index>=0 && op.equals("mindflow.claimDelivery") && in.length()==4 &&
            id(index).equals(in.get("fileId")),"unexpected write or delivery");
        claims.incrementAndGet();
        reads.incrementAndGet(index);
        if(failNext) {
            failNext=false;
            status=503;
            return new JSONObject().put("ok",false).put("error","文件不可用");
        }
        return ok.put("base64",java.util.Base64.getEncoder().encodeToString(contents[index]));
    }
}
