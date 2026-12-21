package app.mindflow.mobile;

import android.app.Activity;
import android.app.AlertDialog;
import android.view.View;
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
        w.pad(form,20,8);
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
        TextView caption=w.text(title,13,w.muted,true);
        form.addView(caption);
        Spinner spinner=new Spinner(activity);
        spinner.setTag(caption);
        spinner.setContentDescription(title);
        form.addView(spinner,-1,w.dp(48));
        return spinner;
    }

    CheckBox toggle(String text,boolean checked) {
        CheckBox box=new CheckBox(activity);
        box.setText(text);
        box.setTextColor(w.fg);
        box.setChecked(checked);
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
        ArrayAdapter<String> adapter=new ArrayAdapter<>(activity,android.R.layout.simple_spinner_item,labels);
        adapter.setDropDownViewResource(android.R.layout.simple_spinner_dropdown_item);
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
            return new AlertDialog.Builder(activity).setTitle("暂无可用的执行机")
                .setMessage(unavailableWorkers(catalog)).setPositiveButton("知道了",null).show();
        }
        fill(workers,workerRows,selectedWorker,this::loadModels);
        ScrollView scroll=new ScrollView(activity);
        scroll.addView(form);
        AlertDialog opened=new AlertDialog.Builder(activity).setTitle("执行设置").setView(scroll)
            .setNegativeButton("取消",null).setPositiveButton("应用",null).show();
        opened.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener(v->{
            if (!opened.isShowing()) return;
            String worker=optionId(workerRows,workers.getSelectedItemPosition());
            String model=optionId(modelRows,models.getSelectedItemPosition());
            String effort=optionId(effortRows,efforts.getSelectedItemPosition());
            if (worker.isEmpty() || model.isEmpty() || effort.isEmpty() && effortRows.length()>0) {
                Toast.makeText(activity,"请选择可用的执行机、模型和推理强度。",Toast.LENGTH_SHORT).show();
                return;
            }
            opened.dismiss();
            JSONObject input=EngineCatalog.selection(page,node,catalog,worker,model,effort,browser.isChecked(),children.isChecked());
            save.accept(input==null || input.has("agent") || access==null?input:access.apply(input,catalog));
        });
        return opened;
    }
}
