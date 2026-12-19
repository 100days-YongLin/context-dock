package app.mindflow.mobile;

import android.content.Context;
import android.net.*;
import android.net.wifi.WifiManager;
import android.os.SystemClock;
import org.json.JSONObject;
import java.io.*;
import java.net.*;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.*;

final class LanDiscovery implements Runnable {
    interface Sink { void report(List<LanClient.Peer> peers, String problem); }
    private final Context context;
    private final String id,name;
    private final Sink sink;
    private volatile boolean stopped;
    private volatile MulticastSocket socket;
    private static final int PORT=41960;
    private static final class Probe {
        final Link link;
        final InetAddress ip;
        final long until;
        Probe(Link link,InetAddress ip,long now) {
            this.link=link; this.ip=ip; until=now+30000;
        }
    }
    private volatile Probe probe;
    boolean probe(String ipv4) {
        try {
            Link link=current(context);
            if (stopped || link==null) return false;
            InetAddress ip=link.literal(ipv4);
            if (ip==null) return false;
            LinkProperties props=context.getSystemService(ConnectivityManager.class).getLinkProperties(link.network);
            if (props==null) return false;
            for (LinkAddress a:props.getLinkAddresses()) if (ip.equals(a.getAddress())) return false;
            long now=SystemClock.elapsedRealtime();
            Probe old=probe;
            if (old!=null && old.until>now && old.link.same(link)) return old.ip.equals(ip);
            probe=new Probe(link,ip,now);
            return true;
        } catch (RuntimeException e) { return false; }
    }

    LanDiscovery(Context context,String id,String name,Sink sink) {
        this.context=context; this.id=id; this.name=name; this.sink=sink;
    }
    void stop() {
        stopped=true;
        MulticastSocket s=socket;
        if (s!=null) s.close();
    }
    static final class Link {
        final Network network;
        final Inet4Address local;
        final int prefix;
        Link(Network n,Inet4Address a,int bits) { network=n; local=a; prefix=bits; }
        boolean same(Link other) {
            return other!=null && network.equals(other.network) && local.equals(other.local) && prefix==other.prefix;
        }
        InetAddress literal(String text) {
            // Never resolve a name, shortened address, integer or octal notation.
            if (text==null || text.length()>15) return null;
            String[] parts=text.split("\\.",-1);
            if (parts.length!=4) return null;
            byte[] bytes=new byte[4];
            for (int i=0;i<4;i++) {
                if (!parts[i].matches("0|[1-9][0-9]{0,2}")) return null;
                int n=Integer.parseInt(parts[i]);
                if (n>255) return null;
                bytes[i]=(byte)n;
            }
            try {
                InetAddress candidate=InetAddress.getByAddress(bytes);
                return accepts(candidate)?candidate:null;
            } catch (UnknownHostException e) { return null; }
        }
        boolean accepts(InetAddress addr) {
            if (!(addr instanceof Inet4Address) || !addr.isSiteLocalAddress() || local.equals(addr)) return false;
            int mask=-1 << (32-prefix);
            int remote=ByteBuffer.wrap(addr.getAddress()).getInt();
            int own=ByteBuffer.wrap(local.getAddress()).getInt();
            return ((remote^own)&mask)==0 && (remote&~mask)!=0 && (remote&~mask)!=~mask;
        }
    }
    // Do not direct a broadcast beyond the private address block.
    private static int privatePrefix(InetAddress ip) {
        int first=ip.getAddress()[0]&255;
        return first==10?8:first==172?12:16;
    }
    static Link current(Context context) {
        ConnectivityManager cm=context.getSystemService(ConnectivityManager.class);
        Network n=cm.getActiveNetwork();
        if (n==null) return null;
        NetworkCapabilities caps=cm.getNetworkCapabilities(n);
        if (caps==null || !caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) ||
            caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) return null;
        LinkProperties lp=cm.getLinkProperties(n);
        if (lp!=null) for (LinkAddress address:lp.getLinkAddresses()) {
            InetAddress ip=address.getAddress();
            int prefix=address.getPrefixLength();
            if (ip instanceof Inet4Address && ip.isSiteLocalAddress() && prefix<=30 &&
                prefix>=privatePrefix(ip))
                return new Link(n,(Inet4Address)ip,prefix);
        }
        return null;
    }
    public void run() {
        while (!stopped) {
            try {
                Link link=current(context);
                if (link!=null) discover(link);
                else sink.report(Collections.emptyList(),"请连接家庭或办公 Wi-Fi");
            } catch (Exception e) {
                if (!stopped) sink.report(Collections.emptyList(),"无法发现电脑，请检查局域网权限和 Wi-Fi");
            }
            if (!stopped) SystemClock.sleep(1500);
        }
    }
    private static boolean send(MulticastSocket s,byte[] payload,InetAddress ip) {
        try { s.send(new DatagramPacket(payload,payload.length,ip,PORT)); return true; }
        catch (IOException | SecurityException e) { return false; }
    }
    private void discover(Link link) throws Exception {
        NetworkInterface iface=NetworkInterface.getByInetAddress(link.local);
        if (iface==null) throw new IOException();
        InetAddress group=InetAddress.getByName("239.255.42.90");
        WifiManager.MulticastLock lock=context.getSystemService(WifiManager.class).createMulticastLock("MindFlow:LAN");
        byte[] payload=new JSONObject().put("v",1).put("app","mindflow").put("kind","android")
            .put("id",id).put("name",name).toString().getBytes(StandardCharsets.UTF_8);
        Map<String,LanClient.Peer> peers=new LinkedHashMap<>();
        byte[] buf=new byte[1025];
        try (MulticastSocket s=new MulticastSocket(null)) {
            socket=s;
            if (stopped) return;
            lock.acquire();
            s.setReuseAddress(true);
            s.bind(new InetSocketAddress(PORT));
            link.network.bindSocket(s);
            s.setSoTimeout(400);
            try { s.setBroadcast(true); } catch (SocketException ignored) {}
            boolean joined=true;
            try {
                s.setNetworkInterface(iface);
                s.setTimeToLive(1);
                s.joinGroup(new InetSocketAddress(group,PORT),iface);
            } catch (IOException e) { joined=false; }
            long next=0,nextProbe=0,nextReply=0;
            Map<InetAddress,Long> replies=new HashMap<>();
            boolean dirty=false;
            long publish=0;
            int received=0;
            while (!stopped) {
                long now=SystemClock.elapsedRealtime();
                Probe request=probe;
                if (request!=null && request.until>now && now>=nextProbe && request.link.same(link)) {
                    if (!link.same(current(context))) { sink.report(Collections.emptyList(),""); return; }
                    nextProbe=now+3000;
                    send(s,payload,request.ip);
                }
                if (now>=next) {
                    next=now+2000;
                    received=0;
                    if (!link.same(current(context))) { sink.report(Collections.emptyList(),""); return; }
                    boolean sent=joined && send(s,payload,group);
                    for (InterfaceAddress a:iface.getInterfaceAddresses()) {
                        if (!link.local.equals(a.getAddress()) || a.getBroadcast()==null) continue;
                        sent |= send(s,payload,a.getBroadcast());
                    }
                    // A unicast probe can still succeed when group traffic is blocked.
                    peers.values().removeIf(p->now-p.seen>=8000);
                    dirty=sent || (request!=null && request.until>now) || !peers.isEmpty();
                    if (!dirty) sink.report(Collections.emptyList(),"网络限制自动发现，请尝试定向查找");
                }
                if (dirty && now>=publish) {
                    sink.report(new ArrayList<>(peers.values()),"");
                    publish=now+300; dirty=false;
                }
                DatagramPacket packet=new DatagramPacket(buf,buf.length);
                try { s.receive(packet); } catch (SocketTimeoutException e) { continue; }
                if (++received>256 || packet.getLength()>1024 || !link.accepts(packet.getAddress())) continue;
                try {
                    String json=StandardCharsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(buf,0,packet.getLength())).toString();
                    if (json.indexOf('[')>=0 || json.lastIndexOf('{')!=0) continue;
                    JSONObject data=new JSONObject(json);
                    String key=data.optString("id"),fp=data.optString("fp");
                    int port=data.optInt("port");
                    if (!(data.opt("id") instanceof String) || !(data.opt("fp") instanceof String) ||
                        !Integer.valueOf(1).equals(data.opt("v")) || !"mindflow".equals(data.opt("app")) ||
                        !"desktop".equals(data.opt("kind")) || !"MindFlow Mac".equals(data.opt("name")) ||
                        !key.matches("[0-9a-f]{32}") || !fp.matches("[0-9a-f]{64}") ||
                        !(data.opt("port") instanceof Integer) || port<1 || port>65535) continue;
                    if (peers.size()>=48 && !peers.containsKey(key)) continue;
                    LanClient.Peer p=new LanClient.Peer(key,fp,link,packet.getAddress(),port,id.equals(data.opt("invite")));
                    LanClient.Peer old=peers.get(key);
                    if (old!=null && !p.same(old)) continue;
                    peers.put(key,p);
                    // Bound responses by source IP as well as globally. Never
                    // echo a supplied address, port, invite or any credentials.
                    long receivedAt=SystemClock.elapsedRealtime();
                    if (receivedAt>=nextReply && receivedAt>=replies.getOrDefault(p.ip,0L) &&
                            (request==null || request.until<=receivedAt || !request.ip.equals(p.ip))) {
                        nextReply=receivedAt+1000;
                        replies.values().removeIf(until->until<=receivedAt);
                        replies.put(p.ip,receivedAt+6000);
                        if (link.same(current(context))) send(s,payload,p.ip);
                    }
                    dirty |= !p.same(old) || p.invited!=old.invited;
                } catch (Exception ignored) { /* malformed datagram */ }
            }
        } finally {
            if (lock.isHeld()) lock.release();
            socket=null;
        }
    }
}
