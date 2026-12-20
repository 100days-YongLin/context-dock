package app.mindflow.mobile;

import android.text.TextUtils;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.BaseAdapter;
import android.widget.LinearLayout;
import android.widget.ListView;
import android.widget.TextView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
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
    private final Map<Integer,List<String>> progress=new HashMap<>();
    private final List<JSONObject> deliveries=new ArrayList<>();
    private final HashSet<Long> expanded=new HashSet<>();
    private boolean filesOpen;
    private JSONArray previousItems, previousFiles;
    private String owner="", empty="";
    private boolean tasks;
    private MindMapLayout taskGraph;
    private int revision;
    private int alignRevision=-1;

    WorkspaceFeed(WorkspaceWidgets widgets, Consumer<JSONObject> open, Consumer<JSONObject> save) {
        w=widgets;
        this.open=open;
        this.save=save;
        list=new ListView(w.activity) {
            @Override protected void onLayout(boolean changed,int l,int t,int r,int b) {
                super.onLayout(changed,l,t,r,b);
                if (alignRevision==revision && getChildCount()>0 && getLastVisiblePosition()==getCount()-1) {
                    alignRevision=-1;
                    View last=getChildAt(getChildCount()-1);
                    // ListView caps one scroll at a viewport. A single Markdown
                    // message can span several. Stop if no progress is possible.
                    int edge=getHeight()-getPaddingBottom();
                    while (last.getBottom()>edge && getHeight()>getPaddingTop()+getPaddingBottom()+1) {
                        int before=last.getBottom();
                        scrollListBy(before-edge);
                        if (last.getBottom()>=before || last.getParent()!=this) break;
                    }
                }
            }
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
        owner=empty="";
        deliveries.clear();
        progress.clear();
        expanded.clear();
        filesOpen=false;
        previousItems=previousFiles=null;
        taskGraph=null;
        rows.clear();
        positions.clear();
        notifyDataSetInvalidated();
    }

    void latest() {
        if (tasks || (rows.isEmpty() && deliveries.isEmpty())) return;
        // Select before layout so a long chat doesn't first inflate the oldest Markdown rows.
        alignRevision=revision;
        list.setSelection(getCount()-1);
    }

    private boolean bottom() {
        return list.getChildCount()==0 || !list.canScrollVertically(1);
    }

    void showTasks(JSONObject page,MindMapLayout graph) {
        show(page,null,null,false,graph);
    }

    void show(JSONObject page, JSONObject node, JSONObject chat, boolean follow) {
        show(page,node,chat,follow,null);
    }

    private void show(JSONObject page,JSONObject node,JSONObject chat,boolean follow,MindMapLayout graph) {
        boolean isList=node==null;
        JSONArray items=isList?array(page,"nodes"):array(chat,"entries");
        JSONArray files=array(chat,"files");
        String nextOwner=new JSONArray().put(str(page,"id")).put(isList?"list":"chat")
            .put(str(node,"id")).put(str(node,"runtime")).put(str(node,"orcaSessionId")).toString();
        String nextEmpty=isList?"暂无任务，请在电脑上新建。":
            !str(node,"planId").isEmpty()?"请在电脑上查看计划详情。":
            chat!=null && chat.optBoolean("unavailable")?"对话暂不可用，请稍后刷新。":"暂无对话记录";
        boolean switched=!nextOwner.equals(owner);
        boolean sameFiles=!switched && sameRows(previousFiles,files);
        if (sameFiles && empty.equals(nextEmpty) && sameRows(previousItems,items)) {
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
        taskGraph=!isList?null:graph!=null?graph:new MindMapLayout(page);
        empty=nextEmpty;
        if (!sameFiles) filesOpen=false;
        if (switched) expanded.clear();
        progress.clear();
        Map<Long,MarkdownMessage.Position> retained=new HashMap<>();
        rows.clear();
        for (int i=0;i<items.length();i++) {
            JSONObject item=items.optJSONObject(i);
            if (item==null) continue;
            if (!isList && "progress".equals(str(item,"kind"))) {
                String event=str(item,"text").trim();
                if (event.isEmpty() || !"assistant".equals(str(item,"role"))) continue;
                int index=rows.size()-1;
                if (!progress.containsKey(index)) {
                    index=rows.size();
                    rows.add(item);
                    progress.put(index,new ArrayList<>());
                }
                progress.get(index).add(event);
                if (ordinal>=0 && item.optLong("ordinal",-1)==ordinal) first=index;
                continue;
            }
            if (!isList && !str(item,"kind").isEmpty() && !"message".equals(str(item,"kind"))) continue;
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
        if (!expanded.isEmpty()) {
            HashSet<Long> retainedGroups=new HashSet<>();
            for (int i:progress.keySet()) retainedGroups.add(rows.get(i).optLong("ordinal",-1L-i));
            expanded.retainAll(retainedGroups);
        }
        // Session-level grants have no message ordinal. Never infer a delivery from text or fileHint.
        deliveries.clear();
        for (int i=0;!isList && i<files.length();i++) {
            JSONObject file=files.optJSONObject(i);
            String name=str(file,"name"), id=str(file,"id");
            if (id.trim().isEmpty() || name.trim().isEmpty() || name.matches("(?s).*[/\\\\\\p{Cntrl}\\u202a-\\u202e\\u2066-\\u2069].*")) continue;
            if (find(files,id)==file) deliveries.add(file);
        }
        revision++;
        notifyDataSetChanged();
        if (!tasks && stick) latest();
        else list.setSelectionFromTop(switched?0:Math.max(0,Math.min(first,getCount()-1)),switched?0:y);
    }

    @Override public int getCount() { return Math.max(1,rows.size())+(deliveries.isEmpty()?0:1); }
    @Override public Object getItem(int i) { return i<rows.size()?rows.get(i):null; }
    @Override public long getItemId(int i) { return i; }
    @Override public boolean areAllItemsEnabled() { return false; }
    @Override public boolean isEnabled(int i) { return tasks && i<rows.size(); }

    @Override public View getView(int i, View recycled, ViewGroup parent) {
        if (i>=Math.max(1,rows.size())) return footerView();
        if (rows.isEmpty()) {
            TextView placeholder=w.text(empty,14,w.muted,false);
            w.pad(placeholder,8,18);
            return placeholder;
        }
        JSONObject item=rows.get(i);
        if (tasks) return task(item);
        if (progress.containsKey(i)) return events(i,item);
        boolean user="user".equals(str(item,"role"));
        LinearLayout row=w.box(true);
        row.setGravity(user?Gravity.END:Gravity.START);
        row.setPadding(user?w.dp(38):0,w.dp(2),0,w.dp(2));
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

    private LinearLayout disclosure(String title,int color,boolean shown,Runnable toggle) {
        LinearLayout row=w.box(false);
        w.pad(row,9,3);
        row.setMinimumHeight(w.dp(40));
        row.addView(w.line(title,13,color,true),WorkspaceWidgets.grow());
        row.addView(w.text(shown?"  收起":"  展开",12,w.accent,false));
        int version=revision;
        row.setOnClickListener(v->{
            if (version!=revision) return;
            int index=list.getFirstVisiblePosition();
            View first=list.getChildAt(0);
            int top=first==null?0:first.getTop()-list.getPaddingTop();
            int clicked=v.isAttachedToWindow()?list.getPositionForView(v):-1;
            View child=list.getChildAt(clicked-index);
            if (!shown && child!=null) {
                index=clicked;
                top=Math.min(child.getTop()-list.getPaddingTop(),list.getHeight()/3);
            }
            toggle.run();
            revision++;
            notifyDataSetChanged();
            list.setSelectionFromTop(index,top);
        });
        return row;
    }

    private View events(int index,JSONObject item) {
        List<String> events=progress.get(index);
        long key=item.optLong("ordinal",-1L-index);
        boolean shown=expanded.contains(key);
        LinearLayout block=w.box(true);
        String last=events.get(events.size()-1);
        int color=last.contains("失败")?w.warning:w.muted;
        if (events.size()==1) {
            TextView line=w.text("›  "+last,13,color,false);
            w.pad(line,4,3);
            return line;
        }
        block.setBackground(w.pill(w.surface,10));
        block.addView(disclosure("进度 · "+events.size()+(shown?"":"   "+last),color,shown,()->{
            if (shown) expanded.remove(key); else expanded.add(key);
        }),-1,-2);
        if (shown) for (String event:events) {
            TextView line=w.text("›  "+event,13,event.contains("失败")?w.warning:w.muted,false);
            w.pad(line,10,5);
            block.addView(line);
        }
        return block;
    }

    private String fileLabel(JSONObject file) {
        long size=file.optLong("size",-1);
        String detail="hub".equals(str(file,"source"))?"本轮交付":
            size<0?"":(size/1024+(size%1024==0?0:1))+" KB";
        return "领取  "+str(file,"name")+(detail.isEmpty()?"":"  ·  "+detail);
    }

    private View footerView() {
        LinearLayout section=w.box(true);
        section.setBackground(w.pill(w.surface,10));
        String title=!filesOpen && deliveries.size()==1?fileLabel(deliveries.get(0)):"交付文件 · "+deliveries.size();
        section.addView(disclosure(title,w.accent,filesOpen,()->filesOpen=!filesOpen),-1,-2);
        if (filesOpen) for (JSONObject file:deliveries) {
            TextView line=w.text(fileLabel(file),14,w.accent,false);
            line.setMaxLines(2);
            line.setEllipsize(TextUtils.TruncateAt.END);
            w.pad(line,10,6);
            line.setGravity(Gravity.CENTER_VERTICAL);
            line.setMinHeight(w.dp(44));
            line.setOnClickListener(v->{ if (filesOpen && deliveries.contains(file)) save.accept(file); });
            section.addView(line,-1,-2);
        }
        return section;
    }

    private View task(JSONObject node) {
        LinearLayout card=w.box(true);
        card.setBackground(w.pill(w.surface,14));
        w.pad(card,13,10);
        MindMapLayout.Card info=taskGraph.cards.get(str(node,"id"));
        if (info==null) info=new MindMapLayout.Card(node);
        String status=WorkspaceWidgets.taskStatus(info);
        int color=w.statusColor(info);
        LinearLayout heading=w.box(false);
        TextView title=w.text(info.title,16,w.fg,true);
        title.setMaxLines(2);
        title.setEllipsize(TextUtils.TruncateAt.END);
        heading.addView(title,WorkspaceWidgets.grow());
        heading.addView(w.line("  "+status,13,color,true));
        card.addView(heading,-1,-2);
        String host=str(node,"host");
        LinearLayout meta=w.details(engine(node)+(host.isEmpty()?"":" · "+host),WorkspaceWidgets.activityTime(node));
        w.pad(meta,0,3);
        card.addView(meta,-1,-2);
        String queued=WorkspaceWidgets.queueLabel(node);
        if (!queued.isEmpty()) {
            Object first=array(node,"queuePreview").opt(0);
            String preview=first instanceof String && node.optInt("queueCount")>0?"   "+first:"";
            card.addView(w.line(queued+preview,13,WorkspaceWidgets.queueIssue(node)?w.warning:w.accent,true));
        }
        String detail=info.pending?str(node,"pendingQuestionTitle"):"";
        if (detail.isEmpty() && !str(node,"guidance").isEmpty()) detail=new WorkspaceTaskState(node,null).warning(node);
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
