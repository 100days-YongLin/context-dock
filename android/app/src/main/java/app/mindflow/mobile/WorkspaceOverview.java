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
    private final Button mapTab, listTab;
    private final MindMapView map;
    private final FrameLayout body;
    private WorkspaceFeed tasks;
    private JSONObject page, mapped;
    private boolean listing;
    private String anchor="";
    private int first, offset;

    WorkspaceOverview(WorkspaceWidgets ui, Consumer<JSONObject> open) {
        super(ui.activity);
        this.ui=ui;
        this.open=open;
        setOrientation(VERTICAL);
        LinearLayout tools=ui.box(false);
        tools.setBackgroundColor(ui.surface);
        ui.pad(tools,8,4);
        mapTab=ui.button("脑图",true,()->select(false));
        listTab=ui.button("列表",false,()->select(true));
        Button update=ui.button("检查更新",false,()->AppUpdate.check(ui.activity));
        update.setBackgroundColor(ui.surface);
        for (Button button:new Button[]{mapTab,listTab,update}) {
            ui.pad(button,6,4);
            button.setSingleLine();
            LayoutParams params=new LayoutParams(0,-2,button==update?1.4f:1f);
            if (button!=mapTab) params.leftMargin=ui.dp(4);
            tools.addView(button,params);
        }
        mapTab.setSelected(true);
        addView(tools,-1,-2);
        body=new FrameLayout(ui.activity);
        map=new MindMapView(ui.activity,this::choose);
        body.addView(map,-1,-1);
        addView(body,new LayoutParams(-1,0,1));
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
        ui.style(mapTab,!list);
        ui.style(listTab,list);
        ui.pad(mapTab,6,4);
        ui.pad(listTab,6,4);
        showPage();
    }

    private void rememberList() {
        if (!listing || tasks==null) return;
        ListView list=tasks.list;
        if (list.getChildCount()==0) return;
        first=list.getFirstVisiblePosition();
        offset=list.getChildAt(0).getTop()-list.getPaddingTop();
        anchor=str((JSONObject)tasks.getItem(first),"id");
    }

    void submit(JSONObject current) {
        page=current;
        setVisibility(VISIBLE);
        showPage();
    }

    private void showPage() {
        map.setVisibility(listing?GONE:VISIBLE);
        if (tasks!=null) tasks.list.setVisibility(listing?VISIBLE:GONE);
        if (!listing) {
            if (mapped==null || (mapped!=page && !sameRows(array(mapped,"nodes"),array(page,"nodes")))) {
                map.submit(page);
                mapped=page;
            }
            return;
        }
        if (tasks==null) {
            tasks=new WorkspaceFeed(ui,this::choose,file->{});
            body.addView(tasks.list,-1,-1);
        }
        tasks.show(page,null,null,false);
        // Restore once on return. Never interrupt a fling on an ordinary poll.
        if (anchor.isEmpty()) return;
        int position=Math.min(first,tasks.getCount()-1);
        for (int i=0;i<tasks.getCount();i++) {
            if (anchor.equals(str((JSONObject)tasks.getItem(i),"id"))) {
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
