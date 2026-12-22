package app.mindflow.mobile;

import android.app.Dialog;
import android.graphics.Typeface;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.text.TextUtils;
import android.view.Gravity;
import android.view.View;
import android.view.Window;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.webkit.WebView;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import java.io.File;
import java.io.IOException;
import java.util.ArrayList;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

import static app.mindflow.mobile.WorkspaceWidgets.grow;

/** One private cached file per dialog. No file paths, URLs or downloads leave this view. */
final class FilePreview extends Dialog {
    static boolean supports(String name) { return !FilePreviewContent.type(name).isEmpty(); }

    static Dialog show(WorkspaceWidgets w,String name,File file,Runnable saveAs) {
        FilePreview preview=new FilePreview(w,name,file,saveAs);
        preview.show();
        preview.getWindow().setLayout(-1,-1);
        if (Build.VERSION.SDK_INT>=30) {
            WindowInsetsController controller=preview.getWindow().getInsetsController();
            int mask=WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS|WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
            if (controller!=null) controller.setSystemBarsAppearance(w.dark?0:mask,mask);
        }
        preview.load(0);
        return preview;
    }

    private final WorkspaceWidgets w;
    private final File file;
    private final String type;
    private final boolean html,pdf;
    private final Handler main=new Handler(Looper.getMainLooper());
    private final ExecutorService worker=Executors.newSingleThreadExecutor();
    private final ArrayList<Long> offsets=new ArrayList<>();
    private final FrameLayout body;
    private final LinearLayout controls;
    private final Button previous,next;
    private final TextView counter;
    private final FilePreviewPdf page;
    private WebView web;
    private volatile boolean closed;
    private boolean loading;
    private int index;

    private FilePreview(WorkspaceWidgets widgets,String name,File source,Runnable saveAs) {
        super(widgets.activity,widgets.dark?android.R.style.Theme_Material_NoActionBar:
            android.R.style.Theme_Material_Light_NoActionBar);
        w=widgets;
        file=source;
        type=FilePreviewContent.type(name);
        html="html".equals(type) || "htm".equals(type);
        pdf="pdf".equals(type);
        offsets.add(0L);
        Window window=getWindow();
        window.addFlags(w.activity.getWindow().getAttributes().flags & WindowManager.LayoutParams.FLAG_SECURE);
        LinearLayout root=w.box(true);
        root.setBackgroundColor(w.surface);
        root.setSaveFromParentEnabled(false);
        if (Build.VERSION.SDK_INT>=30) {
            window.setDecorFitsSystemWindows(false);
            root.setOnApplyWindowInsetsListener((v,insets)->{
                android.graphics.Insets safe=insets.getInsets(WindowInsets.Type.systemBars()|WindowInsets.Type.displayCutout());
                v.setPadding(safe.left,safe.top,safe.right,safe.bottom);
                return WindowInsets.CONSUMED;
            });
        } else root.setFitsSystemWindows(true);
        LinearLayout header=w.box(false);
        w.pad(header,8,6);
        header.addView(ActionIcon.apply(w.button("返回",false,this::dismiss),ActionIcon.Symbol.BACK,"关闭预览，返回对话"),w.dp(48),w.dp(48));
        LinearLayout info=w.box(true);
        w.pad(info,10,0);
        String shown=type.isEmpty()?"文件预览":name;
        TextView title=w.line(shown,16,w.fg,true);
        title.setEllipsize(TextUtils.TruncateAt.MIDDLE);
        title.setTooltipText(shown);
        info.addView(title,-1,-2);
        info.addView(w.line(pdf?"PDF · 双指缩放":html?"离线网页 · 静态预览":"文本预览 · UTF-8",12,w.muted,false),-1,-2);
        header.addView(info,grow());
        Button save=w.button("另存为",false,()->{
            if (closed || !isShowing()) return;
            dismiss();
            saveAs.run();
        });
        w.pad(save,10,6);
        save.setMinHeight(w.dp(48));
        header.addView(save);
        root.addView(header,-1,-2);
        View divider=new View(w.activity);
        divider.setBackgroundColor(w.border);
        root.addView(divider,-1,1);
        body=new FrameLayout(w.activity);
        root.addView(body,new LinearLayout.LayoutParams(-1,0,1));
        controls=w.box(false);
        w.pad(controls,8,6);
        page=pdf?new FilePreviewPdf(w):null;
        previous=tool("‹",pdf?"上一页":"上一段",()->load(index-1));
        counter=w.text("",14,w.fg,true);
        counter.setGravity(Gravity.CENTER);
        counter.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        controls.addView(counter,grow());
        next=tool("›",pdf?"下一页":"下一段",()->load(index+1));
        if (pdf) {
            tool("−","缩小",()->page.enlarge(1/1.5f));
            tool("＋","放大",()->page.enlarge(1.5f));
            counter.setMinHeight(w.dp(48));
            counter.setTooltipText("适配整页");
            counter.setOnClickListener(v->page.fit());
        }
        controls.setVisibility(View.GONE);
        root.addView(controls,-1,-2);
        setContentView(root);
    }

    private Button tool(String text,String label,Runnable run) {
        Button b=w.button(text,false,run);
        b.setContentDescription(label);
        b.setTooltipText(label);
        b.setTextSize(20);
        w.pad(b,0,0);
        controls.addView(b,w.dp(48),w.dp(48));
        return b;
    }

    private void message(String text) {
        body.removeAllViews();
        TextView note=w.text(text,15,w.muted,false);
        note.setGravity(Gravity.CENTER);
        note.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        w.pad(note,24,12);
        body.addView(note,-1,-1);
    }

    private void load(int target) {
        if (closed || loading || target<0 || !pdf && target>=offsets.size()) return;
        loading=true;
        index=target;
        long offset=pdf?0:offsets.get(target);
        int width=w.activity.getResources().getDisplayMetrics().widthPixels;
        if (page!=null) page.setImageDrawable(null);
        message("正在打开…");
        previous.setEnabled(false);
        next.setEnabled(false);
        worker.execute(()->{
            try {
                if (closed) return;
                if (type.isEmpty() || file==null || !file.isFile() || file.length()>FilePreviewContent.MAX_BYTES)
                    throw new IOException();
                if (pdf) {
                    FilePreviewPdf.Rendered rendered=FilePreviewPdf.render(file,target,width);
                    main.post(()->{
                        if (closed) { rendered.image.recycle(); return; }
                        body.removeAllViews();
                        page.setImageBitmap(rendered.image);
                        page.fit();
                        page.setContentDescription("第 "+(target+1)+" 页，共 "+rendered.count+" 页");
                        body.addView(page,-1,-1);
                        navigation(rendered.count,target+1<rendered.count);
                    });
                } else {
                    FilePreviewContent result=new FilePreviewContent(file,offset,html);
                    String text=html?FilePreviewHtml.encode(result.text,w.dark):result.text;
                    main.post(()->display(text,result.next));
                }
            } catch (IOException | RuntimeException | OutOfMemoryError error) {
                main.post(this::failure);
            }
        });
    }

    private void navigation(int count,boolean more) {
        loading=false;
        counter.setText(pdf?(index+1)+" / "+count:"第 "+(index+1)+" 段");
        if (pdf) counter.setContentDescription("第 "+(index+1)+" 页，共 "+count+" 页，点按适配整页");
        WorkspaceWidgets.enable(previous,index>0);
        WorkspaceWidgets.enable(next,more);
        controls.setVisibility(pdf || more || index>0?View.VISIBLE:View.GONE);
    }

    private void display(String text,long nextOffset) {
        if (closed) return;
        body.removeAllViews();
        if (html) {
            try {
                web=new WebView(w.activity);
                web.setBackgroundColor(w.surface);
                body.addView(web,-1,-1);
                FilePreviewHtml.load(web,text,()->main.post(this::failure));
            } catch (RuntimeException | LinkageError | OutOfMemoryError unavailable) {
                failure();
            }
            return;
        }
        if (nextOffset>=0 && offsets.size()==index+1) offsets.add(nextOffset);
        TextView source=w.text(text,16,w.fg,false);
        source.setTextIsSelectable(true);
        source.setLineSpacing(w.dp(4),1f);
        if ("json".equals(type) || "log".equals(type)) source.setTypeface(Typeface.MONOSPACE);
        w.pad(source,18,16);
        ScrollView scroll=new ScrollView(w.activity);
        scroll.addView(source,-1,-2);
        body.addView(scroll,-1,-1);
        navigation(0,nextOffset>=0);
    }

    private void failure() {
        if (closed) return;
        releaseWeb();
        controls.setVisibility(View.GONE);
        String reason=html?"仅支持 2 MiB 以内的静态 UTF-8 网页":pdf?"文件可能已加密、损坏或页面过大":"请检查文件是否为 UTF-8 文本";
        message("无法预览此文件\n"+reason+"\n可点右上角「另存为」保存原文件");
    }

    private void releaseWeb() {
        if (web==null) return;
        body.removeView(web);
        web.destroy();
        web=null;
    }

    @Override protected void onStop() {
        closed=true;
        worker.shutdownNow();
        releaseWeb();
        if (page!=null) page.setImageDrawable(null);
        body.removeAllViews();
        super.onStop();
    }
}
