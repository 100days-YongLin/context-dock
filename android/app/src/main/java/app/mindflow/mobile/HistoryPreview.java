package app.mindflow.mobile;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;

import static app.mindflow.mobile.WorkspaceProtocol.*;

/** Main-thread, per-client display data. Never used to answer an API call or authorize a write. */
final class HistoryPreview {
    private static final long MAX_AGE_MS=30_000;
    private final LinkedHashMap<String,JSONArray> recent=new LinkedHashMap<>();
    private final HashSet<String> ambiguousSummary=new HashSet<>();
    private JSONObject page;
    private long verifiedAt, serial;
    // Per-node grants survive unchanged polls but never a remove/rebind/restore cycle.
    private final HashMap<String,Object> detailGrants=new HashMap<>();

    void clear() {
        detailGrants.clear();
        serial++;
        page=null;
        recent.clear();
        ambiguousSummary.clear();
    }

    void snapshot(JSONObject output,long now) {
        serial++;
        JSONArray pages=array(output,"pages");
        JSONObject current=pages.length()==1?pages.optJSONObject(0):null;
        String id=str(current,"id");
        if (id.isEmpty() || !id.equals(str(output,"activePageId"))) { clear(); return; }
        if (!id.equals(str(page,"id"))) clear();
        if (now-verifiedAt>MAX_AGE_MS) recent.clear();
        if (page!=null) {
            // The host can fall back to a stored node summary. If a task was
            // rebound but its text did not change, wait for verified history.
            HashMap<String,JSONObject> prior=new HashMap<>();
            JSONArray previous=array(page,"nodes");
            for (int i=0;i<previous.length();i++) {
                JSONObject old=previous.optJSONObject(i);
                String key=str(old,"id");
                prior.put(key,prior.containsKey(key)?null:old);
            }
            JSONArray nodes=array(current,"nodes");
            for (int i=0;i<nodes.length();i++) {
                JSONObject next=nodes.optJSONObject(i);
                String key=str(next,"id");
                boolean existed=prior.containsKey(key);
                JSONObject old=prior.remove(key);
                String last=str(next,"lastAssistantMessage");
                boolean changed=!last.equals(str(old,"lastAssistantMessage"));
                boolean rebound=!sameTask(next,old);
                if (changed || rebound) recent.remove(key);
                if (rebound || canPage(old)!=canPage(next)) detailGrants.remove(key);
                if (existed && (old==null || (rebound && !changed && !last.isEmpty()))) ambiguousSummary.add(key);
                else if (changed || last.isEmpty()) ambiguousSummary.remove(key);
            }
            for (String removed:prior.keySet()) {
                detailGrants.remove(removed);
                recent.remove(removed);
                ambiguousSummary.remove(removed);
            }
        }
        page=current;
        verifiedAt=now;
    }

    private static boolean sameTask(JSONObject a,JSONObject b) {
        return a!=null && b!=null && !str(a,"orcaSessionId").isEmpty()
            && str(a,"orcaSessionId").equals(str(b,"orcaSessionId"))
            && str(a,"host").equals(str(b,"host")) && str(a,"workerId").equals(str(b,"workerId"))
            && str(a,"runtime").equals(str(b,"runtime")) && str(a,"agent").equals(str(b,"agent"))
            && str(a,"planId").isEmpty() && str(b,"planId").isEmpty();
    }

    // Only the newest read on the currently verified snapshot may populate the cache.
    // Capture request strings now, never a mutable caller-owned input at completion.
    final class Read {
        private final long ticket=++serial;
        private final String id,session;
        private Read(String id,String session) { this.id=id; this.session=session; }

        void complete(JSONObject history) {
            if (ticket!=serial) return;
            serial++;
            recent.remove(id);
            if (!session.equals(str(history,"orcaSessionId")) || history.optBoolean("unavailable")
                    || history.has("dataUrl") || history.has("imageId")) return;
            JSONArray entries=array(history,"entries");
            JSONArray messages=new JSONArray();
            for (int i=entries.length()-1;i>=0 && messages.length()<6;i--) {
                JSONObject entry=entries.optJSONObject(i);
                String kind=str(entry,"kind"), role=str(entry,"role"), text=str(entry,"text");
                int count=imageCount(entry);
                if (entry==null || (entry.has("kind") && !"message".equals(kind)) ||
                        !("assistant".equals(role) || "user".equals(role)) || (text.isEmpty() && count==0)) continue;
                JSONObject row=messageRow(role,text,entry.optLong("ordinal",i));
                if (row!=null && count>0) {
                    try {
                        row.put("imageCount",count);
                        JSONArray ids=imageIds(entry);
                        if (ids.length()>0) row.put("imageIds",ids);
                    } catch (JSONException invalid) { continue; }
                }
                if (row!=null) messages.put(row);
            }
            if (messages.length()==0) return;
            JSONArray ordered=new JSONArray();
            for (int i=messages.length()-1;i>=0;i--) ordered.put(messages.opt(i));
            recent.put(id,ordered);
            if (recent.size()>8) recent.remove(recent.keySet().iterator().next());
        }
    }

    Read begin(JSONObject input) {
        if (input==null || detailRead(input) || page==null || !str(page,"id").equals(str(input,"pageId"))) return null;
        String id=str(input,"nodeId"), sid=str(input,"expectedSessionId");
        JSONObject node=find(array(page,"nodes"),id);
        if (sid.isEmpty() || !sid.equals(str(node,"orcaSessionId")) || !str(node,"planId").isEmpty()) return null;
        return new Read(id,sid);
    }

    // Check the verified snapshot, never the six-row display cache. Only the
    // gateway can resolve a handle against the current authorized transcript.
    private JSONObject detailNode(JSONObject input) {
        if (input==null || page==null || !str(page,"id").equals(input.opt("pageId"))) return null;
        JSONObject node=find(array(page,"nodes"),str(input,"nodeId"));
        if (node==null || input.has("historyToken") && !canPage(node)
                || !str(node,"orcaSessionId").equals(input.opt("expectedSessionId"))
                || !str(node,"planId").isEmpty() || handoff(node) || unconfirmed(node)
                || "offline".equals(node.opt("liveState"))) return null;
        return node;
    }

    final class Detail {
        final JSONObject input;
        private final Object grant;
        private final JSONObject node;
        private Detail(JSONObject input,JSONObject node) {
            this.input=input;
            this.node=node;
            grant=detailGrants.computeIfAbsent(str(input,"nodeId"),ignored->new Object());
        }
        boolean current() {
            return grant==detailGrants.get(str(input,"nodeId")) && sameTask(node,detailNode(input));
        }
    }

    Detail detail(JSONObject request) {
        JSONObject input=checkedDetailInput(request);
        JSONObject node=detailNode(input);
        return node==null?null:new Detail(input,node);
    }

    private static JSONObject messageRow(String role,String text,long ordinal) {
        if (text.length()>2048) {
            int end=Character.isHighSurrogate(text.charAt(2047))?2047:2048;
            text=text.substring(0,end)+"…";
        }
        try {
            return new JSONObject().put("kind","message").put("role",role).put("text",text).put("ordinal",ordinal);
        } catch (JSONException invalid) { return null; }
    }

    JSONObject preview(JSONObject source,JSONObject selected,long now) {
        if (page==null || page!=source || now<verifiedAt || now-verifiedAt>MAX_AGE_MS) return null;
        String id=str(selected,"id");
        JSONObject current=find(array(page,"nodes"),id);
        if (!sameTask(current,selected)) return null;
        JSONArray rows=recent.get(id);
        if (rows==null) {
            if (ambiguousSummary.contains(id)) return null;
            String last=str(current,"lastAssistantMessage");
            if (last.trim().isEmpty()) return null;
            rows=new JSONArray().put(messageRow("assistant",last,-1));
        }
        try {
            return new JSONObject().put("orcaSessionId",str(current,"orcaSessionId")).put("entries",rows);
        } catch (JSONException invalid) { return null; }
    }
}
