package app.mindflow.mobile;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.HashMap;
import java.util.Map;
import static app.mindflow.mobile.WorkspaceProtocol.*;

/** One workspace lifetime. Never persist prompts, attachments, turn tokens or retries. */
final class WorkspaceWrites {
    private final Map<String,Map<String,String>> pending=new HashMap<>();
    private final Map<String,QueueClaim> queueClaims=new HashMap<>();

    private static final class QueueClaim {
        long revision=-1;
        int slots;
    }

    // Hub mobile receipts use the same body for direct delivery and queueing.
    // A change of delivery mode after a lost reply must not create a second send.
    private static String fingerprint(JSONObject input,String question) {
        try {
            MessageDigest hash=MessageDigest.getInstance("SHA-256");
            JSONArray body=new JSONArray().put(question).put(str(input,"promptOverride"));
            hash.update(body.toString().getBytes(StandardCharsets.UTF_8));
            JSONArray photos=array(input,"images");
            for (int i=0;i<photos.length();i++) {
                JSONObject photo=photos.optJSONObject(i);
                for (String field:new String[]{"mimeType","name","dataUrl"}) {
                    hash.update((byte)0);
                    hash.update(str(photo,field).getBytes(StandardCharsets.UTF_8));
                }
            }
            return new String(hash.digest(),StandardCharsets.ISO_8859_1);
        } catch (NoSuchAlgorithmException e) { throw new AssertionError(e); }
    }

    // Called only after the user explicitly approves a send. Claim before I/O,
    // since pause can discard a reply without ever invoking the callback.
    String claim(String owner,JSONObject input,String question) {
        String key=fingerprint(input,question);
        Map<String,String> requests=pending.computeIfAbsent(owner,k->new HashMap<>());
        String previous=requests.putIfAbsent(key,str(input,"requestId"));
        if (previous!=null) {
            try { input.put("requestId",previous); }
            catch (JSONException e) { throw new IllegalArgumentException(e); }
        }
        return key;
    }

    void confirmed(String owner,String key) {
        Map<String,String> requests=pending.get(owner);
        if (requests==null) return;
        requests.remove(key);
        if (requests.isEmpty()) pending.remove(owner);
    }

    boolean unresolved(String owner,JSONObject input,String question) {
        Map<String,String> requests=pending.get(owner);
        return requests!=null && requests.containsKey(fingerprint(input,question));
    }

    // No requestId on queue mutations. A handle may rotate with the turn
    // even though the same queue revision is still on screen.
    boolean claimQueue(String owner,JSONObject input,JSONObject node) {
        String op=str(input,"op");
        if (!"sendNow".equals(op) && !"withdraw".equals(op)) return true;
        long revision=input.optLong("expectedQueueRevision",-1);
        if (revision<0 || revision!=node.optLong("queueRevision",-1)) return false;
        JSONArray rows=array(node,"queueItems");
        if (rows.length()>20) return false;
        QueueClaim claim=queueClaims.computeIfAbsent(owner,k->new QueueClaim());
        if (revision<claim.revision) return false;
        // Revision fixes the order. Only the opaque handle goes on the wire.
        for (int i=0;i<rows.length();i++) {
            if (!str(input,"itemId").equals(str(rows.optJSONObject(i),"itemId"))) continue;
            if (revision>claim.revision) {
                claim.slots=0;
                claim.revision=revision;
            }
            int bit=1<<i;
            if ((claim.slots&bit)!=0) return false;
            claim.slots|=bit;
            return true;
        }
        return false;
    }

    void prune(String prefix) {
        pending.keySet().removeIf(k->k.startsWith(prefix));
        queueClaims.keySet().removeIf(k->k.startsWith(prefix));
    }

    static JSONObject receipt(JSONObject result,JSONObject input,JSONObject node,String connection) {
        String id=str(input,"pageId"), session=str(input,"expectedSessionId");
        if (!sentTo(result,id) || (result.has("connectionId") && !connection.equals(result.opt("connectionId"))))
            return null;
        JSONObject page=array(result,"pages").optJSONObject(0);
        JSONObject next=find(array(page,"nodes"),str(input,"nodeId"));
        if (next==null || !direct(next) || handoff(next) || historical(next) || unconfirmed(next)
                || !str(node,"id").equals(str(next,"id")) || !str(node,"agent").equals(str(next,"agent"))
                || !str(node,"planId").equals(str(next,"planId")) || !session.equals(str(node,"orcaSessionId"))) return null;
        String actual=str(next,"orcaSessionId");
        // Only an unbound first send can allocate a session and select a host.
        if (session.isEmpty()) return actual.trim().isEmpty() || Boolean.TRUE.equals(result.opt("dispatchQueued"))?null:next;
        return session.equals(actual) && str(node,"host").equals(str(next,"host"))?next:null;
    }
}
