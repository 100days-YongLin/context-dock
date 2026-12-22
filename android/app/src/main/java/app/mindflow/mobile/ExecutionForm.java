package app.mindflow.mobile;

import android.app.Activity;
import android.app.AlertDialog;
import android.view.View;
import android.view.ViewGroup;
import android.widget.*;
import org.json.JSONArray;
import org.json.JSONObject;
import static android.view.View.*;
import static app.mindflow.mobile.WorkspaceProtocol.*;

final class ExecutionForm {
    private final WorkspaceWidgets w;
    private final Activity activity;
    private final JSONObject page,node;
    final JSONObject catalog;
    final String selectedWorker,selectedModel;
    final LinearLayout form;
    final Spinner workers,models,efforts;
    final CheckBox browser,children;
    final ComposerExecution.TaskAccess access;
    JSONArray workerRows,modelRows,effortRows;

    ExecutionForm(WorkspaceWidgets w,JSONObject page,JSONObject node,JSONObject catalog,String worker,String model,boolean include) {
        this.w=w;
        activity=w.activity;
        this.page=page;
        this.node=node;
        form=w.box(true);
        selectedWorker=worker;
        selectedModel=model;
        this.catalog=catalog;
        form.setPadding(w.dp(20),w.dp(6),w.dp(20),w.dp(16));
        workers=choice("执行机");
        access=taskLimit(catalog).isEmpty()?null:new ComposerExecution.TaskAccess(w,catalog);
        if (access!=null) form.addView(access,-1,-2);
        models=choice("模型");
        efforts=choice("推理强度");
        browser=toggle("后台浏览器",effective(catalog).optBoolean("backgroundBrowser"));
        children=toggle("同时应用到子任务",include);
        String unavailable=unavailableWorkers(catalog);
        if (!unavailable.isEmpty()) form.addView(w.text(unavailable,13,w.muted,false));
        form.addView(w.text("保存设置不会发送消息。接手时，确认发送首条普通消息后才会新建线程，原对话保留。",13,w.muted,false));
    }

    Spinner choice(String title) {
        TextView caption=w.text(title,14,w.fg,true);
        caption.setPadding(0,w.dp(11),0,w.dp(5));
        form.addView(caption);
        Spinner spinner=new Spinner(activity);
        spinner.setTag(caption);
        spinner.setContentDescription(title);
        spinner.setMinimumHeight(w.dp(48));
        spinner.setPopupBackgroundDrawable(w.outlined(w.surface,12));
        form.addView(spinner,-1,-2);
        return spinner;
    }

    CheckBox toggle(String text,boolean checked) {
        CheckBox box=new CheckBox(activity);
        box.setText(text);
        box.setTextColor(w.fg);
        box.setChecked(checked);
        box.setMinHeight(w.dp(48));
        form.addView(box,-1,-2);
        return box;
    }

    void fill(Spinner spinner,JSONArray rows,String selected,Runnable update) {
        java.util.List<String> labels=new java.util.ArrayList<>();
        int index=0;
        for (int i=0;i<rows.length();i++) {
            JSONObject option=rows.optJSONObject(i);
            String id=optionId(rows,i);
            String label=str(option,"label");
            if (label.isEmpty()) label=str(option,"name");
            labels.add(label.isEmpty()?id:label);
            if (id.equals(selected)) index=i;
        }
        spinner.setOnItemSelectedListener(null);
        ArrayAdapter<String> adapter=new ArrayAdapter<>(activity,android.R.layout.simple_spinner_item,labels) {
            private TextView value(int i,boolean popup) {
                boolean selected=!popup || i==spinner.getSelectedItemPosition();
                TextView value=w.text(getItem(i),15,selected?w.accent:w.fg,selected);
                value.setGravity(android.view.Gravity.CENTER_VERTICAL);
                value.setMinHeight(w.dp(48));
                w.pad(value,popup?16:4,8);
                if (popup && selected) value.setBackground(w.pill(w.soft,10));
                return value;
            }
            @Override public View getView(int i,View recycled,ViewGroup parent) { return value(i,false); }
            @Override public View getDropDownView(int i,View recycled,ViewGroup parent) { return value(i,true); }
        };
        spinner.setAdapter(adapter);
        spinner.setEnabled(!labels.isEmpty());
        spinner.setSelection(index,false);
        if (update!=null) {
            spinner.setOnItemSelectedListener(new AdapterView.OnItemSelectedListener() {
                int last=spinner.getSelectedItemPosition();
                public void onItemSelected(AdapterView<?> p,View v,int pos,long id) {
                    if (pos!=last) { last=pos; update.run(); }
                }
                public void onNothingSelected(AdapterView<?> p) {}
            });
            update.run();
        }
    }

    void loadModels() {
        JSONObject worker=workerRows.optJSONObject(workers.getSelectedItemPosition());
        if (access!=null) access.worker(worker);

        modelRows=array(worker,"models");
        fill(models,modelRows,selectedModel(worker,selectedModel),this::loadEfforts);
    }

    void loadEfforts() {
        JSONObject model=modelRows.optJSONObject(models.getSelectedItemPosition());
        String key=optionId(modelRows,models.getSelectedItemPosition());
        String agent=EngineCatalog.agent(catalog,key);
        boolean explicit=!agent.isEmpty();
        if (access!=null) access.setVisibility(explicit?GONE:VISIBLE);
        children.setEnabled(!explicit);
        if (explicit) children.setChecked(false);
        browser.setEnabled(!"antigravity".equals(agent) && browserSupported(workerRows.optJSONObject(workers.getSelectedItemPosition())));
        if (!browser.isEnabled()) browser.setChecked(false);
        effortRows=array(model,"efforts");
        String current=str(effective(catalog),"effort");
        fill(efforts,effortRows,EngineCatalog.hasLevel(model,current)?current:str(model,"defaultEffort"),null);
        efforts.setVisibility(effortRows.length()==0?GONE:VISIBLE);
        ((TextView)efforts.getTag()).setText(
            effortRows.length()==0?"推理强度 · 模型默认":"推理强度");
    }

    AlertDialog show(java.util.function.Consumer<JSONObject> save) {
        workerRows=onlineWorkers(catalog);
        if (workerRows.length()==0) {
            WorkspaceSheet empty=new WorkspaceSheet(w,"暂无可用的执行机");
            String reason=unavailableWorkers(catalog);
            TextView message=w.text(reason.isEmpty()?"请检查执行设备的连接，刷新任务后重试。":reason,15,w.fg,false);
            w.pad(message,20,18);
            empty.content(message);
            empty.action(AlertDialog.BUTTON_POSITIVE,"知道了",empty::dismiss);
            empty.show();
            return empty;
        }
        fill(workers,workerRows,selectedWorker,this::loadModels);
        WorkspaceSheet opened=new WorkspaceSheet(w,"执行设置");
        TextView error=w.text("",14,w.warning,false);
        error.setVisibility(GONE);
        error.setAccessibilityLiveRegion(ACCESSIBILITY_LIVE_REGION_POLITE);
        form.addView(error,-1,-2);
        opened.content(form);
        opened.action(AlertDialog.BUTTON_NEGATIVE,"取消",opened::cancel);
        opened.action(AlertDialog.BUTTON_POSITIVE,"应用",()->{
            if (!opened.isShowing()) return;
            String worker=optionId(workerRows,workers.getSelectedItemPosition());
            String model=optionId(modelRows,models.getSelectedItemPosition());
            String effort=optionId(effortRows,efforts.getSelectedItemPosition());
            if (worker.isEmpty() || model.isEmpty() || effort.isEmpty() && effortRows.length()>0) {
                error.setText("请选择可用的执行机、模型和推理强度。");
                error.setVisibility(VISIBLE);
                error.post(()->error.requestRectangleOnScreen(new android.graphics.Rect(0,0,error.getWidth(),error.getHeight())));
                return;
            }
            opened.dismiss();
            JSONObject input=EngineCatalog.selection(page,node,catalog,worker,model,effort,browser.isChecked(),children.isChecked());
            save.accept(input==null || input.has("agent") || access==null?input:access.apply(input,catalog));
        });
        opened.show();
        return opened;
    }
}
