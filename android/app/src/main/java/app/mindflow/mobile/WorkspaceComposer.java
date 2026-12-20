package app.mindflow.mobile;

import android.content.ClipData;
import android.content.ClipboardManager;
import android.text.TextUtils;
import android.view.ContextThemeWrapper;
import android.view.Gravity;
import android.view.View;
import android.view.inputmethod.InputMethodManager;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.PopupMenu;
import android.widget.TextView;

import org.json.JSONObject;
import java.util.List;

import static app.mindflow.mobile.WorkspaceProtocol.*;

/** Draft-only tools. Dispatch and confirmation stay in WorkspaceView. */
final class WorkspaceComposer extends LinearLayout {
    private final WorkspaceWidgets w;
    private final EditText editor;
    private final Button slash, file, more;
    private final TextView status;
    private final Runnable access;
    private List<String> names;
    private String key="";
    private boolean directMode, allowed;
    private PopupMenu menu;

    WorkspaceComposer(WorkspaceWidgets w,EditText editor,Button send,Runnable access,Runnable pickTextFile) {
        super(w.activity);
        this.w=w;
        this.editor=editor;
        this.access=access;
        setGravity(Gravity.CENTER_VERTICAL);
        setPadding(0,w.dp(4),0,0);
        slash=tool("/ 指令",this::chooseCommand);
        file=tool("引用文件",pickTextFile);
        file.setTooltipText("将 UTF-8 文本追加到草稿");
        file.setContentDescription("引用文件，将 UTF-8 文本追加到草稿");
        WorkspaceWidgets.enable(file,false);
        more=tool("更多",this::showMore);
        status=w.text("",12,w.muted,false);
        status.setSingleLine();
        status.setEllipsize(TextUtils.TruncateAt.END);
        status.setGravity(Gravity.END);
        w.pad(status,8,0);
        addView(status,new LayoutParams(0,-2,1));
        addView(send);
    }

    private Button tool(String text,Runnable click) {
        Button b=w.button(text,false,click);
        w.pad(b,10,4);
        b.setMinWidth(w.dp(48));
        addView(b);
        return b;
    }

    void bind(String owner,JSONObject node,List<String> commands,boolean enabled,String text,boolean conflict,boolean canQuote) {
        WorkspaceWidgets.enable(file,canQuote);
        String next=owner+"\n"+engine(node);
        if (!next.equals(key) || allowed!=enabled || !commands.equals(names)) dismiss();
        key=next;
        names=commands;
        allowed=enabled;
        directMode=direct(node);
        boolean goal=text.startsWith("/goal ");
        boolean prefix=text.equals("/");
        boolean wrap=!text.trim().isEmpty() && !text.trim().startsWith("/") && text.length()<=11994
            && !text.trim().matches("(?i)pause|resume|clear")
            && !text.contains("\n") && !text.contains("\r") && names.contains("goal");
        boolean show=enabled && !commands.isEmpty() && (text.isEmpty() || prefix || wrap || goal);
        slash.setVisibility(show?VISIBLE:GONE);
        String title=goal?"转普通":wrap?"设目标":"/ 指令";
        if (!TextUtils.equals(title,slash.getText())) slash.setText(title);
        String label=conflict?"仅排普通消息":goal && directMode?"目标指令":str(node,"model");
        status.setTextColor(conflict?w.warning:w.muted);
        if (!TextUtils.equals(status.getText(),label)) {
            status.setText(label);
            status.setTooltipText(label);
        }
    }

    void dismiss() {
        if (menu!=null) menu.dismiss();
        menu=null;
    }

    @Override protected void onVisibilityChanged(View view,int visibility) {
        super.onVisibilityChanged(view,visibility);
        if (visibility!=VISIBLE) dismiss();
    }

    private PopupMenu popup(Button anchor) {
        dismiss();
        int theme=w.dark?android.R.style.Theme_Material:android.R.style.Theme_Material_Light;
        menu=new PopupMenu(new ContextThemeWrapper(getContext(),theme),anchor);
        PopupMenu current=menu;
        current.setOnDismissListener(m->{ if (menu==m) menu=null; });
        return current;
    }

    private void item(PopupMenu popup,String title,Runnable action) {
        popup.getMenu().add(title).setOnMenuItemClickListener(i->{
            if (menu==popup && isShown() && editor.isEnabled()) action.run();
            return true;
        });
    }

    private void showMore() {
        PopupMenu popup=popup(more);
        item(popup,"粘贴纯文本",()->{
            editor.requestFocus();
            editor.onTextContextMenuItem(android.R.id.pasteAsPlainText);
            keyboard();
        });
        item(popup,"插入换行",()->{
            int start=Math.max(0,editor.getSelectionStart()),end=Math.max(0,editor.getSelectionEnd());
            editor.getText().replace(Math.min(start,end),Math.max(start,end),"\n");
            keyboard();
        });
        if (editor.length()>0) {
            item(popup,"全选",()->{ keyboard(); editor.selectAll(); });
            item(popup,"复制草稿",()->getContext().getSystemService(ClipboardManager.class)
                .setPrimaryClip(ClipData.newPlainText("草稿",editor.getText().toString())));
        }
        // Orca parents can also dispatch direct subtasks on the execution host.
        item(popup,"直连权限说明",access);
        popup.show();
    }

    private void chooseCommand() {
        if (!allowed || !slash.isShown()) return;
        String draft=editor.getText().toString();
        if (draft.startsWith("/goal ")) {
            editor.getText().delete(0,6);
            keyboard();
        } else if (!draft.isEmpty() && !draft.startsWith("/")) {
            editor.getText().insert(0,"/goal ");
            keyboard();
        } else {
            PopupMenu popup=popup(slash);
            for (String name:names) item(popup,"/"+name+"    "+description(name),()->insertCommand("/"+name));
            popup.show();
        }
    }

    void insertCommand(String command) {
        String draft=editor.getText().toString();
        if (!allowed || !isShown() || !editor.isEnabled() || !draft.matches("(?:/[a-z]*(?: [a-z]*)?)?")) return;
        editor.getText().replace(0,editor.length(),command.equals("/goal")?"/goal ":command);
        editor.setSelection(editor.length());
        keyboard();
    }

    private void keyboard() {
        editor.requestFocus();
        String owner=key;
        editor.post(()->{
            if (isShown() && key.equals(owner) && editor.hasFocus())
                getContext().getSystemService(InputMethodManager.class).showSoftInput(editor,0);
        });
    }

    private static String description(String name) {
        switch (name) {
            case "goal": return "设置目标";
            case "status": return "查看状态";
            case "compact": return "压缩上下文";
            case "skills": return "查看技能";
            case "model": return "查看模型";
            case "usage": return "查看用量";
            default: return "可用指令";
        }
    }
}
