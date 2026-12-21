package app.mindflow.mobile;

import org.json.JSONObject;
import java.io.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.cert.CertificateException;
import java.security.cert.X509Certificate;
import java.util.Locale;
import javax.net.SocketFactory;
import javax.net.ssl.*;

// One pinned HTTP/1.1 exchange per socket. No process cookie handler, proxy,
// shared TLS session cache, redirect handling or implicit POST replay.
final class LanTransport {
    boolean image;
    static final class Denied extends IOException {
        final int status;
        Denied(int status) { this.status = status; }
    }
    static final class Reply {
        JSONObject body;
        byte[] bytes;
        String cookie;
    }
    static String hex(byte[] bytes) {
        StringBuilder s = new StringBuilder();
        for (byte b : bytes) s.append(String.format(Locale.ROOT,"%02x",b & 255));
        return s.toString();
    }
    private static void verify(X509Certificate cert, String fingerprint) throws CertificateException {
        try {
            String actual = hex(MessageDigest.getInstance("SHA-256").digest(cert.getEncoded()));
            if (!actual.equals(fingerprint)) throw new CertificateException();
        } catch (java.security.NoSuchAlgorithmException e) { throw new CertificateException(e); }
    }
    private static SSLSocketFactory pinned(String fp) throws Exception {
        X509TrustManager trust = new X509TrustManager() {
            public X509Certificate[] getAcceptedIssuers() { return new X509Certificate[0]; }
            public void checkClientTrusted(X509Certificate[] c,String a) throws CertificateException {
                throw new CertificateException();
            }
            public void checkServerTrusted(X509Certificate[] c,String a) throws CertificateException {
                if (c == null || c.length == 0) throw new CertificateException();
                verify(c[0],fp);
            }
        };
        SSLContext context = SSLContext.getInstance("TLS");
        context.init(null,new TrustManager[]{trust},null);
        return context.getSocketFactory();
    }

    private volatile Socket active;
    private volatile boolean cancelled;
    void cancelAsync(java.util.concurrent.Executor executor) {
        cancelled=true;
        executor.execute(this::cancel);
    }
    void cancel() {
        cancelled = true;
        Socket socket = active;
        if (socket != null) try { socket.close(); } catch (IOException ignored) {}
    }

    Reply post(SocketFactory network, InetAddress ip, int port, String fp, String op,
               String secret, byte[] body, int timeout) throws Exception {
        boolean api = op.startsWith("mindflow.");
        String host = ip.getHostAddress()+":"+port;
        String cookie = secret == null ? "" : "Cookie: "+(api?"mf_mobile":"mf_claim")+"="+secret+"\r\n";
        String headers = "POST "+(api?"/api/request":"/pair")+" HTTP/1.1\r\nHost: "+host+
            "\r\nOrigin: https://"+host+"\r\nContent-Type: application/json\r\n"+cookie+
            "Connection: close\r\nContent-Length: "+body.length+"\r\n\r\n";
        try (Socket raw = network.createSocket()) {
            active = raw;
            if (cancelled) throw new InterruptedIOException();
            raw.connect(new InetSocketAddress(ip,port),4000);
            raw.setSoTimeout(6000);
            try (SSLSocket tls = (SSLSocket)pinned(fp).createSocket(raw,ip.getHostAddress(),port,true)) {
                tls.setEnabledProtocols(java.util.Arrays.stream(tls.getEnabledProtocols())
                    .filter(p -> p.equals("TLSv1.2") || p.equals("TLSv1.3")).toArray(String[]::new));
                tls.setSoTimeout(6000);
                tls.startHandshake();
                verify((X509Certificate)tls.getSession().getPeerCertificates()[0],fp);
                tls.setSoTimeout(timeout);
                if (cancelled) throw new InterruptedIOException();
                OutputStream out = tls.getOutputStream();
                out.write(headers.getBytes(StandardCharsets.US_ASCII));
                out.write(body);
                out.flush();
                return read(new DataInputStream(new BufferedInputStream(tls.getInputStream())),op,image);
            }
        } finally { active = null; }
    }

    private static String line(DataInputStream in) throws IOException {
        StringBuilder s = new StringBuilder();
        while (s.length()<4096) {
            int c=in.readUnsignedByte();
            if (c=='\r' && in.readUnsignedByte()=='\n') return s.toString();
            if (c<32 || c>126) throw new IOException();
            s.append((char)c);
        }
        throw new IOException();
    }
    static Reply read(DataInputStream in,String op) throws Exception {
        return read(in,op,false);
    }
    static Reply read(DataInputStream in,String op,boolean image) throws Exception {
        String status=line(in);
        if (!status.matches("HTTP/1\\.1 [0-9]{3} .*")) throw new IOException();
        int code=Integer.parseInt(status.substring(9,12));
        if (code!=200) throw new Denied(code);
        Reply reply=new Reply();
        int length=-1;
        String type=null;
        String expected=op.equals("android")?"mf_claim=":op.equals("poll")?"mf_mobile=":null;
        for (int i=0;;i++) {
            if (i>=64) throw new IOException();
            String row=line(in);
            if (row.isEmpty()) break;
            int split=row.indexOf(':');
            if (split<1) throw new IOException();
            String value=row.substring(split+1).trim();
            switch (row.substring(0,split).toLowerCase(Locale.ROOT)) {
                case "content-type":
                    if (type!=null) throw new IOException();
                    type=value.split(";",2)[0].trim();
                    break;
                case "transfer-encoding": throw new IOException();
                case "content-length":
                    if (length!=-1 || !value.matches("[0-9]{1,8}")) throw new IOException();
                    length=Integer.parseInt(value);
                    break;
                case "set-cookie":
                    if (expected!=null && value.startsWith(expected)) {
                        String token=value.substring(expected.length()).split(";",2)[0];
                        if (reply.cookie!=null || !token.matches("[a-zA-Z0-9_-]{43}")) throw new IOException();
                        reply.cookie=token;
                    }
                    break;
            }
        }
        boolean file=op.equals("mindflow.claimDelivery");
        if (length<0 || length>(image?WorkspaceProtocol.IMAGE_REPLY_LIMIT:(file?16:8)*1024*1024) ||
            !(file?"application/octet-stream":"application/json").equalsIgnoreCase(type)) throw new IOException();
        byte[] bytes=new byte[length];
        in.readFully(bytes);
        if (file) reply.bytes=bytes;
        else {
            reply.body=new JSONObject(new String(bytes,StandardCharsets.UTF_8));
            if (!Boolean.TRUE.equals(reply.body.opt("ok"))) throw new IOException();
        }
        return reply;
    }
}
