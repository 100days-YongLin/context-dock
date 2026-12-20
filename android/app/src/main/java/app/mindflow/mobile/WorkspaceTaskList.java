package app.mindflow.mobile;

import android.graphics.Canvas;
import android.graphics.drawable.ColorDrawable;
import android.graphics.drawable.InsetDrawable;
import android.graphics.drawable.GradientDrawable;
import android.text.TextUtils;
import android.view.View;
import android.view.ViewGroup;
import android.widget.BaseAdapter;
import android.widget.LinearLayout;
import android.widget.ListView;
import android.widget.TextView;
import org.json.JSONArray;
import org.json.JSONObject;
import java.util.ArrayList;
import java.util.function.Consumer;

import static app.mindflow.mobile.WorkspaceProtocol.*;

/** Recycle only visible task rows. The map owns the graph and its status calculation. */
final class WorkspaceTaskList extends BaseAdapter {
    final ListView list;
    private final WorkspaceWidgets w;
    private final WorkspaceCardStyle style;
    private final ArrayList<MindMapLayout.Card> rows=new ArrayList<>();
    private MindMapLayout snapshot;

    WorkspaceTaskList(WorkspaceWidgets widgets, Consumer<JSONObject> open) {
        w=widgets;
        style=new WorkspaceCardStyle(w);
        list=new ListView(w.activity) {
            private final GradientDrawable panel=w.outlined(w.surface,12);

            @Override protected void dispatchDraw(Canvas canvas) {
                // One surface behind all visible rows. Only round the actual ends of the list.
                int count=getChildCount();
                if (count>0) {
                    int top=getFirstVisiblePosition()==0?getChildAt(0).getTop():-w.dp(12);
                    int bottom=getLastVisiblePosition()==getCount()-1
                        ?getChildAt(count-1).getBottom():getHeight()+w.dp(12);
                    panel.setBounds(getPaddingLeft(),top,getWidth()-getPaddingRight(),bottom);
                    panel.draw(canvas);
                }
                super.dispatchDraw(canvas);
            }
        };
        list.setBackgroundColor(w.bg);
        list.setDivider(new InsetDrawable(new ColorDrawable(w.border),w.dp(12),0,w.dp(12),0));
        list.setDividerHeight(Math.max(1,w.dp(1)/2));
        list.setClipToPadding(false);
        list.setSaveEnabled(false);
        w.pad(list,10,8);
        list.setAdapter(this);
        list.setOnItemClickListener((parent,view,index,id)->{
            if (index>=0 && index<rows.size() && view.getTag()==rows.get(index)) open.accept(getItem(index));
        });
    }

    void showTasks(MindMapLayout graph) {
        if (snapshot==graph) return;
        snapshot=graph;
        rows.clear();
        rows.addAll(graph.cards.values());
        notifyDataSetChanged();
    }

    void clear() {
        snapshot=null;
        rows.clear();
        notifyDataSetInvalidated();
    }

    @Override public int getCount() { return Math.max(1,rows.size()); }
    @Override public JSONObject getItem(int index) {
        return index>=0 && index<rows.size()?rows.get(index).node:null;
    }
    @Override public long getItemId(int index) { return index; }
    @Override public int getViewTypeCount() { return 2; }
    @Override public int getItemViewType(int index) { return rows.isEmpty()?1:0; }
    @Override public View getView(int index,View recycled,ViewGroup parent) {
        if (rows.isEmpty()) {
            TextView empty=w.text("暂无任务，请在电脑上新建。",14,w.muted,false);
            w.pad(empty,14,14);
            return empty;
        }
        Row row=recycled==null?new Row():(Row)recycled;
        row.bind(rows.get(index));
        return row;
    }

    private final class Row extends LinearLayout {
        final TextView title=w.text("",14,w.fg,true),status=w.line("",11,style.secondary,true);
        final TextView meta=w.line("",12,w.muted,false),time=w.line("",11,w.muted,false);
        final TextView summary=w.text("",12,style.secondary,false),queue=w.line("",12,w.accent,true);
        final GradientDrawable dot=w.pill(style.secondary,4);

        Row() {
            super(w.activity);
            setOrientation(VERTICAL);
            setMinimumHeight(w.dp(48));
            w.pad(this,14,8);
            LinearLayout head=w.box(false);
            title.setMaxLines(2);
            title.setEllipsize(TextUtils.TruncateAt.END);
            dot.setBounds(0,0,w.dp(6),w.dp(6));
            title.setCompoundDrawablesRelative(dot,null,null,null);
            title.setCompoundDrawablePadding(w.dp(6));
            head.addView(title,WorkspaceWidgets.grow());
            w.pad(status,6,1);
            status.setBackground(w.pill(style.neutral,16));
            LayoutParams tag=new LayoutParams(-2,-2);
            tag.setMarginStart(w.dp(6));
            head.addView(status,tag);
            addView(head,-1,-2);

            LinearLayout info=w.box(false);
            info.setPadding(0,w.dp(3),0,0);
            info.addView(meta,WorkspaceWidgets.grow());
            time.setPadding(w.dp(6),0,0,0);
            info.addView(time);
            addView(info,-1,-2);
            summary.setMaxLines(2);
            summary.setEllipsize(TextUtils.TruncateAt.END);
            summary.setPadding(0,w.dp(3),0,0);
            addView(summary,-1,-2);
            queue.setPadding(0,w.dp(3),0,0);
            addView(queue,-1,-2);
        }

        void bind(MindMapLayout.Card c) {
            setTag(c);
            JSONObject node=c.node;
            title.setText(c.title);
            time.setText(WorkspaceWidgets.activityTime(node));
            String detail=c.pending?str(node,"pendingQuestionTitle"):"";
            if (detail.isEmpty() && !str(node,"guidance").isEmpty()) detail=new WorkspaceTaskState(node,null).warning(node);
            if (detail.isEmpty()) detail=str(node,"lastAssistantMessage");
            summary.setText(detail);
            summary.setVisibility(detail.isEmpty()?GONE:VISIBLE);
            int ink=style.statusColor(c);
            status.setText(WorkspaceWidgets.taskStatus(c));
            status.setTextColor(ink);
            ((GradientDrawable)status.getBackground()).setColor(style.fill(ink));
            dot.setColor(ink);
            String model=WorkspaceCardStyle.model(c);
            String machine=str(node,"host").trim();
            meta.setText(machine.isEmpty()?model:model+"  ·  "+machine);
            String label=WorkspaceWidgets.queueLabel(node);
            JSONArray previews=node.optJSONArray("queuePreview");
            Object first=previews==null?null:previews.opt(0);
            if (first instanceof String && node.optInt("queueCount")>0) label+="   "+first;
            queue.setText(label);
            queue.setTextColor(WorkspaceWidgets.queueIssue(node)?w.warning:w.accent);
            queue.setVisibility(label.isEmpty()?GONE:VISIBLE);
            setContentDescription(c.title+"，"+WorkspaceWidgets.taskStatus(c)+"，"+engine(node)+"，"+model+"，"+machine+"，"+label+"，"+detail);
        }
    }
}
