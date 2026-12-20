package app.mindflow.mobile;

import android.text.TextUtils;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.BaseAdapter;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.ListView;
import android.widget.TextView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.function.Consumer;

import static app.mindflow.mobile.WorkspaceProtocol.*;

/** ListView keeps long transcripts virtualized. Anchor history by ordinal when
 * the server's sliding 100-message window drops older entries. */
final class WorkspaceFeed extends BaseAdapter {
    final ListView list;
    private final WorkspaceWidgets w;
    private final Consumer<JSONObject> open, save;
    private final List<JSONObject> rows = new ArrayList<>();
    private Map<Long,MarkdownMessage.Position> positions=new HashMap<>();
    private int messages;
    private JSONArray previousItems, previousFiles;
    private String owner="", engine="", empty="", hint="";
    private boolean tasks;
    private int revision;

    WorkspaceFeed(WorkspaceWidgets widgets, Consumer<JSONObject> open, Consumer<JSONObject> save) {
        w=widgets;
        this.open=open;
        this.save=save;
        list=new ListView(w.activity) {
            @Override protected void onSizeChanged(int width,int height,int oldWidth,int oldHeight) {
                // The new height is already installed. Compare with the old viewport
                // so opening the IME follows the tail only when it was in view.
                View last=getChildAt(getChildCount()-1);
                boolean pinned=!tasks && oldHeight>0 && last!=null && getLastVisiblePosition()==getCount()-1
                    && last.getBottom()<=oldHeight-getPaddingBottom()+1;
                super.onSizeChanged(width,height,oldWidth,oldHeight);
                if (pinned && height!=oldHeight) latest();
            }
        };
        list.setDivider(null);
        list.setDividerHeight(w.dp(8));
        w.pad(list,14,10);
        list.setClipToPadding(false);
        list.setSaveEnabled(false);
        list.setAdapter(this);
        list.setOnItemClickListener((parent,view,index,id)->{
            if (tasks && index<rows.size()) open.accept(rows.get(index));
        });
    }

    void clear() {
        revision++;
        owner=hint=empty="";
        previousItems=previousFiles=null;
        rows.clear();
        positions.clear();
        notifyDataSetInvalidated();
    }

    void latest() {
        int ver=revision;
        list.post(()->{
            if (ver!=revision || tasks || getCount()==0) return;
            list.setSelection(getCount()-1);
            list.post(()->{
                if (ver!=revision || list.getChildCount()==0) return;
                View last=list.getChildAt(list.getChildCount()-1);
                list.scrollListBy(Math.max(0,last.getBottom()-list.getHeight()+list.getPaddingBottom()));
            });
        });
    }

    private boolean bottom() {
        return list.getChildCount()==0 || !list.canScrollVertically(1);
    }

    void show(JSONObject page, JSONObject node, JSONObject chat, boolean follow) {
        boolean isList=node==null;
        JSONArray items=isList?array(page,"nodes"):array(chat,"entries");
        JSONArray files=array(chat,"files");
        String nextOwner=isList?"list":"chat:"+str(node,"id")+":"+str(node,"orcaSessionId");
        String nextHint=str(chat,"fileHint");
        String nextEmpty=isList?"暂无任务，请在电脑上新建。":
            !str(node,"planId").isEmpty()?"请在电脑上查看计划详情。":
            chat!=null && chat.optBoolean("unavailable")?"对话暂不可用，请稍后刷新。":"暂无对话记录";
        boolean switched=!nextOwner.equals(owner);
        if (!switched && hint.equals(nextHint) && empty.equals(nextEmpty)
                && sameRows(previousItems,items) && sameRows(previousFiles,files)) {
            if (follow && !isList) latest();
            return;
        }
        int first=list.getFirstVisiblePosition();
        int y=list.getChildCount()==0?0:list.getChildAt(0).getTop()-list.getPaddingTop();
        boolean stick=switched || follow || bottom();
        long ordinal=first>=0 && first<rows.size()?rows.get(first).optLong("ordinal",-1):-1;
        owner=nextOwner;
        previousItems=items;
        previousFiles=files;
        tasks=isList;
        engine=engine(node);
        empty=nextEmpty;
        hint=nextHint;
        Map<Long,MarkdownMessage.Position> retained=new HashMap<>();
        rows.clear();
        for (int i=0;i<items.length();i++) {
            JSONObject item=items.optJSONObject(i);
            if (item==null) continue;
            if (!isList && ordinal>=0 && item.optLong("ordinal",-1)==ordinal) first=rows.size();
            if (!switched && !isList && !positions.isEmpty()) {
                long key=item.optLong("ordinal",-1);
                MarkdownMessage.Position position=positions.get(key);
                if (key>=0 && position!=null && position.source.equals(str(item,"text")))
                    retained.put(key,position);
            }
            rows.add(item);
        }
        positions=retained;
        messages=rows.size();
        for (int i=0;i<files.length();i++) if (files.optJSONObject(i)!=null) rows.add(files.optJSONObject(i));
        revision++;
        notifyDataSetChanged();
        if (!tasks && stick) latest();
        else list.setSelectionFromTop(switched?0:Math.max(0,Math.min(first,getCount()-1)),switched?0:y);
    }

    @Override public int getCount() { return rows.isEmpty()?1:rows.size()+(hint.isEmpty()?0:1); }
    @Override public Object getItem(int i) { return i<rows.size()?rows.get(i):null; }
    @Override public long getItemId(int i) { return i; }
    @Override public boolean areAllItemsEnabled() { return false; }
    @Override public boolean isEnabled(int i) { return tasks && i<rows.size(); }

    @Override public View getView(int i, View recycled, ViewGroup parent) {
        if (i>=rows.size()) {
            TextView placeholder=w.text(rows.isEmpty()?empty+(hint.isEmpty()?"":"\n"+hint):hint,14,w.muted,false);
            w.pad(placeholder,8,18);
            return placeholder;
        }
        JSONObject item=rows.get(i);
        if (tasks) return task(item);
        if (i>=messages) {
            String detail="hub".equals(str(item,"source"))?"本轮交付":((item.optLong("size")+1023)/1024)+" KB";
            Button button=w.button("领取  "+str(item,"name")+"  ·  "+detail,false,()->save.accept(item));
            button.setMaxLines(2);
            button.setEllipsize(TextUtils.TruncateAt.MIDDLE);
            return button;
        }
        boolean user="user".equals(str(item,"role"));
        LinearLayout row=w.box(true);
        row.setGravity(user?Gravity.END:Gravity.START);
        row.setPadding(user?w.dp(34):0,0,user?0:w.dp(34),0);
        if (!user) row.addView(w.text(engine,12,w.muted,true));
        long key=item.optLong("ordinal",-1L-i);
        String source=str(item,"text");
        MarkdownMessage.Position position=positions.compute(key,(ignored,current)->
            current!=null && current.source.equals(source)?current:new MarkdownMessage.Position(source));
        row.addView(new MarkdownMessage(w,user).render(position,()->{
            if (i>=rows.size() || rows.get(i)!=item) return;
            revision++;
            notifyDataSetChanged();
            list.setSelectionFromTop(i,0);
        }));
        return row;
    }

    private View task(JSONObject node) {
        LinearLayout card=w.box(true);
        card.setBackground(w.pill(w.surface,18));
        w.pad(card,16,14);
        String state=str(node,"liveState");
        boolean alert=node.optBoolean("sessionBlocked") || node.optBoolean("hasPendingQuestion")
            || "failed".equals(state) || "offline".equals(state);
        String status=node.optBoolean("sessionBlocked")?"需在电脑核对":
            node.optBoolean("hasPendingQuestion")?"待答复":label(state);
        card.addView(w.text(engine(node)+"   ·   "+status+"   ›",13,alert?w.warning:w.accent,true));
        TextView title=w.text(str(node,"title"),17,w.fg,true);
        title.setMaxLines(2);
        title.setEllipsize(TextUtils.TruncateAt.END);
        w.pad(title,0,4);
        card.addView(title);
        String detail=guidance(node,state);
        if (detail.isEmpty()) detail=str(node,"lastAssistantMessage");
        if (!detail.isEmpty()) {
            TextView preview=w.text(detail,14,w.muted,false);
            preview.setMaxLines(2);
            preview.setEllipsize(TextUtils.TruncateAt.END);
            card.addView(preview);
        }
        return card;
    }
}
