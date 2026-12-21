package app.mindflow.mobile;

import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ListView;

import org.json.JSONObject;

import java.util.function.Consumer;

import static app.mindflow.mobile.WorkspaceProtocol.*;

/** The map and task list live for one canvas. Neither shares chat's scroll state. */
final class WorkspaceOverview extends LinearLayout {
    private final WorkspaceWidgets ui;
    private final Consumer<JSONObject> open;
    private final Button mapTab, listTab, update;
    private final LinearLayout tools,modes;
    private final MindMapView map;
    private final FrameLayout body;
    private WorkspaceTaskList tasks;
    private JSONObject page, mapped;
    private boolean listing;
    private String anchor="";
    private int first, offset;

    WorkspaceOverview(WorkspaceWidgets ui, Consumer<JSONObject> open) {
        super(ui.activity);
        this.ui=ui;
        this.open=open;
        setOrientation(VERTICAL);
        tools=ui.box(false);
        tools.setBackgroundColor(ui.surface);
        ui.pad(tools,10,4);
        mapTab=ui.button("脑图",true,()->select(false));
        listTab=ui.button("列表",false,()->select(true));
        update=ui.button("检查更新",false,()->AppUpdate.check(ui.activity));
        update.setBackgroundColor(ui.surface);
        ActionIcon.apply(update,ActionIcon.Symbol.UPDATE);
        modes=ui.box(false);
        modes.setBackground(ui.pill(ui.recessed,10));
        ui.pad(modes,3,3);
        tools.addView(modes,new LayoutParams(0,-2,1));
        for (Button button:new Button[]{mapTab,listTab}) {
            ui.pad(button,10,2);
            button.setSingleLine(false);
            button.setGravity(android.view.Gravity.CENTER);
            LayoutParams params=new LayoutParams(0,-2,1);
            if (button!=mapTab) params.leftMargin=ui.dp(4);
            modes.addView(button,params);
        }
        styleModes();
        ActionIcon.centerLabel(mapTab);
        ActionIcon.centerLabel(listTab);
        tools.addView(update);
        mapTab.setSelected(true);
        addView(tools,-1,-2);
        body=new FrameLayout(ui.activity);
        map=new MindMapView(ui.activity,this::choose);
        body.addView(map,-1,-1);
        addView(body,new LayoutParams(-1,0,1));
    }

    void refreshTheme() {
        tools.setBackgroundColor(ui.surface);
        modes.setBackground(ui.pill(ui.recessed,10));
        update.setBackgroundColor(ui.surface);
        update.setTextColor(ui.accent);
        ActionIcon.apply(update,ActionIcon.Symbol.UPDATE);
        styleModes();
        map.refreshTheme(ui.dark);
        if (tasks!=null) {
            rememberList();
            body.removeView(tasks.list);
            tasks=null;
            if (listing && page!=null) showPage();
        }
    }

    private void choose(JSONObject item) {
        if (!isShown() || page==null) return;
        JSONObject live=find(array(page,"nodes"),str(item,"id"));
        if (live==null || !str(live,"orcaSessionId").equals(str(item,"orcaSessionId"))
                || !str(live,"runtime").equals(str(item,"runtime"))) return;
        rememberList();
        open.accept(live);
    }

    private void select(boolean list) {
        if (listing==list || page==null) return;
        rememberList();
        listing=list;
        mapTab.setSelected(!list);
        listTab.setSelected(list);
        styleModes();
        showPage();
    }

    private void styleModes() {
        for (Button button:new Button[]{mapTab,listTab}) {
            boolean active=(button==listTab)==listing;
            button.setBackground(ui.pill(active?ui.surface:ui.recessed,8));
            button.setTextColor(active?ui.fg:ui.muted);
            button.setTextSize(14);
            button.setMinHeight(ui.dp(48));
            ActionIcon.leading(button,button==mapTab?ActionIcon.Symbol.MAP:ActionIcon.Symbol.LIST,
                active?ui.accent:ui.muted);
            button.setTypeface(active?android.graphics.Typeface.DEFAULT_BOLD:android.graphics.Typeface.DEFAULT);
        }
    }

    private void rememberList() {
        if (!listing || tasks==null) return;
        ListView list=tasks.list;
        if (list.getChildCount()==0) return;
        first=list.getFirstVisiblePosition();
        offset=list.getChildAt(0).getTop()-list.getPaddingTop();
        anchor=str(tasks.getItem(first),"id");
    }

    void submit(JSONObject current) {
        page=current;
        setVisibility(VISIBLE);
        showPage();
    }

    private void showPage() {
        map.setVisibility(listing?GONE:VISIBLE);
        if (tasks!=null) tasks.list.setVisibility(listing?VISIBLE:GONE);
        // Both modes use one graph per snapshot, including changes received in list mode.
        if (mapped!=page && (mapped==null || !str(mapped,"id").equals(str(page,"id"))
                || !sameRows(array(mapped,"nodes"),array(page,"nodes")))) {
            map.submit(page);
        }
        mapped=page;
        if (!listing) return;
        if (tasks==null) {
            tasks=new WorkspaceTaskList(ui,this::choose);
            body.addView(tasks.list,-1,-1);
        }
        tasks.showTasks(map.layoutSnapshot());
        // Restore once on return. Never interrupt a fling on an ordinary poll.
        if (anchor.isEmpty()) return;
        int position=Math.min(first,tasks.getCount()-1);
        for (int i=0;i<tasks.getCount();i++) {
            if (anchor.equals(str(tasks.getItem(i),"id"))) {
                position=i;
                break;
            }
        }
        anchor="";
        tasks.list.setSelectionFromTop(position,offset);
    }

    void clear() {
        mapped=page=null;
        anchor="";
        map.clear();
        if (tasks!=null) {
            tasks.clear();
            body.removeView(tasks.list);
            tasks=null;
        }
    }
}
