package app.mindflow.mobile;

import android.graphics.Canvas;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.drawable.RippleDrawable;
import android.content.res.ColorStateList;
import android.view.Gravity;
import android.view.View;
import android.view.accessibility.AccessibilityNodeInfo;
import android.widget.Button;
import android.widget.HorizontalScrollView;
import android.widget.LinearLayout;
import android.widget.TextView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.function.Consumer;

import app.mindflow.mobile.CanvasTabState.Group;
import app.mindflow.mobile.CanvasTabState.Tab;

import static app.mindflow.mobile.WorkspaceProtocol.str;

/** Two independent tracks over the current grant's ordered directory. Only a
 * verified snapshot changes selection or the remembered page of a group. */
final class CanvasTabs extends LinearLayout {
    private final WorkspaceWidgets w;
    private final Consumer<String> choose;
    private final Track groups,pages;
    private final Button find;
    private final View divider,edge;
    private final CanvasTabState state=new CanvasTabState();
    private JSONArray index;
    private String current="";
    private int activeCount=-1;
    private boolean working,failed;
    private Runnable enterOverview;
    private Consumer<String> selectPartition;
    private List<Tab> partitions;

    void overviewActions(Runnable enter,Consumer<String> select) {
        enterOverview=enter;
        selectPartition=select;
    }

    // A null partition strip means the regular canvas is visible. An empty
    // overview still has its own first tab and never invents a canvas ID.
    void overview(int count,boolean live,boolean failure,List<Tab> strip) {
        boolean upper=count!=activeCount || working!=live || failed!=failure || (strip==null)!=(partitions==null);
        boolean lower=strip!=partitions;
        activeCount=count;
        working=live;
        failed=failure;
        partitions=strip;
        if (upper) groups.bind(state.groups);
        if (lower) pages.bind(state.pages);
    }

    CanvasTabs(WorkspaceWidgets widgets,Runnable search,Consumer<String> choose) {
        super(widgets.activity);
        w=widgets;
        this.choose=choose;
        setOrientation(VERTICAL);
        setSaveFromParentEnabled(false);
        setBackgroundColor(w.surface);
        setVisibility(GONE);
        groups=new Track(true);
        pages=new Track(false);
        addView(groups,-1,-2);
        LinearLayout lower=w.box(false);
        lower.addView(pages,new LayoutParams(0,-2,1));
        divider=new View(w.activity);
        divider.setBackgroundColor(w.border);
        lower.addView(divider,Math.max(1,w.dp(1)),w.dp(20));
        find=ActionIcon.apply(w.button("搜索画布",false,search),ActionIcon.Symbol.SEARCH,"搜索全部画布");
        lower.addView(find,w.dp(48),w.dp(48));
        addView(lower,-1,-2);
        edge=new View(w.activity);
        edge.setBackgroundColor(w.border);
        addView(edge,-1,Math.max(1,w.dp(1)));
    }

    void refreshTheme() {
        setBackgroundColor(w.surface);
        divider.setBackgroundColor(w.border);
        edge.setBackgroundColor(w.border);
        w.style(find,false);
        ActionIcon.apply(find,ActionIcon.Symbol.SEARCH,"搜索全部画布");
        groups.restyle(state.groups);
        pages.restyle(state.pages);
    }

    void clear() {
        current="";
        index=null;
        activeCount=-1;
        partitions=null;
        state.clear();
        groups.reset();
        pages.reset();
        setVisibility(GONE);
    }

    // CanvasDirectory already validates membership and emits rows in PC order.
    // A legacy directory has no group attributes and forms one flat group.
    void submit(JSONArray rows,String selected) {
        if (rows==null) { if (index!=null) clear(); return; }
        if (selected.equals(current) && WorkspaceProtocol.sameRows(index,rows)) return;
        Map<String,Group> directory=new LinkedHashMap<>();
        String active=null;
        for (int i=0;i<rows.length();i++) {
            JSONObject row=rows.optJSONObject(i);
            String id=str(row,"id"),title=str(row,"title").trim();
            String key=str(row,"groupId"),label=str(row,"groupTitle").trim();
            if (id.isEmpty()) continue;
            Group group=directory.computeIfAbsent(key,k->new Group(label.isEmpty()?"全部画布":label));
            group.pages.put(id,title.isEmpty()?"未命名画布":title);
            if (selected.equals(id)) active=key;
        }
        if (active==null) { clear(); return; }
        index=rows;
        current=selected;
        List<Tab> oldGroups=state.groups,oldPages=state.pages;
        state.update(directory,active,selected);
        if (state.groups!=oldGroups) groups.bind(state.groups);
        if (state.pages!=oldPages) pages.bind(state.pages);
        setVisibility(VISIBLE);
    }

    private final class Track extends HorizontalScrollView {
        final boolean upper;
        final LinearLayout row;
        View active;
        boolean reveal;

        Track(boolean upper) {
            super(w.activity);
            this.upper=upper;
            setHorizontalScrollBarEnabled(false);

            row=w.box(false);
            w.pad(row,upper?10:6,0);
            addView(row);
        }

        void reset() {
            active=null;
            row.removeAllViews();
            reveal=true;
        }

        void restyle(List<Tab> tabs) {
            boolean pending=reveal;
            bind(tabs);
            reveal=pending;
        }

        void bind(List<Tab> tabs) {
            setBackgroundColor(upper?(w.dark?0xff22242b:0xffe8edf4):w.surface);
            reset();
            if (upper && index!=null && enterOverview!=null)
                addTab("活跃总览","",activeCount,partitions!=null,true);
            if (!upper && partitions!=null) tabs=partitions;
            for (Tab tab:tabs) addTab(tab.label,tab.target,tab.count,tab.selected && (!upper || partitions==null),false);
        }

        void addTab(String label,String id,int count,boolean selected,boolean overview) {
            LinearLayout tab=w.box(false);
            tab.setGravity(Gravity.CENTER);
            tab.setMinimumHeight(w.dp(48));
            tab.setMinimumWidth(w.dp(48));
            w.pad(tab,upper?12:10,0);
            TextView title=w.line(label,13,selected?(upper?w.fg:w.accent):w.muted,selected);
            if (overview && (working || failed)) {
                TextView indicator=w.line("●",10,failed?w.warning:w.accent,true);
                indicator.setPadding(0,0,w.dp(5),0);
                tab.addView(indicator);
            }
            title.setMaxWidth(w.dp(upper?138:174));
            tab.addView(title);
            if (upper && count>=0) {
                TextView badge=w.line(String.valueOf(count),11,selected?w.accent:w.muted,true);
                badge.setBackground(w.pill(selected?w.soft:w.border,12));
                badge.setGravity(Gravity.CENTER);
                badge.setMinWidth(w.dp(19));
                w.pad(badge,5,1);
                LinearLayout.LayoutParams p=new LinearLayout.LayoutParams(-2,-2);
                p.setMarginStart(w.dp(6));
                tab.addView(badge,p);
            }
            tab.setSelected(selected);
            tab.setFocusable(true);
            tab.setContentDescription(overview && count<0?"活跃总览，数据不可用":
                overview?"活跃总览，"+count+" 个活跃任务树"+(working?"，运行中":"")+(failed?"，有失败":""):
                !upper && partitions!=null?"活跃分区，"+label:(upper?"分组，":"画布，")+label+(upper?"，"+count+" 张画布":""));
            tab.setTooltipText(label);
            tab.setForeground(new RippleDrawable(ColorStateList.valueOf(w.border),null,w.pill(0xffffffff,10)));
            tab.setAccessibilityDelegate(new AccessibilityDelegate(){
                @Override public void onInitializeAccessibilityNodeInfo(View v,AccessibilityNodeInfo info) {
                    super.onInitializeAccessibilityNodeInfo(v,info);
                    info.setClassName(Button.class.getName());
                    info.setSelected(v.isSelected());
                }
            });
            tab.setOnClickListener(v->{
                if (v.getParent()!=row || !v.isShown()) return;
                if (overview) enterOverview.run();
                else if (!upper && partitions!=null) selectPartition.accept(id);
                else if (partitions!=null || !id.equals(current)) choose.accept(id);
            });
            row.addView(tab);
            if (selected) active=tab;
        }

        @Override protected void onLayout(boolean changed,int l,int t,int r,int b) {
            super.onLayout(changed,l,t,r,b);
            if (active==null || getWidth()<=0 || getHeight()<=0 || !(reveal || changed)) return;
            reveal=false;
            int inset=w.dp(upper?10:6);
            int x=getScrollX();
            if (active.getLeft()-inset<x) x=active.getLeft()-inset;
            else if (active.getRight()+inset>x+getWidth()) x=active.getRight()+inset-getWidth();
            scrollTo(x,0);
        }

        private final Paint ink=new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Path shape=new Path();

        @Override protected void dispatchDraw(Canvas c) {
            if (active!=null) {
                float left=active.getLeft(),right=active.getRight(),bottom=getHeight();
                ink.setColor(upper?w.surface:w.soft);
                if (upper) {
                    float radius=w.dp(10),top=w.dp(4);
                    shape.rewind();
                    shape.moveTo(left-radius,bottom);
                    shape.quadTo(left,bottom,left,bottom-radius);
                    shape.lineTo(left,top+radius);
                    shape.quadTo(left,top,left+radius,top);
                    shape.lineTo(right-radius,top);
                    shape.quadTo(right,top,right,top+radius);
                    shape.lineTo(right,bottom-radius);
                    shape.quadTo(right,bottom,right+radius,bottom);
                    shape.close();
                    c.drawPath(shape,ink);
                    ink.setColor(w.border);
                    for (int i=1;i<row.getChildCount();i++) {
                        View item=row.getChildAt(i);
                        if (item==active || row.getChildAt(i-1)==active) continue;
                        float x=item.getLeft();
                        c.drawRect(x,bottom/2-w.dp(7),x+w.dp(1),bottom/2+w.dp(7),ink);
                    }
                } else {
                    float radius=w.dp(9),dy=w.dp(7);
                    c.drawRoundRect(left,dy,right,bottom-dy,radius,radius,ink);
                }
            }
            super.dispatchDraw(c);
        }
    }
}
