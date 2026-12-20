package app.mindflow.mobile;

import android.app.AlertDialog;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.RadioButton;
import android.widget.RadioGroup;
import android.widget.ScrollView;
import android.view.View;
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
        AlertDialog menu=new AlertDialog.Builder(w.activity).setTitle(str(node,"title"))
            .setItems(labels.toArray(new String[0]),(d,i)->edit(owner,page,node,choices.get(i)))
            .setNegativeButton("取消",null).create();
        track.accept(menu);
        menu.show();
    }

    private void edit(String owner,JSONObject page,JSONObject node,Action action) {
        String key=action.op+":"+owner;
        JSONObject prior=pending.get(key);
        boolean rename=action==Action.RENAME;
        List<String> agents=rename?java.util.Collections.emptyList():TaskManagement.agents(node);
        RadioGroup choices=new RadioGroup(w.activity);
        LinearLayout form=w.box(true);
        w.pad(form,24,12);
        TextView source=w.text("当前任务 · "+str(node,"title"),14,w.muted,false);
        source.setMaxLines(2);
        form.addView(source);
        if (agents.size()==1) {
            form.addView(w.text("执行引擎 · "+label(agents.get(0)),14,w.muted,false));
        } else if (agents.size()>1) {
            form.addView(w.text("执行引擎",14,w.muted,false));
            for (String agent:agents) {
                RadioButton option=new RadioButton(w.activity);
                option.setId(View.generateViewId());
                option.setText(label(agent));
                option.setTextSize(14);
                option.setTextColor(w.fg);
                option.setMinHeight(w.dp(44));
                choices.addView(option,-1,-2);
                if (agent.equals(str(prior,"agent")) || choices.getChildCount()==1) choices.check(option.getId());
            }
            form.addView(choices);
        }
        EditText title=w.editor("任务名称",()->{});
        title.setSingleLine();
        title.setText(prior!=null?str(prior,"title"):rename?str(node,"title"):"");
        title.selectAll();
        form.addView(title);
        TextView hint=w.text(prior!=null?"上次结果未确认。保持名称和引擎不变可重试原请求。":"",14,w.warning,false);
        form.addView(hint);
        ScrollView scroll=new ScrollView(w.activity);
        scroll.addView(form);
        AlertDialog dialog=new AlertDialog.Builder(w.activity).setTitle(action.label).setView(scroll)
            .setNegativeButton("取消",null).setPositiveButton(rename?"保存":"创建并打开",null).create();
        track.accept(dialog);
        dialog.getWindow().setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_STATE_ALWAYS_VISIBLE);
        dialog.show();
        title.requestFocus();
        Button ok=dialog.getButton(AlertDialog.BUTTON_POSITIVE);
        Button cancel=dialog.getButton(AlertDialog.BUTTON_NEGATIVE);
        ok.setOnClickListener(v->{
            if (!ok.isEnabled() || !dialog.isShowing()) return;
            String name=title.getText().toString().trim();
            if (name.isEmpty()) { hint.setText("请输入任务名称。"); return; }
            if (name.length()>128 || name.matches("(?s).*[\\p{C}\\p{Zl}\\p{Zp}].*")) {
                hint.setText("名称最多 128 个字符，不能包含换行或控制字符。"); return;
            }
            if (rename && name.equals(str(node,"title"))) { hint.setText("请输入新的任务名称。"); return; }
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
            if (!TaskManagement.valid(input)) { hint.setText("请核对任务名称和会话。"); return; }
            pending.put(key,input);
            for (int i=0;i<choices.getChildCount();i++) choices.getChildAt(i).setEnabled(false);
            ok.setEnabled(false);
            cancel.setEnabled(false);
            dialog.setCancelable(false);
            title.setEnabled(false);
            hint.setText(rename?"正在保存…":"正在创建…");
            submit.send(owner,action,input,error->{
                if (error==null) {
                    pending.remove(key);
                    dialog.dismiss();
                } else if (dialog.isShowing()) {
                    hint.setText(error);
                    for (int i=0;i<choices.getChildCount();i++) choices.getChildAt(i).setEnabled(true);
                    title.setEnabled(true);
                    dialog.setCancelable(true);
                    cancel.setEnabled(true);
                    ok.setEnabled(true);
                }
            });
        });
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
