package app.mindflow.mobile;

import android.app.AlertDialog;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Intent;
import android.graphics.Typeface;
import android.net.Uri;
import android.text.Layout;
import android.text.SpannableString;
import android.text.Spanned;
import android.text.style.*;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewConfiguration;
import android.widget.HorizontalScrollView;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

import java.util.ArrayDeque;
import java.util.List;

final class MarkdownMessage {
    static final class Position {
        final String source;
        Position(String source) { this.source=source; }

        final ArrayDeque<MarkdownPage.Cursor> history=new ArrayDeque<>();
        MarkdownPage.Cursor current=new MarkdownPage.Cursor();
    }

    private final WorkspaceWidgets w;
    private final int foreground,link,tint;
    private final boolean user;
    private final LinearLayout bubble;

    MarkdownMessage(WorkspaceWidgets widgets,boolean user) {
        w=widgets;
        this.user=user;
        foreground=user?0xffffffff:w.fg;
        link=user?0xffffffff:w.accent;
        tint=user?0x38001448:w.surface;
        bubble=w.box(true);
        if (user) {
            bubble.setBackground(w.pill(w.bubble,16));
            w.pad(bubble,13,8);
        } else w.pad(bubble,0,3);
    }

    View render(Position position,Runnable refresh) {
        MarkdownPage page=new MarkdownPage(position.source,position.current);
        if (page.next!=null || !position.history.isEmpty()) {
            LinearLayout controls=w.box(false);
            if (!position.history.isEmpty()) controls.addView(w.button("上一段",false,()->{
                position.current=position.history.pop();
                refresh.run();
            }),WorkspaceWidgets.grow());
            TextView number=w.text("第 "+(position.history.size()+1)+" 段",13,foreground,false);
            w.pad(number,6,0);
            controls.addView(number);
            if (page.next!=null) controls.addView(w.button("下一段",false,()->{
                position.history.push(position.current);
                position.current=page.next;
                refresh.run();
            }),WorkspaceWidgets.grow());
            bubble.addView(controls,-1,-2);
        }
        for (MarkdownPage.Block block:page.blocks) {
            View view;
            int width=-2,height=-2;
            switch (block.kind) {
                case CODE:
                    view=code(block);
                    width=-1;
                    break;
                case TABLE:
                    view=table(block.rows);
                    width=-1;
                    break;
                case RULE:
                    view=new View(w.activity);
                    view.setBackgroundColor(user?0x99ffffff:w.muted);
                    height=Math.max(1,w.dp(1));
                    width=-1;
                    break;
                default:
                    view=formatted(block.text,false,false);
            }
            LinearLayout.LayoutParams params=new LinearLayout.LayoutParams(width,height);
            if (bubble.getChildCount()>0) params.topMargin=w.dp(8);
            bubble.addView(view,params);
        }
        // A bubble with only match-parent children needs the available row width.
        bubble.setLayoutParams(new LinearLayout.LayoutParams(
            page.next!=null || !position.history.isEmpty() || page.blocks.size()!=1
                || page.blocks.get(0).kind!=MarkdownPage.Kind.TEXT ? -1 : -2,-2));
        return bubble;
    }

    private TextView selectable(int size,boolean bold) {
        TextView v=w.text("",size,foreground,bold);
        v.setBreakStrategy(Layout.BREAK_STRATEGY_SIMPLE);
        v.setHyphenationFrequency(Layout.HYPHENATION_FREQUENCY_NONE);
        v.setTextIsSelectable(true);
        v.setTextClassifier(android.view.textclassifier.TextClassifier.NO_OP);
        v.setTextColor(foreground);
        v.setLinkTextColor(link);
        v.setHighlightColor(user?0x66ffffff:0x55488cff);
        v.setLineSpacing(w.dp(user?2:4),1);
        return v;
    }

    private TextView formatted(String source,boolean cell,boolean bold) {
        MarkdownText parsed=new MarkdownText(source,cell);
        SpannableString s=new SpannableString(parsed.out.toString());
        // Keep paragraph boundaries intact for selection, with a shorter blank line.
        for (int i=1;i<s.length();i++) {
            if (s.charAt(i)=='\n' && s.charAt(i-1)=='\n')
                s.setSpan(new RelativeSizeSpan(.45f),i,i+1,Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
        }
        boolean linked=false;
        for (MarkdownText.Range r:parsed.ranges) {
            switch (r.style) {
                case HEADING:
                    span(s,r,new RelativeSizeSpan(1.36f-.06f*Integer.parseInt(r.value)));
                    span(s,r,new StyleSpan(Typeface.BOLD));
                    break;
                case BOLD: span(s,r,new StyleSpan(Typeface.BOLD)); break;
                case ITALIC: span(s,r,new StyleSpan(Typeface.ITALIC)); break;
                case STRIKE: span(s,r,new StrikethroughSpan()); break;
                case CODE:
                    span(s,r,new TypefaceSpan("monospace"));
                    span(s,r,new BackgroundColorSpan(tint));
                    break;
                case QUOTE:
                    span(s,r,new QuoteSpan(link));
                    span(s,r,new LeadingMarginSpan.Standard(w.dp(8)));
                    break;
                case LIST: span(s,r,new LeadingMarginSpan.Standard(0,w.dp(18))); break;
                case LINK:
                    linked=true;
                    span(s,r,new ClickableSpan() {
                        @Override public void onClick(View v) { confirm(r.value); }
                    });
                    break;
            }
        }
        TextView v=selectable(cell?14:user?15:16,bold);
        v.setText(s);
        if (linked) {
            v.setLinksClickable(false);
            v.setOnTouchListener(new LinkTap());
        }
        return v;
    }

    // Leave Android's selection movement method in place. Only act on a
    // short stationary release inside the same visible link as the press.
    private static final class LinkTap implements View.OnTouchListener {
        private ClickableSpan pressed;
        private float x,y;

        @Override public boolean onTouch(View view,MotionEvent event) {
            TextView text=(TextView)view;
            int action=event.getActionMasked();
            if (action==MotionEvent.ACTION_DOWN) {
                x=event.getX();
                y=event.getY();
                pressed=text.hasSelection()?null:hit(text,x,y);
            } else if (pressed!=null) {
                int slop=ViewConfiguration.get(view.getContext()).getScaledTouchSlop();
                if (action==MotionEvent.ACTION_CANCEL || event.getPointerCount()!=1
                        || Math.hypot(event.getX()-x,event.getY()-y)>slop
                        || event.getEventTime()-event.getDownTime()>=ViewConfiguration.getLongPressTimeout()) {
                    pressed=null;
                } else if (action==MotionEvent.ACTION_UP) {
                    ClickableSpan target=pressed;
                    pressed=null;
                    if (hit(text,event.getX(),event.getY())==target) {
                        target.onClick(view);
                        // Still let TextView finish its own gesture.
                    }
                }
            }
            return false;
        }

        private ClickableSpan hit(TextView text,float x,float y) {
            Layout layout=text.getLayout();
            if (layout==null || !(text.getText() instanceof Spanned)) return null;
            x+=text.getScrollX()-text.getTotalPaddingLeft();
            y+=text.getScrollY()-text.getTotalPaddingTop();
            if (y<0 || y>=layout.getHeight()) return null;
            int line=layout.getLineForVertical((int)y);
            if (x<layout.getLineLeft(line) || x>layout.getLineRight(line)) return null;
            int offset=layout.getOffsetForHorizontal(line,x);
            ClickableSpan[] links=((Spanned)text.getText()).getSpans(offset,offset,ClickableSpan.class);
            return links.length==1?links[0]:null;
        }
    }

    private static void span(SpannableString s,MarkdownText.Range r,Object style) {
        s.setSpan(style,r.start,r.end,Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
    }

    private void confirm(String url) {
        if (w.activity.isFinishing() || w.activity.isDestroyed()) return;
        Uri target=Uri.parse(url);
        new AlertDialog.Builder(w.activity)
            .setTitle("打开外部链接？")
            .setMessage(target.getHost()+"\n\n"+url)
            .setNegativeButton("取消",null)
            .setPositiveButton("打开",(dialog,which)->{
                try {
                    w.activity.startActivity(new Intent(Intent.ACTION_VIEW,target)
                        .addCategory(Intent.CATEGORY_BROWSABLE));
                } catch (android.content.ActivityNotFoundException | SecurityException unavailable) {
                    toast("无法打开链接");
                }
            }).show();
    }

    private View code(MarkdownPage.Block block) {
        LinearLayout box=w.box(true);
        box.setBackground(w.pill(tint,10));
        w.pad(box,9,6);
        LinearLayout header=w.box(false);
        TextView label=w.text(block.language.isEmpty()?"代码":block.language,13,foreground,true);
        label.setMaxLines(1);
        header.addView(label,WorkspaceWidgets.grow());
        header.addView(w.button(block.partial?"复制本段":"复制代码",false,()->{
            try {
                ClipboardManager clipboard=w.activity.getSystemService(ClipboardManager.class);
                clipboard.setPrimaryClip(ClipData.newPlainText("代码",block.text));
                if (android.os.Build.VERSION.SDK_INT<33) toast("已复制");
            } catch (RuntimeException denied) {
                toast("复制失败，请长按选择");
            }
        }));
        box.addView(header,-1,-2);
        TextView body=selectable(14,false);
        body.setTypeface(Typeface.MONOSPACE);
        body.setTextDirection(View.TEXT_DIRECTION_LTR);
        body.setText(block.text);
        box.addView(body,-1,-2);
        return box;
    }

    private View table(List<List<String>> rows) {
        HorizontalScrollView scroll=new HorizontalScrollView(w.activity);
        scroll.setScrollbarFadingEnabled(false);
        LinearLayout grid=w.box(true);
        int width=w.dp(rows.get(0).size()==2?144:124);
        for (int i=0;i<rows.size();i++) {
            LinearLayout row=w.box(false);
            if (i%2==0) row.setBackgroundColor(tint);
            for (String value:rows.get(i)) {
                TextView cell=formatted(value,true,i==0);
                w.pad(cell,7,6);
                row.addView(cell,width,-2);
            }
            grid.addView(row);
        }
        scroll.addView(grid,-2,-2);
        return scroll;
    }

    private void toast(String message) {
        Toast.makeText(w.activity,message,Toast.LENGTH_SHORT).show();
    }
}
