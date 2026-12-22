package app.mindflow.mobile;

import android.graphics.drawable.ColorDrawable;
import android.text.TextUtils;
import android.view.View;
import android.view.ViewGroup;
import android.widget.*;
import org.json.JSONArray;
import org.json.JSONObject;
import java.util.ArrayList;
import java.util.List;
import java.util.function.Consumer;
import app.mindflow.mobile.ActiveTasks.Filter;
import app.mindflow.mobile.ActiveTasks.Order;
import app.mindflow.mobile.ActiveTasks.Task;
import static app.mindflow.mobile.WorkspaceWidgets.grow;

/** One panel per authenticated workspace. No chat or write actions on summaries. */
final class ActiveOverview extends LinearLayout {
    private final WorkspaceWidgets w;
    private final CanvasTabs tabs;
    private final ListView list;
    private final Rows adapter=new Rows();
    private final TextView empty;
    private final LinearLayout tools,filters;
    private final Button sort;
    final Button singleEntry;
    private boolean single;
    private final Consumer<Task> open;
    private final Consumer<String> canvas;
    private ActiveTasks data;
    private JSONArray directory;
    private JSONObject snapshot;
    private final ActiveTasks.Selection selection=new ActiveTasks.Selection();
    private Order order=Order.PROJECT;
    private List<CanvasTabState.Tab> strip;
    private List<Task> rows=new ArrayList<>();
    boolean selected;
    private boolean showing,dirty;
    private Task anchor;
    private int anchorTop;

    ActiveOverview(WorkspaceWidgets w,CanvasTabs tabs,Runnable enter,Consumer<Task> open,Consumer<String> canvas) {
        super(w.activity);
        this.w=w;
        this.tabs=tabs;
        this.open=open;
        this.canvas=canvas;
        singleEntry=w.button("活跃总览",false,enter);
        singleEntry.setVisibility(GONE);
        tabs.overviewActions(enter,this::partition);
        setOrientation(VERTICAL);
        setVisibility(GONE);
        setSaveFromParentEnabled(false);
        tools=w.box(false);
        HorizontalScrollView scroll=new HorizontalScrollView(w.activity);
        scroll.setHorizontalScrollBarEnabled(false);
        filters=w.box(false);
        for (Filter value:Filter.values()) {
            Button b=w.button(value.title,false,()->{
                if (selection.filter(value)) render(true);
            });
            filters.addView(b,-2,w.dp(48));
        }
        scroll.addView(filters);
        tools.addView(scroll,new LayoutParams(0,-2,1));
        sort=w.button(order.title,false,this::chooseOrder);
        tools.addView(sort,-2,w.dp(48));
        addView(tools,-1,-2);
        empty=w.text("",15,w.muted,false);
        empty.setGravity(android.view.Gravity.CENTER);
        w.pad(empty,18,18);
        addView(empty,new LayoutParams(-1,0,1));
        list=new ListView(w.activity);
        list.setAdapter(adapter);
        list.setEmptyView(empty);
        list.setOnItemClickListener((parent,v,i,id)->{
            if (isShown() && i>=0 && i<rows.size() && rows.get(i)==v.getTag()) open.accept(rows.get(i));
        });
        addView(list,new LayoutParams(-1,0,1));
        refreshTheme();
    }

    private void chooseOrder() {
        PopupMenu popup=new PopupMenu(w.activity,sort);
        for (Order option:Order.values()) popup.getMenu().add(option.title).setOnMenuItemClickListener(item->{
            if (order==option) return true;
            order=option;
            render(true);
            return true;
        });
        popup.show();
    }

    void refreshTheme() {
        w.style(singleEntry,false);
        tools.setBackgroundColor(w.surface);
        empty.setTextColor(w.muted);
        list.setDivider(new ColorDrawable(w.border));
        list.setDividerHeight(Math.max(w.dp(1),1));
        list.setBackgroundColor(w.surface);
        style();
        list.invalidateViews();
    }

    private void style() {
        for (int i=0;i<filters.getChildCount();i++) {
            Button b=(Button)filters.getChildAt(i);
            b.setSelected(selection.status().ordinal()==i);
            w.style(b,b.isSelected());
            w.pad(b,10,0);
        }
        w.style(sort,false);
        w.pad(sort,10,0);
        sort.setText(order.title+" ▾");
        sort.setContentDescription("排序，"+order.title);
    }

    boolean singleAvailable() { return single && data!=null; }

    boolean fastPoll(JSONObject page) { return ActiveTasks.fastPoll(showing,data,page); }

    void submit(JSONArray index,JSONObject overview,JSONObject page) {
        single=index==null;
        if (single) index=ActiveTasks.singleScope(page,overview);
        if (ActiveTasks.same(snapshot,overview) && WorkspaceProtocol.sameRows(index,directory)) return;
        snapshot=overview;
        directory=index;
        data=ActiveTasks.read(index,overview,selected?data:null);
        singleEntry.setVisibility(singleAvailable()?VISIBLE:GONE);
        if (singleAvailable()) {
            singleEntry.setText("活跃总览 · "+data.count);
            singleEntry.setContentDescription("活跃总览，"+data.count+" 个活跃任务树");
        }
        if (selection.reconcile(index,data)) anchor=null;
        if (data==null) {
            if (single) selected=false;
            anchor=null;
            dirty=false;
            rebuildStrip();
            tools.setVisibility(GONE);
            empty.setText(ActiveTasks.unavailable(overview));
            rows.clear();
            adapter.notifyDataSetInvalidated();
        } else {
            tools.setVisibility(VISIBLE);
            rebuildStrip();
            dirty=true;
        }
        syncTabs();
    }

    private void rebuildStrip() {
        List<CanvasTabState.Tab> next=new ArrayList<>();
        next.add(new CanvasTabState.Tab("全部","",0,data==null || selection.page().isEmpty()));
        if (data!=null) data.partitions.forEach((id,title)->next.add(new CanvasTabState.Tab(title,id,0,id.equals(selection.page()))));
        strip=CanvasTabState.reuse(strip==null?new ArrayList<>():strip,next);
    }

    private void partition(String id) {
        if (!selected || !isShown() || !selection.partition(id,data)) return;
        rebuildStrip();
        syncTabs();
        render(true);
    }

    private void syncTabs() {
        if (single) return;
        tabs.overview(data==null?-1:data.count,data!=null && data.live,data!=null && data.failed,selected && showing?strip:null);
    }

    // Keep the panel as the back destination while chat uses its own canvas tabs.
    void display(boolean visible) {
        if (visible && (dirty || !showing)) render(false);
        if (visible==showing) return;
        if (!visible && data!=null) rememberPosition();
        showing=visible;
        setVisibility(visible?VISIBLE:GONE);
        syncTabs();
    }

    void select(boolean show) {
        if (show && !selected && data!=null) {
            // A fresh visit follows the current project order again.
            data=ActiveTasks.read(directory,snapshot);
            rebuildStrip();
        }
        selected=show && directory!=null;
        syncTabs();
    }

    JSONObject resolve(Task target,JSONObject page) {
        return data==null?null:data.resolve(target,page);
    }

    String subtitle() {
        return data==null?"总览暂不可用":data.partitions.size()+" 张画布  ·  "+data.tasks.size()+" 个任务";
    }

    private void rememberPosition() {
        // While hidden the ListView still holds its last laid-out children.
        // Their tags, not the new adapter indices, identify the visible task.
        View first=list.getChildAt(0);
        anchor=first!=null && first.getTag() instanceof Task t?t:null;
        if (anchor!=null) anchorTop=first.getTop()-list.getPaddingTop();
    }

    private void render(boolean reset) {
        if (data==null) return;
        dirty=false;
        style();
        if (reset) anchor=null;
        else if (showing) rememberPosition();
        rows=data.rows(selection.page(),selection.status(),order);
        empty.setText(data.tasks.isEmpty()?"暂无活跃任务\n运行中、待发或最近一小时活跃的任务会显示在这里。":"没有符合条件的任务");
        adapter.notifyDataSetChanged();
        if (reset) list.setSelection(0);
        else if (anchor!=null) {
            int index=ActiveTasks.position(rows,anchor);
            if (index>=0 && (!showing || index!=list.getFirstVisiblePosition()))
                list.setSelectionFromTop(index,anchorTop);
        }
        anchor=null;
    }

    private final class Rows extends BaseAdapter {
        public int getCount() { return rows.size(); }
        public Task getItem(int position) { return rows.get(position); }
        public long getItemId(int position) { return position; }
        public View getView(int i,View recycled,ViewGroup parent) {
            Row row=recycled==null?new Row():(Row)recycled;
            row.bind(rows.get(i));
            return row;
        }
    }

    private final class Row extends LinearLayout {
        final TextView title=w.text("",15,w.fg,true),status=w.line("",12,w.muted,true);
        final TextView location=w.line("",12,w.muted,false),meta=w.line("",12,w.muted,false);
        final Button jump=w.button("进入画布",false,()->{
            Task task=(Task)getTag();
            if (isShown() && rows.contains(task)) canvas.accept(task.pageId);
        });
        Row() {
            super(w.activity);
            setOrientation(VERTICAL);
            w.pad(this,14,7);
            LinearLayout head=w.box(false),info=w.box(false);
            title.setMaxLines(2);
            title.setEllipsize(TextUtils.TruncateAt.END);
            head.addView(title,grow());
            head.addView(status);
            addView(head);
            LinearLayout copy=w.box(true);
            copy.addView(location);
            copy.addView(meta);
            info.addView(copy,grow());
            jump.setFocusable(false);
            jump.setTextSize(12);
            info.addView(jump,-2,w.dp(48));
            addView(info);
        }
        void bind(Task task) {
            setTag(task);
            title.setText(task.title);
            title.setPadding(WorkspaceProtocol.str(task.summary,"parentId").isEmpty()?0:w.dp(14),0,0,0);
            title.setTextColor(w.fg);
            location.setText(task.location);
            location.setTextColor(w.muted);
            String queue=WorkspaceWidgets.queueLabel(task.summary),time=task.time>0?WorkspaceWidgets.activityTime(java.time.Instant.ofEpochMilli(task.time)):"";
            meta.setText(queue.isEmpty()?time:time.isEmpty()?queue:queue+"  ·  "+time);
            meta.setVisibility(meta.length()>0?VISIBLE:GONE);
            meta.setTextColor(WorkspaceWidgets.queueIssue(task.summary)?w.warning:w.muted);
            status.setTag(null);
            boolean running=RunningState.executing(task.summary);
            RunningLight.row(this,w,running);
            w.stateBadge(status,task.state,running);
            if (task.waiting) status.setText("待答");
            w.style(jump,false);
            w.pad(jump,9,0);
            jump.setContentDescription("进入画布，"+task.location);
        }
    }
}
