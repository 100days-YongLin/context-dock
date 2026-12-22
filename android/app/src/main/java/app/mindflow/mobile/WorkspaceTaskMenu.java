package app.mindflow.mobile;

import android.app.AlertDialog;
import android.content.res.ColorStateList;
import android.graphics.Rect;
import android.graphics.drawable.ColorDrawable;
import android.text.TextUtils;
import android.view.View;
import android.view.ViewGroup;
import android.widget.ArrayAdapter;
import android.widget.ListView;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.RadioButton;
import android.widget.RadioGroup;
import java.util.List;
import org.json.JSONException;
import org.json.JSONObject;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.Map;
import java.util.UUID;
import java.util.function.Consumer;

import static app.mindflow.mobile.WorkspaceProtocol.*;

/** Task names and uncertain receipts stay separate from message and image drafts. */
final class WorkspaceTaskMenu {
    enum Action {
        CHILD("child","canCreateChild","新增子任务"),
        SIBLING("sibling","canCreateSibling","新增同项目平级任务"),
        RENAME("rename","canRenameTask","重命名任务");

        final String op,flag,label;
        Action(String op,String flag,String label) { this.op=op; this.flag=flag; this.label=label; }
        boolean allowed(JSONObject node) {
            return node!=null && Boolean.TRUE.equals(node.opt(flag))
                && (this==RENAME || !node.has("taskAgents") || !TaskManagement.agents(node).isEmpty());
        }
    }

    interface Submit { void send(String owner,Action action,JSONObject input,Consumer<String> finish); }

    private final WorkspaceWidgets w;
    private final Consumer<AlertDialog> track;
    private final Submit submit;
    private final Map<String,JSONObject> pending=new HashMap<>();

    WorkspaceTaskMenu(WorkspaceWidgets w,Consumer<AlertDialog> track,Submit submit) {
        this.w=w;
        this.track=track;
        this.submit=submit;
    }

    static boolean visible(JSONObject node) {
        for (Action action:Action.values()) if (action.allowed(node)) return true;
        return false;
    }

    void show(String owner,JSONObject page,JSONObject node) {
        ArrayList<Action> choices=new ArrayList<>();
        ArrayList<String> labels=new ArrayList<>();
        for (Action action:Action.values()) if (action.allowed(node)) {
            choices.add(action);
            labels.add(action.label);
        }
        if (choices.isEmpty()) return;
        // Keep the fixed heading compact. The form shows the full source name.
        CharSequence subject=TextUtils.ellipsize(nameOf(node).replaceAll("[\\r\\n]+"," "),
            w.text("",19,w.fg,true).getPaint(),w.dp(156),TextUtils.TruncateAt.MIDDLE);
        WorkspaceSheet menu=new WorkspaceSheet(w,"任务操作 · "+subject);
        ListView list=new ListView(w.activity);
        list.setDivider(new ColorDrawable(w.border));
        list.setDividerHeight(Math.max(1,w.dp(1)/2));
        list.setPadding(w.dp(16),0,w.dp(16),w.dp(8));
        list.setAdapter(new ArrayAdapter<String>(w.activity,android.R.layout.simple_list_item_1,labels) {
            @Override public View getView(int position,View recycled,ViewGroup parent) {
                Action action=choices.get(position);
                LinearLayout row=w.box(false);
                row.setMinimumHeight(w.dp(56));
                w.pad(row,4,14);
                TextView label=w.text(heading(action),16,w.fg,true);
                row.addView(label,new LinearLayout.LayoutParams(0,-2,1));
                TextView arrow=w.text("›",22,w.muted,false);
                arrow.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
                w.pad(arrow,8,0);
                row.addView(arrow);
                return row;
            }
        });
        list.setOnItemClickListener((parent,row,index,id)->{
            if (!menu.isShowing()) return;
            menu.dismiss();
            edit(owner,page,node,choices.get(index));
        });
        menu.content(list);
        track.accept(menu);
        menu.show();
    }

    private static String nameOf(JSONObject node) {
        String name=str(node,"title").trim();
        return name.isEmpty()?"未命名任务":name;
    }

    private static String heading(Action action) {
        return action==Action.SIBLING?"新增平级任务":action.label;
    }

    private TextView field(String text) {
        TextView label=w.text(text,14,w.fg,true);
        label.setPadding(0,w.dp(14),0,w.dp(6));
        return label;
    }

    private void engines(LinearLayout form,List<String> agents,RadioGroup choices,JSONObject prior) {
        if (agents.isEmpty()) return;
        if (agents.size()==1) {
            TextView only=w.text("执行引擎 · "+label(agents.get(0)),14,w.muted,false);
            only.setPadding(0,w.dp(14),0,0);
            form.addView(only);
            return;
        }
        form.addView(field("执行引擎"));
        choices.setOrientation(LinearLayout.VERTICAL);
        choices.setBackground(w.pill(w.recessed,14));
        w.pad(choices,4,4);
        for (String agent:agents) {
            RadioButton option=new RadioButton(w.activity);
            option.setId(View.generateViewId());
            option.setText(label(agent));
            option.setTextSize(15);
            option.setTextColor(w.fg);
            option.setButtonTintList(ColorStateList.valueOf(w.accent));
            option.setMinHeight(w.dp(48));
            option.setSingleLine(false);
            w.pad(option,6,6);
            choices.addView(option,-1,-2);
            if (agent.equals(str(prior,"agent")) || choices.getChildCount()==1) choices.check(option.getId());
        }
        form.addView(choices,-1,-2);
    }

    private static void feedback(TextView hint,String message) {
        hint.setText(message);
        hint.setVisibility(View.VISIBLE);
        hint.post(()->{
            if (hint.isShown()) hint.requestRectangleOnScreen(new Rect(0,0,hint.getWidth(),hint.getHeight()));
        });
    }

    private void edit(String owner,JSONObject page,JSONObject node,Action action) {
        String key=action.op+":"+owner;
        JSONObject prior=pending.get(key);
        boolean rename=action==Action.RENAME;
        List<String> agents=rename?java.util.Collections.emptyList():TaskManagement.agents(node);
        LinearLayout form=w.box(true);
        w.pad(form,20,14);
        String relation=rename?"当前任务":action==Action.CHILD?"父任务":"参照任务";
        TextView source=w.text(relation+" · "+nameOf(node),14,w.muted,false);
        form.addView(source);
        if (action==Action.SIBLING) {
            TextView level=w.text(str(node,"parentId").isEmpty()?"在当前项目中新建根任务":"新任务与当前任务共用父任务",14,w.muted,false);
            level.setPadding(0,w.dp(4),0,0);
            form.addView(level);
        }
        TextView caption=field(rename?"新名称":"任务名称");
        form.addView(caption);
        EditText title=w.editor("输入任务名称",()->{});
        title.setId(View.generateViewId());
        caption.setLabelFor(title.getId());
        title.setSingleLine();
        title.setMinHeight(w.dp(48));
        title.setText(prior!=null?str(prior,"title"):rename?str(node,"title"):"");
        title.selectAll();
        form.addView(title,-1,-2);
        String retry=rename || agents.size()<2?"保持名称不变可重试原请求。":"保持名称和引擎不变可重试原请求。";
        TextView hint=w.text(prior!=null?"上次结果未确认。"+retry:"",14,w.warning,false);
        hint.setVisibility(prior==null?View.GONE:View.VISIBLE);
        hint.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        hint.setPadding(0,w.dp(8),0,0);
        form.addView(hint);
        RadioGroup choices=new RadioGroup(w.activity);
        engines(form,agents,choices,prior);
        WorkspaceSheet dialog=new WorkspaceSheet(w,heading(action));
        dialog.content(form);
        dialog.editor(title);
        Button cancel=dialog.action(AlertDialog.BUTTON_NEGATIVE,"取消",dialog::cancel);
        Button ok=dialog.action(AlertDialog.BUTTON_POSITIVE,rename?"保存":"创建并打开",null);
        ok.setOnClickListener(v->{
            if (!ok.isEnabled() || !dialog.isShowing()) return;
            String name=title.getText().toString().trim();
            if (name.isEmpty()) { feedback(hint,"请输入任务名称。"); return; }
            if (name.length()>128 || name.matches("(?s).*[\\p{C}\\p{Zl}\\p{Zp}].*")) {
                feedback(hint,"名称最多 128 个字符，不能包含换行或控制字符。"); return;
            }
            if (rename && name.equals(str(node,"title"))) { feedback(hint,"请输入新的任务名称。"); return; }
            JSONObject last=pending.get(key);
            JSONObject input=target(page,node);
            try {
                if (!agents.isEmpty()) {
                    int index=agents.size()==1?0:choices.indexOfChild(choices.findViewById(choices.getCheckedRadioButtonId()));
                    input.put("agent",agents.get(index));
                }
                input.put("op",action.op).put("title",name).put("requestId",
                    name.equals(str(last,"title")) && str(input,"agent").equals(str(last,"agent"))
                        ?str(last,"requestId"):UUID.randomUUID().toString());
            } catch (JSONException e) { throw new IllegalArgumentException(e); }
            if (!TaskManagement.valid(input)) { feedback(hint,"请核对任务名称和会话。"); return; }
            pending.put(key,input);
            for (int i=0;i<choices.getChildCount();i++) choices.getChildAt(i).setEnabled(false);
            WorkspaceWidgets.enable(ok,false);
            WorkspaceWidgets.enable(cancel,false);
            dialog.setCancelable(false);
            title.setEnabled(false);
            hint.setVisibility(View.GONE);
            ok.setText(rename?"保存中…":"创建中…");
            submit.send(owner,action,input,error->{
                if (error==null) {
                    pending.remove(key);
                    dialog.dismiss();
                } else if (dialog.isShowing()) {
                    ok.setText(rename?"保存":"创建并打开");
                    feedback(hint,error);
                    for (int i=0;i<choices.getChildCount();i++) choices.getChildAt(i).setEnabled(true);
                    title.setEnabled(true);
                    dialog.setCancelable(true);
                    WorkspaceWidgets.enable(cancel,true);
                    WorkspaceWidgets.enable(ok,true);
                }
            });
        });
        track.accept(dialog);
        dialog.show();
    }

    private static String label(String agent) {
        return "antigravity".equals(agent)?"Antigravity":"Codex";
    }

    static JSONObject receipt(JSONObject result,JSONObject input,String connection) {
        JSONObject snap=result==null?null:result.optJSONObject("snapshot");
        if (!sentTo(snap,str(input,"pageId")) ||
                (snap.has("connectionId") && !connection.equals(snap.opt("connectionId")))) return null;
        JSONObject page=array(snap,"pages").optJSONObject(0);
        JSONObject source=find(array(page,"nodes"),str(input,"nodeId"));
        JSONObject task=find(array(page,"nodes"),str(result,"taskId"));
        if (source==null || task==null || !str(input,"expectedSessionId").equals(str(source,"orcaSessionId"))
                || !str(input,"title").equals(str(task,"title"))) return null;
        if ("rename".equals(str(input,"op"))) return source==task?task:null;
        if (source==task || !input.optString("agent","codex").equals(str(task,"agent"))) return null;
        String parent="child".equals(str(input,"op"))?str(source,"id"):str(source,"parentId");
        return parent.equals(str(task,"parentId"))?task:null;
    }
}
