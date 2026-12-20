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
    static final String ROOT="春日观测计划";
    static final String[] names={ROOT,"样地选择","花期记录","观察报告","路线规划","标本整理","数据核对","插图设计","发布准备"};
    private static final String MD="# 春日观测简报\n\n- 湖畔样地\n- 山坡样地\n\n```js\nconst bloom = 12;\n```\n\n| 样地 | 花株数 |\n| --- | --- |\n| 湖畔 | 7 株 |\n| 山坡 | 5 株 |";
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
        } catch(Exception e) {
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
            return result.put("devices",new JSONArray().put(new JSONObject().put("id","mac").put("name","演示电脑").put("label","春日观测")));
        }
        if (!path.equals("/mindflow/request")) throw new IOException();
        JSONObject op=new JSONObject(sent.toString("UTF-8")).getJSONObject("body");
        String name=op.getString("name");
        JSONObject out=new JSONObject();
        if (name.equals("mindflow.getSnapshot")) {
            JSONArray nodes=new JSONArray();
            for (int i=0;i<names.length;i++) nodes.put(new JSONObject().put("id","n"+i).put("title",names[i])
                .put("parentId",i==0?"":i<4?"n0":"n"+(1+(i-4)/2)).put("runtime","direct").put("agent","codex")
                .put("liveState",i==2?"working":"done").put("orcaSessionId","s"+i));
            JSONObject page=new JSONObject().put("id","A").put("title","自然笔记").put("nodes",nodes);
            out.put("pages",new JSONArray().put(page)).put("activePageId","A")
                .put("connectionId",new String(new char[64]).replace('\0','a'));
        } else if (name.equals("mindflow.readChat")) {
            JSONObject input=op.getJSONObject("input");
            String sid=input.getString("expectedSessionId");
            if (!"A".equals(input.getString("pageId")) || !("n"+sid.substring(1)).equals(input.getString("nodeId"))) throw new IOException();
            read=sid;
            out.put("orcaSessionId",sid).put("entries",new JSONArray().put(new JSONObject().put("ordinal",1)
                .put("role","assistant").put("text",MD)));
        } else throw new IOException();
        return result.put("output",out);
    }
}
