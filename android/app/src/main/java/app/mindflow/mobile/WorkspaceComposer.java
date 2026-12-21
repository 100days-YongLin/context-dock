package app.mindflow.mobile;

import android.graphics.Rect;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.InsetDrawable;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.text.TextUtils;
import android.view.ContextThemeWrapper;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewTreeObserver;
import android.view.inputmethod.BaseInputConnection;
import android.view.inputmethod.InputMethodManager;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.PopupMenu;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONObject;
import java.util.List;

import static app.mindflow.mobile.ComposerIcon.Symbol.*;
import static app.mindflow.mobile.WorkspaceProtocol.*;

/** Reflect the workspace's verified actions. Never dispatch a request from here. */
final class WorkspaceComposer extends LinearLayout {
    private final WorkspaceWidgets w;
    private final EditText editor;
    private final Button queue, slash, file, photo, more, permission, send, stopAction, steer;
    private final LinearLayout context, tools, actions;
    private final TextView status;

    /** WorkspaceView validates the bound task/session and performs all I/O. */
    interface Execution {
        void apply(String field,String id,boolean includeChildren);
        void attach();
    }

    private final ComposerExecution execution;
    private final Runnable access,quote;
    private Runnable pickImages;
    private String steerTurn;
    private Runnable steerAction;
    private static final String PHOTOS="从相册选择图片";
    private boolean canQuote,syncing,statusWarning;
    private ComposerIcon.Symbol slashSymbol=COMMAND;
    private Button stop;
    private List<String> names;
    private String key="", sendLabel="";
    private boolean directMode, allowed;
    private PopupMenu menu;
    private final ComposerQueue tray;

    WorkspaceComposer(WorkspaceWidgets w,EditText editor,Button send,Runnable access,Runnable pickTextFile) {
        super(w.activity);
        this.w=w;
        this.editor=editor;
        this.send=send;
        this.access=access;
        quote=pickTextFile;
        setBaselineAligned(false);
        setPadding(0,w.dp(3),0,0);
        context=w.box(false);
        tools=w.box(false);
        actions=w.box(false);
        actions.setGravity(Gravity.END|Gravity.CENTER_VERTICAL);
        addView(context);
        addView(tools);
        addView(actions);

        execution=new ComposerExecution(w);
        more=tool(tools,"更多",this::showMore);
        more.setContentDescription("更多草稿工具");
        more.setTooltipText("更多草稿工具");
        file=tool(tools,"引用文件",()->{
            if (execution.canAttach()) execution.attach();
            else if (canQuote) quote.run();
        });
        file.setTooltipText("将 UTF-8 文本追加到草稿");
        file.setContentDescription("引用文件，将 UTF-8 文本追加到草稿");
        WorkspaceWidgets.enable(file,false);

        photo=tool(tools,PHOTOS,()->{ if (pickImages!=null) pickImages.run(); });
        photo.setContentDescription(PHOTOS);
        photo.setTooltipText(PHOTOS);
        photo.setVisibility(GONE);

        permission=tool(context,"权限",access);
        permission.setContentDescription("查看直连权限范围与电脑设置方法");
        permission.setTooltipText("直连权限说明");
        status=w.line("",12,w.muted,false);
        w.pad(status,4,0);
        context.addView(status,WorkspaceWidgets.grow());
        context.addView(execution,WorkspaceWidgets.grow());
        queue=tool(tools,"发送队列",this::showQueue);
        tray=new ComposerQueue(w,queue);

        slash=tool(actions,"/ 指令",this::chooseCommand);
        slash.setVisibility(GONE);
        stopAction=tool(actions,"",()->{
            if (stop!=null && stop.isShown() && stop.isEnabled()) stop.performClick();
        });
        stopAction.setContentDescription("停止当前运行");
        stopAction.setTooltipText("停止当前运行");
        stopAction.setVisibility(GONE);
        steer=tool(actions,"插队",()->{ if (steerAction!=null) steerAction.run(); });
        steer.setContentDescription("插队，发送到当前轮");
        steer.setTooltipText("插队到当前轮，普通发送仍排队");
        steer.setVisibility(GONE);
        actions.addView(send,w.dp(44),w.dp(44));
        send.setBackground(null);
        send.setMinWidth(w.dp(44));
        styleTools();
        updateAction();
        // The original button remains the single guarded dispatch path.
        editor.setOnKeyListener((v,code,event)->{
            if (code!=KeyEvent.KEYCODE_ENTER && code!=KeyEvent.KEYCODE_NUMPAD_ENTER) return false;
            if (!event.hasModifiers(KeyEvent.META_CTRL_ON) && !event.hasModifiers(KeyEvent.META_META_ON))
                return false;
            if (event.getAction()==KeyEvent.ACTION_DOWN && event.getRepeatCount()==0
                    && BaseInputConnection.getComposingSpanStart(editor.getText())<0
                    && send.isShown() && send.isEnabled() && editor.isEnabled()) send.performClick();
            return true;
        });
    }

    private void styleTools() {
        more.setBackground(new InsetDrawable(w.outlined(w.recessed,16),w.dp(6)));
        ComposerIcon.apply(more,MORE,w.fg,w.dp(18));
        ComposerIcon.apply(file,FILE,w.muted,w.dp(19));
        ComposerIcon.apply(photo,PHOTO,w.muted,w.dp(20));
        permission.setBackground(new InsetDrawable(w.pill(w.soft,8),w.dp(4),w.dp(8),w.dp(4),w.dp(8)));
        ComposerIcon.apply(permission,SHIELD,w.accent,w.dp(17));
        ComposerIcon.apply(queue,QUEUE_LIST,w.muted,w.dp(19));
        GradientDrawable stopBg=w.pill(w.dark?0x2eef4444:0x1cdc2626,20);
        stopBg.setStroke(w.dp(1),w.dark?0x6bf87171:0x4ddc2626);
        stopAction.setBackground(new InsetDrawable(stopBg,w.dp(6)));
        ComposerIcon.apply(stopAction,STOP,w.warning,w.dp(18));
        steer.setBackground(new InsetDrawable(w.pill(w.soft,18),w.dp(5)));
        ComposerIcon.apply(steer,STEER,w.accent,w.dp(21));
    }

    void refreshTheme() {
        styleTools();
        execution.refreshTheme();
        tray.refreshTheme();
        status.setTextColor(statusWarning?w.warning:w.muted);
        w.editorInk(editor);
        ComposerIcon.apply(slash,slashSymbol,w.accent,w.dp(19));
        sendLabel="";
        updateAction();
        styleEditor();
    }

    private Button tool(LinearLayout row,String text,Runnable click) {
        Button b=w.button(text,false,click);
        b.setTextSize(13);
        b.setSingleLine();
        b.setBackground(null);
        b.setMinWidth(w.dp(44));
        row.addView(b,w.dp(44),w.dp(44));
        return b;
    }

    private void showQueue() { tray.show(); }

    View queueTray() { return tray; }

    void bindQueue(ComposerQueue.Handler handler,java.util.function.BooleanSupplier canWithdraw) {
        tray.handler=handler;
        tray.canWithdraw=canWithdraw;
    }

    void bindSteer(String turn,Runnable action) {
        // Never carry a press or posted click across a turn change.
        if (!TextUtils.equals(steerTurn,turn)) {
            steer.cancelPendingInputEvents();
            steer.setPressed(false);
        }
        steerTurn=turn;
        steerAction=action;
        steer.setVisibility(turn!=null?VISIBLE:GONE);
        WorkspaceWidgets.enable(steer,action!=null);
    }

    @Override protected void onAttachedToWindow() {
        super.onAttachedToWindow();
        getViewTreeObserver().addOnPreDrawListener(syncActions);
        if (getParent()!=editor.getParent() || !(getParent() instanceof LinearLayout bar)) return;
        styleEditor();
        if (bar.getLayoutParams() instanceof MarginLayoutParams) {
            MarginLayoutParams margins=(MarginLayoutParams)bar.getLayoutParams();
            margins.setMargins(w.dp(8),w.dp(4),w.dp(8),w.dp(8));
            bar.setLayoutParams(margins);
        }
        w.pad(bar,6,4);
        editor.setBackground(null);
        editor.setTextSize(15);
        editor.setMinHeight(w.dp(38));
        w.pad(editor,10,7);
    }

    // Preserve compact keyboard margins and composing text when only the palette changes.
    private void styleEditor() {
        if (getParent()!=editor.getParent() || !(getParent() instanceof LinearLayout bar)) return;
        GradientDrawable surface=w.outlined(w.recessed,16);
        bar.setBackground(surface);
        surface.setStroke(w.dp(1),editor.hasFocus()?w.bubble:w.border);
        editor.setOnFocusChangeListener((v,focused)->surface.setStroke(w.dp(1),focused?w.bubble:w.border));
    }

    @Override protected void onDetachedFromWindow() {
        getViewTreeObserver().removeOnPreDrawListener(syncActions);
        dismiss();
        super.onDetachedFromWindow();
    }

    void bindStop(Button source) {
        stop=source;
        syncStop();
    }

    private void syncStop() {
        boolean visible=stop!=null && stop.getVisibility()==VISIBLE;
        stopAction.setVisibility(visible?VISIBLE:GONE);
        if (visible && stopAction.isEnabled()!=stop.isEnabled()) WorkspaceWidgets.enable(stopAction,stop.isEnabled());
    }

    // Measure the actual localized controls including font scaling. Keep groups
    // attached when wrapping so an IME resize does not steal focus or dismiss menus.
    private int lines;
    @Override protected void onMeasure(int widthSpec,int heightSpec) {
        int width=MeasureSpec.getSize(widthSpec);
        int free=MeasureSpec.makeMeasureSpec(0,MeasureSpec.UNSPECIFIED);
        tools.measure(free,free);
        actions.measure(free,free);
        int spare=width-tools.getMeasuredWidth()-actions.getMeasuredWidth();
        // Leave room for the model at the current text scale. Icon targets
        // stay 44dp even if the metadata needs a separate row.
        permission.measure(free,free);
        int metadata=Math.round(status.getTextSize()*5);
        if (execution.getVisibility()==VISIBLE)
            metadata=compact?w.dp(208):Math.max(w.dp(244),Math.round(status.getTextSize()*23));
        int minimum=permission.getMeasuredWidth()+metadata;
        lines=spare>=minimum?1:spare>=0?2:3;
        context.measure(MeasureSpec.makeMeasureSpec(lines==1?spare:width,MeasureSpec.EXACTLY),free);
        if (lines==3) {
            tools.measure(MeasureSpec.makeMeasureSpec(width,MeasureSpec.AT_MOST),free);
            actions.measure(MeasureSpec.makeMeasureSpec(width,MeasureSpec.AT_MOST),free);
        }
        int controls=lines==3?tools.getMeasuredHeight()+actions.getMeasuredHeight()
            :Math.max(tools.getMeasuredHeight(),actions.getMeasuredHeight());
        int height=lines==1?Math.max(context.getMeasuredHeight(),controls):context.getMeasuredHeight()+controls;
        setMeasuredDimension(width,resolveSize(height+getPaddingTop(),heightSpec));
    }

    @Override protected void onLayout(boolean changed,int left,int top,int right,int bottom) {
        int y=getPaddingTop(),width=right-left;
        int offset=lines==1?tools.getMeasuredWidth():0;
        context.layout(offset,y,offset+context.getMeasuredWidth(),y+context.getMeasuredHeight());
        if (lines!=1) y+=context.getMeasuredHeight();
        tools.layout(0,y,tools.getMeasuredWidth(),y+tools.getMeasuredHeight());
        if (lines==3) y+=tools.getMeasuredHeight();
        actions.layout(width-actions.getMeasuredWidth(),y,width,y+actions.getMeasuredHeight());
    }

    // A file download or write may disable the source after bind() and
    // before the next snapshot. Keep the visible control in sync as well.
    private final ViewTreeObserver.OnPreDrawListener syncActions=this::beforeDraw;

    private final Rect visibleFrame=new Rect();
    private boolean compact;

    // A landscape IME can leave less than 100dp above it. Recover the outer
    // spacing first so send and stop retain their full hit targets.
    private boolean fitKeyboard() {
        if (getParent()!=editor.getParent() || !(getParent() instanceof LinearLayout)) return false;
        getWindowVisibleDisplayFrame(visibleFrame);
        boolean tight=visibleFrame.height()>0 && visibleFrame.height()<w.dp(158);
        if (tight==compact) return false;
        compact=tight;
        LinearLayout bar=(LinearLayout)getParent();
        if (bar.getLayoutParams() instanceof MarginLayoutParams) {
            MarginLayoutParams margins=(MarginLayoutParams)bar.getLayoutParams();
            margins.topMargin=tight?0:w.dp(4);
            margins.bottomMargin=tight?0:w.dp(8);
            bar.setLayoutParams(margins);
        }
        w.pad(bar,6,tight?0:4);
        w.pad(editor,10,tight?1:7);
        editor.setMinHeight(w.dp(tight?26:38));
        setPadding(0,tight?0:w.dp(3),0,0);
        return true;
    }

    private boolean beforeDraw() {
        if (isShown()) {
            syncStop();
            if (fitKeyboard()) return false;
            if (more.isEnabled()!=editor.isEnabled()) WorkspaceWidgets.enable(more,editor.isEnabled());
            if (!TextUtils.equals(sendLabel,send.getText())) updateAction();
        }
        return true;
    }

    private void updateAction() {
        syncStop();
        String label=send.getText().toString();
        if (sendLabel.equals(label)) return;
        sendLabel=label;
        boolean queued="排队发送".equals(label);
        boolean pending=!queued && !"发送".equals(label);
        ComposerIcon.apply(send,pending?PENDING:queued?QUEUE:SEND,
            pending?w.muted:w.bubble,w.dp(pending?20:32));
        send.setContentDescription(label);
        send.setTooltipText(pending?label:queued?"加入队尾，按顺序发送":"发送消息");
    }

    void bind(String owner,JSONObject node,List<String> commands,boolean enabled,String text,boolean conflict,boolean canQuote) {
        updateAction();
        this.canQuote=canQuote;
        String next=owner+"\n"+engine(node);
        syncing="同步中".equals(sendLabel);
        if (syncing) bindSteer(null,null);
        if (!next.equals(key) || syncing) {
            dismiss();
            bindExecution(null,false,null);
        }
        else if (menu!=null && (allowed!=enabled || !commands.equals(names))) menu.dismiss();
        WorkspaceWidgets.enable(file,!syncing && (canQuote || execution.canAttach()));
        String scope=syncing?"正在同步权限范围":accessLabel(node);
        if (!TextUtils.equals(permission.getTooltipText(),scope)) {
            permission.setTooltipText(scope);
            permission.setContentDescription("查看直连权限范围与电脑设置方法，"+scope);
        }
        WorkspaceWidgets.enable(permission,!syncing);
        tray.bind(syncing?null:node,"排队发送".equals(sendLabel));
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
        if (!TextUtils.equals(title,slash.getContentDescription())) {
            slash.setText(title);
            slash.setContentDescription(title);
            slash.setTooltipText(title);
            slashSymbol=goal?PLAIN:wrap?GOAL:COMMAND;
            ComposerIcon.apply(slash,slashSymbol,w.accent,w.dp(19));
        }
        String model=str(node,"model");
        String label=syncing?"同步后可发送":conflict?"仅普通消息可排队":goal && directMode?"目标指令":
            model.isEmpty()?engine(node):model;
        statusWarning=conflict;
        status.setTextColor(conflict?w.warning:w.muted);
        if (!TextUtils.equals(status.getText(),label)) {
            status.setText(label);
            status.setTooltipText(label);
        }
    }

    /**
     * Call after bind() with the verified catalog for the same owner, or null on revocation.
     * model/effort/host/browser/context each supply {current, options:[{id,label,disabled}],
     * includeChildren}. Context mounts only on the current node. canAttach gates file upload.
     * Rebind from a fresh snapshot after apply(), never from the requested option.
     */
    void bindExecution(JSONObject catalog,boolean enabled,Execution actions) {
        boolean wasAttached=execution.canAttach(),wasMountable=execution.canMount();
        execution.bind(syncing?null:catalog,enabled,actions);
        boolean attach=execution.canAttach();
        if (menu!=null && (wasAttached!=attach || wasMountable!=execution.canMount())) menu.dismiss();
        if (wasAttached!=attach) {
            file.setText(attach?"添加附件":"引用文件");
            file.setContentDescription(attach?"添加文件或图片":"引用文件，将 UTF-8 文本追加到草稿");
            file.setTooltipText(attach?"添加文件或图片":"将 UTF-8 文本追加到草稿");
        }
        WorkspaceWidgets.enable(file,!syncing && (attach || canQuote));
        status.setVisibility(execution.getVisibility()==VISIBLE?GONE:VISIBLE);
    }

    void dismiss() {
        execution.dismiss();
        tray.dismiss();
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

    void bindImages(boolean visible,Runnable pick) {
        if (menu!=null && (pickImages==null)!=(pick==null)) menu.dismiss();
        pickImages=pick;
        // On compact screens the same picker remains in More, leaving room for
        // three independent 44dp targets (stop, steer and enqueue).
        boolean compactTools=steer.getVisibility()==VISIBLE && getResources().getConfiguration().screenWidthDp<352;
        photo.setVisibility(visible && !compactTools?VISIBLE:GONE);
        WorkspaceWidgets.enable(photo,pick!=null);
    }

    private void showMore() {
        PopupMenu popup=popup(more);
        if (pickImages!=null) item(popup,PHOTOS,()->{ if (pickImages!=null) pickImages.run(); });
        if (execution.canMount()) item(popup,"添加上下文资料",execution::mount);
        if (execution.canAttach()) {
            item(popup,"添加文件或图片",execution::attach);
            if (canQuote) item(popup,"引用文本到草稿",()->{ if (canQuote) quote.run(); });
        }
        item(popup,"粘贴纯文本",()->{
            editor.requestFocus();
            if (!editor.onTextContextMenuItem(android.R.id.pasteAsPlainText))
                Toast.makeText(getContext(),"没有可粘贴的文本",Toast.LENGTH_SHORT).show();
            keyboard();
        });
        item(popup,"插入换行",()->{
            int start=Math.max(0,editor.getSelectionStart()),end=Math.max(0,editor.getSelectionEnd());
            editor.getText().replace(Math.min(start,end),Math.max(start,end),"\n");
            keyboard();
        });
        if (editor.length()>0) {
            item(popup,"全选",()->{ keyboard(); editor.selectAll(); });
            item(popup,"复制草稿",()->{
                try {
                    getContext().getSystemService(ClipboardManager.class)
                        .setPrimaryClip(ClipData.newPlainText("草稿",editor.getText().toString()));
                    if (android.os.Build.VERSION.SDK_INT<33)
                        Toast.makeText(getContext(),"已复制草稿",Toast.LENGTH_SHORT).show();
                } catch (RuntimeException denied) {
                    Toast.makeText(getContext(),"无法复制，请长按选择文本。",Toast.LENGTH_SHORT).show();
                }
            });
        }
        // Orca parents can also dispatch direct subtasks on the execution host.
        item(popup,"直连权限说明",access);
        popup.show();
    }

    private void chooseCommand() {
        if (!allowed || !slash.isShown() || !editor.isEnabled()) return;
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
            case "help": return "查看帮助";
            case "usage": return "查看用量";
            default: return "可用指令";
        }
    }
}
