package app.mindflow.mobile;

import java.io.*;
import java.net.URL;
import java.security.cert.Certificate;
import java.util.concurrent.atomic.AtomicInteger;
import javax.net.ssl.HttpsURLConnection;
import org.json.JSONObject;
import static app.mindflow.mobile.DeliveryRelay.*;
import static java.nio.charset.StandardCharsets.UTF_8;

/** Inject failures at the HTTP boundary while retaining the delivery fixture's binding checks. */
final class OutageRelay extends HttpsURLConnection {
    static final String DRAFT="请补充周末的换乘时间。";
    static final AtomicInteger faults=new AtomicInteger(),histories=new AtomicInteger(),writes=new AtomicInteger();
    static volatile int code;
    static volatile String failOp="mindflow.getSnapshot";
    static volatile boolean allowWrite;
    private final DeliveryRelay real;
    private final ByteArrayOutputStream sent=new ByteArrayOutputStream();
    private byte[] error;
    OutageRelay(URL url){super(url);real=new DeliveryRelay(url);}
    public void connect(){}
    public void disconnect(){}
    public boolean usingProxy(){return false;}
    public Certificate[] getLocalCertificates(){return null;}
    public Certificate[] getServerCertificates(){return null;}
    public String getCipherSuite(){return "fixture";}
    public OutputStream getOutputStream(){return sent;}
    public String getContentType(){return error!=null && error[0]=='<'?"text/html":"application/json";}
    public long getContentLengthLong(){return -1;}
    public InputStream getInputStream(){return error==null?real.getInputStream():new ByteArrayInputStream(error);}
    public InputStream getErrorStream(){return getInputStream();}
    private int reject(int status){
        error=(status==502?"<html>Bad Gateway</html>":"{\"ok\":false,\"error\":\"service unavailable\"}").getBytes(UTF_8);
        faults.incrementAndGet();
        return status;
    }
    public int getResponseCode() throws IOException {
        try {
            String op="";
            if(url.getPath().endsWith("/request")){
                JSONObject body=new JSONObject(sent.toString("UTF-8")).getJSONObject("body");
                op=body.getString("name");
                if(op.equals("mindflow.runNode")){
                    JSONObject in=body.getJSONObject("input");
                    require(writes.incrementAndGet()==1 && allowWrite && DRAFT.equals(in.getString("promptOverride"))
                        && "card".equals(in.getString("nodeId")) && "canvas".equals(in.getString("pageId"))
                        && session.equals(in.getString("expectedSessionId")) && !in.getString("requestId").isBlank(),"unexpected send");
                    return reject(503);
                }
                int status=code;
                if(status!=0 && failOp.equals(op)) return reject(status);
            }
            sent.writeTo(real.getOutputStream());
            int result=real.getResponseCode();
            if(op.equals("mindflow.readChat")) histories.incrementAndGet();
            return result;
        } catch(Throwable e){failure=e;throw new IOException(e);}
    }
}
