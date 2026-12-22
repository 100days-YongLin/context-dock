package app.mindflow.mobile;

import android.app.Activity;
import android.graphics.Canvas;
import android.graphics.DashPathEffect;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.Typeface;
import android.text.TextPaint;
import android.text.SpannableStringBuilder;
import android.text.Spanned;
import android.text.style.ForegroundColorSpan;
import android.text.TextUtils;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewConfiguration;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;

import org.json.JSONObject;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.function.Consumer;

import static app.mindflow.mobile.MindMapLayout.*;
import static app.mindflow.mobile.WorkspaceProtocol.*;

/** A read-only map. Navigation is always handed back to the page owner. */
public final class MindMapView extends FrameLayout {
    private final WorkspaceWidgets w;
    private final Consumer<JSONObject> open;
    private final Board board;
    private OverviewGraph overview;
    private Consumer<ActiveTasks.Task> openTask;
    private final TextView summary;
    private int barWidth;
    private final Button theme, fit, home;
    private final LinearLayout bar;
    private MindMapLayout graph=new MindMapLayout(null);
    private final HashMap<Card,Labels> labels=new HashMap<>();
    private final HashMap<Card,Labels> enlarged=new HashMap<>();
    private String pageId="", selected="";

    public MindMapView(Activity activity, Consumer<JSONObject> open) {
        super(activity);
        this.open=open;
        w=new WorkspaceWidgets(activity);
        setBackgroundColor(w.bg);
        board=new Board(activity);
        LinearLayout column=w.box(true);
        column.addView(board,new LinearLayout.LayoutParams(-1,0,1));
        bar=w.box(false);
        w.pad(bar,8,6);
        bar.setBaselineAligned(false);
        summary=w.text("",13,w.muted,true);
        // Keep the logical lines for accessibility. Display both counts together
        // when they fit, with a separate line for the last-column action.
        summary.setTransformationMethod(new android.text.method.TransformationMethod() {
            @Override public CharSequence getTransformation(CharSequence source,View view) {
                int split=TextUtils.indexOf(source,'\n');
                if (split<0 || TextUtils.indexOf(source," 待答")<0) return source;
                return new SpannableStringBuilder(source).replace(split,split+1,"　");
            }
            @Override public void onFocusChanged(View view,CharSequence source,boolean focused,
                    int direction,android.graphics.Rect previous) {}
        });
        summary.setMinHeight(w.dp(48));
        summary.setGravity(Gravity.CENTER_VERTICAL);
        summary.setOnClickListener(v->board.showLastColumn());
        bar.addView(summary,new LinearLayout.LayoutParams(0,-2,1));
        theme=w.button("",false,()->changeTheme(!w.dark));
        theme.setOnLongClickListener(v->{
            changeTheme(null);
            android.widget.Toast.makeText(activity,"已恢复跟随系统",android.widget.Toast.LENGTH_SHORT).show();
            return true;
        });
        fit=w.button("适配全图",false,()->board.place(true));
        home=w.button("回到根节点",false,()->{
            if (!graph.roots.isEmpty()) selected=graph.roots.get(0).id;
            board.place(false);
        });
        for (Button button:new Button[]{theme,fit,home}) {
            button.setTextSize(13);
            LinearLayout.LayoutParams params=new LinearLayout.LayoutParams(w.dp(48),-2);
            params.leftMargin=w.dp(4);
            bar.addView(button,params);
        }
        column.addView(bar,new LinearLayout.LayoutParams(-1,-2));
        addView(column,new LayoutParams(-1,-1,Gravity.CENTER));
        styleBar();
        clear();
    }

    static MindMapView overview(Activity activity,Consumer<ActiveTasks.Task> open) {
        MindMapView map=new MindMapView(activity,null);
        map.openTask=open;
        map.board.setContentDescription("活跃总览脑图，拖动平移，双指缩放，点按任务打开");
        return map;
    }

    void showOverview(OverviewGraph next) {
        if (next==overview) return;
        boolean reset=overview==null || graph.roots.isEmpty();
        if (!reset) {
            board.retain(next);
            ActiveTasks.Task old=overview.owner(graph.cards.get(selected));
            if (old==null || !old.same(next.owner(next.graph.cards.get(selected)))) selected="";
        }
        overview=next;
        graph=next.graph;
        labels.clear();
        enlarged.clear();
        if (reset) selected="";
        if (reset || graph.roots.isEmpty()) board.reset();
        else if (board.fitted) board.place(true);
        updateBar();
        board.redraw();
    }

    void focusPartition(String page) {
        if (overview==null) return;
        OverviewGraph.Band band=overview.bands.get(page);
        if (band==null) board.place(false);
        else board.focus(band);
    }

    private void changeTheme(Boolean dark) {
        AppTheme.choose(w.activity,dark);
        // A standalone map can also be embedded outside the workspace.
        refreshTheme(AppTheme.dark(w.activity));
    }

    private void styleBar() {
        bar.setBackgroundColor(w.surface);
        summary.setTextColor(w.muted);
        theme.setText(w.dark?"切换到浅色模式":"切换到深色模式");
        for (Button button:new Button[]{theme,fit,home}) {
            button.setBackground(w.outlined(w.surface,9));
            button.setTextColor(w.fg);
            ActionIcon.apply(button,button==fit?ActionIcon.Symbol.FIT:button==home?ActionIcon.Symbol.ROOT:
                w.dark?ActionIcon.Symbol.SUN:ActionIcon.Symbol.MOON);
        }
        theme.setTooltipText(theme.getText()+"，长按恢复跟随系统");
        theme.setAccessibilityDelegate(new AccessibilityDelegate(){
            @Override public void onInitializeAccessibilityNodeInfo(View v,android.view.accessibility.AccessibilityNodeInfo info) {
                super.onInitializeAccessibilityNodeInfo(v,info);
                info.addAction(new android.view.accessibility.AccessibilityNodeInfo.AccessibilityAction(
                    android.view.accessibility.AccessibilityNodeInfo.ACTION_LONG_CLICK,"恢复跟随系统"));
            }
        });
    }

    void refreshTheme(boolean dark) {
        if (dark==w.dark) return;
        w.palette(dark);
        setBackgroundColor(w.bg);
        styleBar();
        labels.clear();
        enlarged.clear();
        board.style=new WorkspaceCardStyle(w);
        updateBar();
        board.redraw();
    }

    public void submit(JSONObject page) {
        if (page==null) { clear(); return; }
        String id=str(page,"id");
        boolean reset=!id.equals(pageId) || graph.roots.isEmpty();
        pageId=id;
        graph=new MindMapLayout(page);
        labels.clear();
        enlarged.clear();
        if (reset || !graph.cards.containsKey(selected))
            selected=graph.roots.isEmpty()?"":graph.roots.get(0).id;
        if (reset || graph.roots.isEmpty()) board.reset();
        updateBar();
        board.redraw();
    }

    MindMapLayout layoutSnapshot() { return graph; }

    public void clear() {
        overview=null;
        graph=new MindMapLayout(null);
        labels.clear();
        enlarged.clear();
        pageId=selected="";
        board.reset();
        updateBar();
        board.redraw();
    }

    @Override protected void onMeasure(int widthSpec,int heightSpec) {
        // Include the shortcut in the first height measurement, before Board.onSizeChanged.
        int width=MeasureSpec.getSize(widthSpec);
        if (barWidth!=width) {
            barWidth=width;
            updateBar();
        }
        super.onMeasure(widthSpec,heightSpec);
    }

    private void updateBar() {
        boolean any=!graph.roots.isEmpty();
        WorkspaceWidgets.enable(fit,any);
        WorkspaceWidgets.enable(home,any);
        SpannableStringBuilder count=new SpannableStringBuilder(graph.cards.size()+" 个任务");
        if (graph.questions>0) count.append("\n"+graph.questions+" 待答",
            new ForegroundColorSpan(w.dark?0xffffcf79:0xff985100),Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
        boolean more=barWidth>0 && graph.needsLastColumn(barWidth/board.density-14);
        summary.setClickable(more);
        summary.setFocusable(more);
        summary.setTooltipText(more?"查看末列":null);
        if (more) count.append("\n查看末列 →",new ForegroundColorSpan(w.accent),Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
        summary.setText(count);
    }

    // Labels are measured once per visible node and discarded with the snapshot.
    private static final float BADGE_SCALE=.90f;
    private static final class Labels {
        final String first, second, status, model, host, detail;
        final float titleSize, badgeSize, modelScale, statusWidth, modelWidth, hostWidth, detailWidth;
        final int ink, modelInk, detailInk;
        final boolean icon;

        Labels(Card c,TextPaint text,WorkspaceCardStyle style,boolean large) {
            ink=style.statusColor(c);
            modelInk=style.modelColor(c);
            String queue=WorkspaceWidgets.queueLabel(c.node);
            detailInk=c.pending?style.amber:WorkspaceWidgets.queueIssue(c.node)?style.w.warning:
                queue.isEmpty()?style.w.muted:style.w.accent;
            text.setTypeface(Typeface.DEFAULT);
            text.setTextSize(large?7:9);
            String detailText=c.pending?"待答":queue;
            if (detailText.isEmpty() && large) detailText=WorkspaceWidgets.activityTime(c.node);
            detail=fit(detailText,text,48);
            detailWidth=text.measureText(detail);
            float available=WIDTH-12-(detail.isEmpty()?0:detailWidth+3);
            text.setTypeface(Typeface.DEFAULT_BOLD);
            text.setTextSize(large?10:13);
            if (text.measureText(c.title)>available) text.setTextSize(9.5f);
            titleSize=text.getTextSize();
            int split=text.breakText(c.title,true,available,null);
            if (split>0 && Character.isHighSurrogate(c.title.charAt(split-1))) split--;
            first=c.title.substring(0,split);
            second=fit(c.title.substring(split),text,WIDTH-12);

            text.setTypeface(Typeface.DEFAULT);
            badgeSize=large?7.5f:9.2f;
            text.setTextScaleX(BADGE_SCALE);
            text.setTextSize(badgeSize);
            status=WorkspaceWidgets.taskStatus(c);
            statusWidth=text.measureText(status)+(c.executing?12:8);
            String machine=str(c.node,"host").trim();
            String value=WorkspaceCardStyle.model(c);
            // Keep status intact. Shorten the engine name before dropping any device text.
            float room=WIDTH-12-statusWidth-2;
            float reserve=machine.isEmpty()?0:Math.min(4*badgeSize,text.measureText(machine))+5;
            if (text.measureText(value)+3>room-reserve) {
                if (value.equals("Antigravity 直连")) {
                    value=text.measureText("Antigravity")+3<=room-reserve?"Antigravity":"AG";
                }
                else if (value.equals("Codex 直连")) value="Codex";
            }
            float budget=Math.max(12,room-reserve-3);
            // Avoid ellipsizing a short model name for a fractional glyph overflow.
            float natural=text.measureText(value);
            modelScale=natural>budget?Math.max(.8f,BADGE_SCALE*budget/natural):BADGE_SCALE;
            text.setTextScaleX(modelScale);
            model=fit(value,text,budget+.1f);
            modelWidth=text.measureText(model)+3;
            text.setTextScaleX(BADGE_SCALE);
            float rest=room-modelWidth-2;
            icon=!machine.isEmpty() && text.measureText(machine)+15<=rest;
            host=fit(machine,text,Math.max(0,rest-(icon?15:3)));
            hostWidth=text.measureText(host)+(icon?15:3);
            text.setTextScaleX(1);
        }

        private static String fit(String value,TextPaint text,float width) {
            return TextUtils.ellipsize(value,text,width,TextUtils.TruncateAt.END).toString();
        }
    }

    private final class Board extends FrameLayout {
        // This child has its own display list. Its frames never rebuild labels, edges or the grid.
        private final View lights;
        private final ArrayList<Card> visibleRuns=new ArrayList<>();
        private final float density=getResources().getDisplayMetrics().density;
        private final int slop=ViewConfiguration.get(getContext()).getScaledTouchSlop();
        private final Paint paint=new Paint(Paint.ANTI_ALIAS_FLAG);
        private final TextPaint text=new TextPaint(Paint.ANTI_ALIAS_FLAG | Paint.SUBPIXEL_TEXT_FLAG);
        private final Path path=new Path();
        private final DashPathEffect dash=new DashPathEffect(new float[]{5,4},0);
        private WorkspaceCardStyle style=new WorkspaceCardStyle(w);
        private float[] dots=new float[0];
        private int dotColumns;
        private int link() { return w.dark?0x70bcbdc6:0x703f3f46; }
        private float tx,ty,scale=1,downX,downY,lastX,lastY,span;
        private boolean placed,fitted,moved;
        private String pressed="",pressedSession="",pressedRuntime="";

        Board(Activity activity) {
            super(activity);
            setWillNotDraw(false);
            lights=new View(activity);
            lights.setImportantForAccessibility(IMPORTANT_FOR_ACCESSIBILITY_NO);
            lights.setBackground(new RunningLight(w,false) {
                private final RunningLight orbit=new RunningLight(w,true);

                @Override protected boolean paint(Canvas canvas,long now) {
                    if (visibleRuns.isEmpty()) return false;
                    Paint pen=brush(now),ring=orbit.brush(now);
                    ring.setStrokeWidth(.95f);
                    canvas.save();
                    canvas.translate(tx,ty);
                    canvas.scale(scale,scale);
                    pen.setStrokeWidth(1.45f);
                    for (int i=0;i<visibleRuns.size();i++) {
                        Card card=visibleRuns.get(i);
                        canvas.save();
                        canvas.translate(card.x+WIDTH/2f,card.y+HEIGHT/2f);
                        canvas.drawRoundRect(-WIDTH/2f,-HEIGHT/2f,WIDTH/2f,HEIGHT/2f,6,6,pen);
                        canvas.translate(11-WIDTH/2f,30-HEIGHT/2f);
                        canvas.drawCircle(0,0,3.25f,ring);
                        canvas.restore();
                    }
                    canvas.restore();
                    return true;
                }
            });
            addView(lights,-1,-1);
            setClickable(true);
            setContentDescription("任务导图，拖动平移，双指缩放，点按任务打开");
        }

        void redraw() {
            lights.invalidate();
            invalidate();
        }

        void retain(OverviewGraph next) {
            if (!placed || fitted || next.graph.roots.isEmpty()) return;
            Card old=overview.anchor(next,-tx/scale,-ty/scale,getWidth()/scale,getHeight()/scale);
            if (old!=null) {
                Card now=next.graph.cards.get(old.id);
                tx+=(old.x-now.x)*scale;
                ty+=(old.y-now.y)*scale;
            } else if (ty+next.graph.height*scale<0 || tx+next.graph.width*scale<0) {
                placed=false;
            }
        }

        void focus(OverviewGraph.Band band) {
            fitted=false;
            placed=true;
            tx=8*density;
            ty=8*density-band.top*scale;
            redraw();
        }

        void reset() {
            visibleRuns.clear();
            placed=false;
            fitted=false;
            pressed="";
            moved=true;
            place(false);
        }

        float fitScale() {
            return Math.min(Math.max(1,getWidth()-32*density)/graph.width,
                Math.max(1,getHeight()-32*density)/graph.height);
        }

        void place(boolean all) {
            if (graph.roots.isEmpty() || getWidth()==0 || getHeight()==0) return;
            fitted=all;
            placed=true;
            if (all) {
                scale=Math.min(1.8f*density,fitScale());
                tx=(getWidth()-graph.width*scale)/2-graph.left*scale;
                ty=(getHeight()-graph.height*scale)/2-graph.top*scale;
            } else if (overview!=null) {
                float viewport=getWidth()/density-16;
                scale=density*Math.max(1,Math.min(1.65f,viewport/Math.min(graph.width,DX+WIDTH+2*OverviewGraph.INSET)));
                tx=Math.max(8*density,(getWidth()-graph.width*scale)/2);
                ty=Math.max(8*density,(getHeight()-graph.height*scale)/2);
            } else {
                Card root=graph.roots.get(0);
                float viewport=getWidth()/density-14;
                float span=graph.initialSpan(viewport);
                scale=density*Math.min(1.8f,Math.max(1,viewport/span));
                tx=Math.max(7*density,(getWidth()-span*scale)/2)-root.x*scale;
                ty=getHeight()/2f-(root.y+HEIGHT/2f)*scale;
                if (graph.height*scale<=getHeight()-32*density) ty=(getHeight()-graph.height*scale)/2-graph.top*scale;
            }
            redraw();
        }

        void showLastColumn() {
            Card target=graph.lastColumn;
            if (target==null || getWidth()==0 || getHeight()==0) return;
            // Pan to the actual displaced card. Keep the current zoom when the card fits.
            scale=Math.min(Math.max(scale,density),(getWidth()-16*density)/WIDTH);
            tx=getWidth()-8*density-(target.x+WIDTH)*scale;
            ty=getHeight()/2f-(target.y+HEIGHT/2f)*scale;
            fitted=false;
            placed=true;
            redraw();
        }

        @Override protected void onSizeChanged(int width,int height,int oldW,int oldH) {
            if (!placed || fitted) place(fitted);
            else if (oldW>0 && oldH>0) {
                tx+=(width-oldW)/2f;
                ty+=(height-oldH)/2f;
            }
        }

        private void grid(Canvas canvas) {
            float spacing=22*density;
            int cols=(int)(getWidth()/spacing)+2, rows=(int)(getHeight()/spacing)+2;
            if (dotColumns!=cols || dots.length!=2*cols*rows) {
                dotColumns=cols;
                dots=new float[2*cols*rows];
                int i=0;
                for (int y=0;y<rows;y++) for (int x=0;x<cols;x++) {
                    dots[i++]=x*spacing;
                    dots[i++]=y*spacing;
                }
            }
            canvas.save();
            canvas.translate(tx%spacing-spacing*(tx>0?1:0),ty%spacing-spacing*(ty>0?1:0));
            paint.setColor(w.dark?0x1fffffff:0x1f0a0a0c);
            paint.setStrokeWidth(2.1f*density);
            paint.setStrokeCap(Paint.Cap.ROUND);
            canvas.drawPoints(dots,paint);
            paint.setStrokeCap(Paint.Cap.BUTT);
            canvas.restore();
        }

        @Override protected void onDraw(Canvas canvas) {
            visibleRuns.clear();
            grid(canvas);
            if (graph.roots.isEmpty()) {
                font(15,w.muted,false);
                text.setTextSize(15*density);
                String empty="当前画布暂无任务";
                canvas.drawText(empty,(getWidth()-text.measureText(empty))/2,getHeight()/2f,text);
                return;
            }
            if (!placed) place(false);
            canvas.save();
            canvas.translate(tx,ty);
            canvas.scale(scale,scale);
            float left=-tx/scale,top=-ty/scale,right=left+getWidth()/scale,bottom=top+getHeight()/scale;
            if (overview!=null) drawBands(canvas,top,bottom);
            for (Card c:graph.cards.values()) {
                if (c.parent!=null) edge(canvas,c.parent,c,left,top,right,bottom);
                for (Card from:c.extra) edge(canvas,from,c,left,top,right,bottom);
            }
            for (Card c:graph.cards.values()) {
                if (c.x>right+4 || c.x+WIDTH<left-4 || c.y>bottom+4 || c.y+HEIGHT<top-4) continue;
                canvas.save();
                canvas.translate(c.x,c.y);
                if (c.executing && scale>=.35f*density) visibleRuns.add(c);
                drawCard(canvas,c);
                canvas.restore();
            }
            canvas.restore();
        }

        private void drawBands(Canvas canvas,float top,float bottom) {
            for (OverviewGraph.Band band:overview.bands.values()) {
                if (band.top>bottom) break;
                if (band.bottom<top) continue;
                paint.setStyle(Paint.Style.FILL);
                paint.setColor(w.dark?0x99191921:0x99ffffff);
                canvas.drawRoundRect(0,band.top,band.width,band.bottom,9,9,paint);
                paint.setStyle(Paint.Style.STROKE);
                paint.setStrokeWidth(.85f);
                paint.setColor(w.border);
                canvas.drawRoundRect(0,band.top,band.width,band.bottom,9,9,paint);
                paint.setStyle(Paint.Style.FILL);
                font(12,w.accent,true);
                float room=Math.min(band.width-18,getWidth()/scale-34);
                if (band.label==null || band.room!=room) {
                    band.room=room;
                    band.label=Labels.fit(band.title,text,Math.max(48,room));
                }
                canvas.drawText(band.label,OverviewGraph.INSET,band.top+19,text);
            }
        }

        private void edge(Canvas canvas,Card from,Card to,float l,float t,float r,float b) {
            float x=from.x+WIDTH,y=from.y+HEIGHT/2f,end=to.x,ey=to.y+HEIGHT/2f;
            if (Math.max(y,ey)<t || Math.min(y,ey)>b || Math.max(x,end)+DX<l || Math.min(x,end)-DX>r) return;
            path.rewind();
            if (end>x) {
                path.moveTo(x,y);
                float mid=(x+end)/2;
                path.cubicTo(mid,y,mid,ey,end,ey);
            } else if (from.x==to.x) {
                end+=WIDTH;
                path.moveTo(x,y);
                path.cubicTo(x+20,y,end+20,ey,end,ey);
            } else {
                x=from.x;
                end+=WIDTH;
                path.moveTo(x,y);
                // Keep the return edge visible even on a two-node cycle.
                float bend=Math.abs(ey-y)<24?30:0;
                path.cubicTo(x-28,y+bend,end+28,ey+bend,end,ey);
            }
            paint.setStyle(Paint.Style.STROKE);
            Wire wire=wire(from,to,selected);
            boolean active=wire==Wire.WORKING;
            paint.setStrokeWidth(Math.max(wire==Wire.IDLE?1.1f:1.4f,1/scale));
            paint.setColor(switch (wire) {
                case WORKING -> w.dark?0xffcab43e:0xffb38b1c;
                case SELECTED -> w.bubble;
                case SUBAGENT -> w.dark?0xff74996e:0xff82a177;
                case IDLE -> link();
            });
            if (active && scale>.35f*density) {
                paint.setStrokeCap(Paint.Cap.ROUND);
                paint.setPathEffect(dash);
            }
            canvas.drawPath(path,paint);
            paint.setPathEffect(null);
            paint.setStrokeCap(Paint.Cap.BUTT);
            paint.setStyle(Paint.Style.FILL);
        }

        private void font(float size,int color,boolean bold) {
            text.setTextSize(size);
            text.setColor(color);
            text.setTypeface(bold?Typeface.DEFAULT_BOLD:Typeface.DEFAULT);
        }

        private void port(Canvas canvas,float x,boolean focused) {
            paint.setColor(focused?w.bubble:link());
            canvas.drawCircle(x,HEIGHT/2f,3.6f,paint);
            paint.setColor(w.surface);
            canvas.drawCircle(x,HEIGHT/2f,3.1f,paint);
            paint.setColor(w.bubble);
            canvas.drawCircle(x,HEIGHT/2f,1.4f,paint);
        }

        private void drawCard(Canvas canvas,Card c) {
            boolean focus=selected.equals(c.id);
            int ink=style.statusColor(c);
            paint.setStyle(Paint.Style.FILL);
            paint.setColor(w.dark?0x33000000:0x10000000);
            canvas.drawRoundRect(0,1,WIDTH,HEIGHT+1,6,6,paint);
            paint.setColor(focus?(w.dark?0xff162137:0xfff3f7fc):w.surface);
            canvas.drawRoundRect(0,0,WIDTH,HEIGHT,6,6,paint);
            paint.setStyle(Paint.Style.STROKE);
            paint.setStrokeWidth(focus?1.1f:.65f);
            paint.setColor(focus?w.bubble:ink==w.warning?w.warning:ink==style.amber?
                (w.dark?0x99cab43e:0x88c49216):w.border);
            canvas.drawRoundRect(0,0,WIDTH,HEIGHT,6,6,paint);
            paint.setStyle(Paint.Style.FILL);
            if (scale<.35f*density) {
                paint.setColor(ink);
                canvas.drawCircle(WIDTH/2f,HEIGHT/2f,6,paint);
                return;
            }
            if (c.parent==null || !c.extra.isEmpty()) port(canvas,0,focus);
            port(canvas,WIDTH,focus);
            boolean large=scale>=1.45f*density;
            HashMap<Card,Labels> cache=large?enlarged:labels;
            Labels row=cache.get(c);
            if (row==null) {
                row=new Labels(c,text,style,large);
                cache.put(c,row);
            }
            font(row.titleSize,w.fg,true);
            canvas.drawText(row.first,6,row.second.isEmpty()?17:10,text);
            if (!row.second.isEmpty()) canvas.drawText(row.second,6,21,text);
            if (!row.detail.isEmpty()) {
                font(large?7:9,row.detailInk,false);
                canvas.drawText(row.detail,WIDTH-6-row.detailWidth,row.second.isEmpty()?16:10,text);
            }
            paint.setColor(style.fill(row.ink));
            canvas.drawRoundRect(6,24,6+row.statusWidth,36,6,6,paint);
            paint.setColor(row.ink);
            if (c.executing) canvas.drawCircle(11,30,1,paint);
            else canvas.drawCircle(9,30,1.55f,paint);
            font(row.badgeSize,row.ink,false);
            text.setTextScaleX(BADGE_SCALE);
            float baseline=30+row.badgeSize*.34f;
            canvas.drawText(row.status,c.executing?16:12,baseline,text);
            // Overview snapshots have no model or execution host. Never infer either.
            if (overview!=null) {
                text.setTextScaleX(1);
                return;
            }
            float x=8+row.statusWidth;
            paint.setColor(style.fill(row.modelInk));
            canvas.drawRoundRect(x,24,x+row.modelWidth,36,6,6,paint);
            text.setColor(row.modelInk);
            text.setTextScaleX(row.modelScale);
            canvas.drawText(row.model,x+1.5f,baseline,text);
            text.setTextScaleX(BADGE_SCALE);
            if (!row.host.isEmpty()) {
                x+=row.modelWidth+2;
                paint.setColor(style.neutral);
                canvas.drawRoundRect(x,24,x+row.hostWidth,36,6,6,paint);
                if (row.icon) {
                    paint.setStyle(Paint.Style.STROKE);
                    paint.setStrokeWidth(.8f);
                    paint.setColor(style.secondary);
                    canvas.drawRoundRect(x+3,27,x+10,32,1,1,paint);
                    canvas.drawLine(x+2,33,x+11,33,paint);
                    paint.setStyle(Paint.Style.FILL);
                }
                text.setColor(style.secondary);
                canvas.drawText(row.host,x+(row.icon?12:1.5f),baseline,text);
            }
            text.setTextScaleX(1);
        }

        private Card hit(float x,float y) {
            float localX=(x-tx)/scale,localY=(y-ty)/scale;
            Card exact=graph.hit(localX,localY);
            if (exact!=null) return exact;
            // Extend compact rows into their vertical gutter without stealing adjacent taps.
            float pad=Math.min((DY-HEIGHT)/2f,24*density/scale-HEIGHT/2f);
            if (pad<=0) return null;
            Card above=graph.hit(localX,localY-pad),below=graph.hit(localX,localY+pad);
            return above!=null && below!=null?null:above!=null?above:below;
        }

        // Reset the gesture baseline whenever a finger joins or leaves. Track focal translation
        // as well as distance so a two-finger pan never drifts away from its content.
        private void track(MotionEvent event,int skip,boolean apply) {
            int a=skip==0?1:0, b=a+1;
            if (b==skip) b++;
            float x=event.getX(a),y=event.getY(a),distance=0;
            if (b<event.getPointerCount()) {
                float dx=event.getX(b)-x,dy=event.getY(b)-y;
                x+=dx/2; y+=dy/2;
                distance=(float)Math.hypot(dx,dy);
            }
            if (apply) {
                float next=scale;
                if (span>0 && distance>0) next=Math.min(3*density,
                    Math.max(Math.min(.3f*density,fitScale()),scale*distance/span));
                tx=x-(lastX-tx)*next/scale;
                ty=y-(lastY-ty)*next/scale;
                scale=next;
                fitted=false;
                redraw();
            }
            lastX=x; lastY=y; span=distance;
        }

        @Override public boolean onTouchEvent(MotionEvent event) {
            if (graph.roots.isEmpty()) return false;
            float x=event.getX(),y=event.getY();
            switch (event.getActionMasked()) {
                case MotionEvent.ACTION_DOWN:
                    getParent().requestDisallowInterceptTouchEvent(true);
                    downX=x; downY=y; moved=false;
                    Card c=hit(x,y);
                    pressed=c==null?"":c.id;
                    pressedSession=c==null?"":str(c.node,"orcaSessionId");
                    pressedRuntime=c==null?"":str(c.node,"runtime");
                    track(event,-1,false);
                    break;
                case MotionEvent.ACTION_POINTER_DOWN:
                case MotionEvent.ACTION_POINTER_UP:
                    moved=true;
                    track(event,event.getActionMasked()==MotionEvent.ACTION_POINTER_UP?event.getActionIndex():-1,false);
                    break;
                case MotionEvent.ACTION_MOVE:
                    if (Math.hypot(x-downX,y-downY)>slop) moved=true;
                    if (moved) track(event,-1,true);
                    break;
                case MotionEvent.ACTION_UP:
                    getParent().requestDisallowInterceptTouchEvent(false);
                    Card target=hit(x,y);
                    if (!moved && Math.hypot(x-downX,y-downY)<=slop && target!=null && target.id.equals(pressed)
                            && pressedSession.equals(str(target.node,"orcaSessionId"))
                            && pressedRuntime.equals(str(target.node,"runtime"))) {
                        selected=target.id;
                        redraw();
                        performClick();
                    }
                    pressed="";
                    break;
                case MotionEvent.ACTION_CANCEL:
                    getParent().requestDisallowInterceptTouchEvent(false);
                    pressed="";
                    moved=true;
                    break;
            }
            return true;
        }

        @Override public boolean performClick() {
            super.performClick();
            Card card=graph.cards.get(selected);
            if (card==null) return false;
            if (openTask!=null) {
                ActiveTasks.Task task=overview==null?null:overview.owner(card);
                if (task==null || !isShown()) return false;
                openTask.accept(task);
            } else open.accept(card.node);
            return true;
        }
    }
}
