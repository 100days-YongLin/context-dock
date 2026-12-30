package app.mindflow.mobile;

import android.view.MotionEvent;
import android.view.ViewConfiguration;
import android.widget.Toast;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import java.util.HashMap;
import java.util.Map;
import static app.mindflow.mobile.WorkspaceProtocol.*;

/** Older pages belong to one verified thread. Only the live head owns actions and files. */
final class EarlierMessages {
    private final WorkspaceFeed feed;
    private final int slop;
    private final Map<String,String> grants=new HashMap<>();
    private String owner="",head="",cursor="";
    private JSONObject page,node,live;
    private JSONArray prefix=new JSONArray();
    private int generation;
    private Object pending;
    private float down;
    private boolean rising,consumed;

    EarlierMessages(WorkspaceFeed feed) {
        this.feed=feed;
        slop=ViewConfiguration.get(feed.list.getContext()).getScaledTouchSlop();
    }

    boolean matches(JSONObject current) {
        return node!=null && canPage(current) && str(node,"workerId").equals(str(current,"workerId"))
            && str(node,"orcaSessionId").equals(str(current,"orcaSessionId"));
    }

    void clear() {
        pending=null;
        page=node=live=null;
        owner=head=cursor="";
        prefix=new JSONArray();
        grants.clear();
        rising=false;
    }

    private static long ordinal(JSONArray rows,int i) {
        JSONObject row=rows.optJSONObject(i);
        return row==null?-1:row.optLong("ordinal",-1);
    }

    JSONObject bind(String key,JSONObject page,JSONObject node,JSONObject chat,int generation) {
        String token=str(chat,"olderToken");
        if (!canPage(node) || !historyToken(token) || chat.optBoolean("unavailable")
                || !str(node,"orcaSessionId").equals(str(chat,"orcaSessionId"))) {
            clear();
            return chat;
        }
        if (!owner.equals(key) || this.generation!=generation || !matches(node)) clear();
        if (!head.isEmpty() && !head.equals(token)) {
            // A moving live window must overlap the prior one. Never bridge a gap
            // or reuse a photo handle outside the window which authorized it.
            JSONArray old=array(live,"entries");
            long first=ordinal(array(chat,"entries"),0);
            int i=0;
            while (i<old.length() && ordinal(old,i)<first) i++;
            if (i==0 || i==old.length() || ordinal(old,i)!=first || (prefix.length()==0 && pending==null)) clear();
            else for (int j=0;j<i;j++) prefix.put(old.opt(j));
        }
        if (head.isEmpty()) cursor=token;
        head=token;
        owner=key;
        this.page=page;
        this.node=node;
        this.generation=generation;
        live=chat;
        return combined();
    }

    private JSONObject combined() {
        if (prefix.length()==0) return live;
        JSONArray entries=new JSONArray(),tail=array(live,"entries");
        for (int i=0;i<prefix.length();i++) entries.put(prefix.opt(i));
        for (int i=0;i<tail.length();i++) entries.put(tail.opt(i));
        try {
            return new JSONObject(live,new String[]{"orcaSessionId","state","files","unavailable"}).put("entries",entries);
        } catch (JSONException invalid) { throw new IllegalStateException(invalid); }
    }

    boolean pageBoundary(int index) { return index>0 && index==prefix.length(); }

    String grant(String imageId) { return grants.get(imageId); }

    void touch(MotionEvent e) {
        switch(e.getActionMasked()) {
            case MotionEvent.ACTION_DOWN:
                down=e.getY(); rising=false; consumed=false; break;
            case MotionEvent.ACTION_MOVE:
                if (e.getY()>down+slop) { rising=true; nearStart(); }
                else if (e.getY()<down-slop) rising=false;
                break;
            case MotionEvent.ACTION_CANCEL: rising=false; break;
        }
    }

    void idle() { rising=false; }

    void nearStart() {
        if (!rising || consumed || cursor.isEmpty() || feed.list.getFirstVisiblePosition()>1) return;
        // A single Markdown row may itself span several screens.
        if (feed.list.getChildCount()==0 || feed.list.getChildAt(0).getTop() < -feed.list.getHeight()) return;
        consumed=true;
        if (pending!=null) return;
        final Object ticket=pending=new Object();
        final String requested=cursor;
        JSONObject input=target(page,node);
        try { input.put("historyToken",requested); }
        catch (JSONException invalid) { pending=null; return; }
        feed.pictures.reader.read("mindflow.readChat",input,(reply,error)->{
            if (pending!=ticket) return;
            pending=null;
            if (error!=null || detailReply(input,reply)==null) {
                Toast.makeText(feed.list.getContext(),HISTORY_ERROR,Toast.LENGTH_SHORT).show();
                return;
            }
            append(reply,requested);
            JSONObject view=combined();
            feed.pictures.bind(owner,page,node,view,generation);
            feed.prepend(page,node,view);
        });
    }

    private void append(JSONObject reply,String requested) {
        JSONArray rows=array(reply,"entries");
        long boundary=ordinal(prefix.length()>0?prefix:array(live,"entries"),0);
        JSONArray merged=new JSONArray();
        for (int i=0;i<rows.length();i++) {
            JSONObject row=rows.optJSONObject(i);
            if (row==null || boundary>=0 && ordinal(rows,i)>=boundary) continue;
            merged.put(row);
            JSONArray ids=imageIds(row);
            for (int j=0;j<ids.length();j++) grants.put(ids.optString(j),requested);
        }
        for (int i=0;i<prefix.length();i++) merged.put(prefix.opt(i));
        prefix=merged;
        cursor=str(reply,"olderToken");
    }
}
