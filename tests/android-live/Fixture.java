package app.mindflow.mobile;

import java.io.*;
import java.net.*;
import java.security.cert.Certificate;
import javax.net.ssl.HttpsURLConnection;
import org.json.*;
import static java.nio.charset.StandardCharsets.UTF_8;

final class Fixture extends HttpsURLConnection {
    private final ByteArrayOutputStream sent=new ByteArrayOutputStream();
    private byte[] reply;
    static volatile int logins, updates, devices;
    static volatile String read="", unexpected="";
    Fixture(URL url) {super(url);}
    public void connect() {}
    public void disconnect() {}
    public boolean usingProxy() {return false;}
    public Certificate[] getLocalCertificates() {return null;}
    public Certificate[] getServerCertificates() {return null;}
    public String getCipherSuite() {return "fixture";}
    public OutputStream getOutputStream() {return sent;}
    public String getContentType() {return "application/json";}
    public long getContentLengthLong() {return -1;}
    public InputStream getInputStream() {return new ByteArrayInputStream(reply);}
    public int getResponseCode() throws IOException {
        try {
            reply=respond().toString().getBytes(UTF_8);
            return 200;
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
            updates++;
            return new JSONObject().put("versionCode",42).put("versionName","2.0.0")
                .put("notes","模拟更新 · 改善离线阅读体验").put("size",1048576)
                .put("sha256",new String(new char[64]).replace('\0','b'));
        }
        JSONObject result=new JSONObject().put("ok",true);
        if (path.equals("/mindflow/login")) {
            logins++;
            return result.put("username","fixture").put("token","fixture-only").put("expiresAt",System.currentTimeMillis()+3600000);
        }
        if (!"Bearer fixture-only".equals(auth)) throw new IOException();
        if (path.equals("/mindflow/devices")) {
            devices++;
            return result.put("devices",new JSONArray().put(new JSONObject().put("id","mac").put("name","调研电脑").put("label","公交调研"))
                .put(new JSONObject().put("id","other").put("name","备用电脑").put("label","备用项目")));
        }
        JSONObject req=new JSONObject(sent.toString("UTF-8"));
        if (!path.equals("/mindflow/request") || !"mac".equals(req.getString("deviceId"))) throw new JSONException("device");
        JSONObject body=req.getJSONObject("body"),input=body.getJSONObject("input");
        String name=body.getString("name"),current=stage;
        JSONObject data=scenes.getJSONObject(current);
        if (name.equals("mindflow.getSnapshot")) {
            snapshots++;
            if (offline) {drops++;throw new IOException("offline");}
            return result.put("output",data.getJSONObject("snapshot"));
        }
        if (!"source".equals(input.getString("pageId")) || !"source0".equals(input.getString("nodeId"))
            || !"fixture1".equals(input.getString("expectedSessionId"))) throw new JSONException("target");
        if (name.equals("mindflow.readChat")) {
            read=current;
            return result.put("output",data.getJSONObject("history"));
        }
        if (!name.equals("mindflow.runNode") || input.getString("requestId").isEmpty()) throw new JSONException("write");
        String prompt=input.getString("promptOverride");
        if (current.equals("progress") && prompt.equals("请补充夜间班次")) {
            queued++;
            stage="queued";
            return result.put("output",scenes.getJSONObject("receipt"));
        }
        if (current.equals("done") && prompt.equals("保留这条草稿")) {
            if (confirmed) {
                retries++;
                return result.put("output",data.getJSONObject("snapshot"));
            }
            failures++;
            throw new IOException("receipt lost");
        }
        throw new JSONException("unexpected write");
    }
    static JSONObject scenes;
    static volatile String stage="working";
    static volatile int queued,failures,snapshots,drops;
    static volatile boolean offline,confirmed;
    static volatile int retries;
}
