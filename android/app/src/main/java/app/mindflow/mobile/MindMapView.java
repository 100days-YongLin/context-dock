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

import java.util.HashMap;
import java.util.function.Consumer;

import static app.mindflow.mobile.MindMapLayout.*;
import static app.mindflow.mobile.WorkspaceProtocol.*;

/** A read-only map. Navigation is always handed back to the page owner. */
public final class MindMapView extends FrameLayout {
    private final WorkspaceWidgets w;
    private final Consumer<JSONObject> open;
    private final Board board;
    private final TextView summary;
    private final Button fit, home;
    private MindMapLayout graph=new MindMapLayout(null);
    private final HashMap<Card,String> activityTimes=new HashMap<>();
    private String pageId="", selected="";

    public MindMapView(Activity activity, Consumer<JSONObject> open) {
        super(activity);
        this.open=open;
        w=new WorkspaceWidgets(activity);
        setBackgroundColor(w.bg);
        board=new Board(activity);
        LinearLayout column=w.box(true);
        column.addView(board,new LinearLayout.LayoutParams(-1,0,1));
        LinearLayout bar=w.box(false);
        bar.setBackgroundColor(w.surface);
        w.pad(bar,10,6);
        summary=w.text("",13,w.muted,true);
        summary.setMaxLines(2);
        summary.setEllipsize(TextUtils.TruncateAt.END);
        bar.addView(summary,new LinearLayout.LayoutParams(0,-2,1));
        fit=w.button("适配全图",false,()->board.place(true));
        home=w.button("回到根节点",false,()->board.place(false));
        for (Button button:new Button[]{fit,home}) {
            w.pad(button,9,4);
            button.setMinHeight(w.dp(48));
            LinearLayout.LayoutParams params=new LinearLayout.LayoutParams(-2,-2);
            params.leftMargin=w.dp(6);
            bar.addView(button,params);
        }
        column.addView(bar,new LinearLayout.LayoutParams(-1,-2));
        addView(column,new LayoutParams(-1,-1,Gravity.CENTER));
        clear();
    }

    public void submit(JSONObject page) {
        if (page==null) { clear(); return; }
        String id=str(page,"id");
        boolean reset=!id.equals(pageId) || graph.roots.isEmpty();
        pageId=id;
        graph=new MindMapLayout(page);
        activityTimes.clear();
        if (reset || !graph.cards.containsKey(selected)) selected="";
        if (reset || graph.roots.isEmpty()) board.reset();
        updateBar();
        board.invalidate();
    }

    MindMapLayout layoutSnapshot() { return graph; }

    public void clear() {
        graph=new MindMapLayout(null);
        activityTimes.clear();
        pageId=selected="";
        board.reset();
        updateBar();
        board.invalidate();
    }

    private void updateBar() {
        boolean any=!graph.roots.isEmpty();
        WorkspaceWidgets.enable(fit,any);
        WorkspaceWidgets.enable(home,any);
        SpannableStringBuilder count=new SpannableStringBuilder(graph.cards.size()+" 个任务");
        if (graph.questions>0) count.append("\n"+graph.questions+" 待答",
            new ForegroundColorSpan(w.dark?0xffffcf79:0xff985100),Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
        summary.setText(count);
    }

    private final class Board extends View {
        private final float density=getResources().getDisplayMetrics().density;
        private final int slop=ViewConfiguration.get(getContext()).getScaledTouchSlop();
        private final Paint paint=new Paint(Paint.ANTI_ALIAS_FLAG);
        private final TextPaint text=new TextPaint(Paint.ANTI_ALIAS_FLAG);
        private final Path path=new Path();
        private final DashPathEffect dash=new DashPathEffect(new float[]{5,4},0);
        private final int border=w.dark?0xff3e506b:0xffd1dced;
        private final int link=w.dark?0xff6685b3:0xff88a6d7;
        private final int amber=w.dark?0xffffcf79:0xff985100;
        private float tx,ty,scale=1,downX,downY,lastX,lastY,span;
        private boolean placed,fitted,moved;
        private String pressed="",pressedSession="",pressedRuntime="";

        Board(Activity activity) {
            super(activity);
            setClickable(true);
            setContentDescription("任务导图，拖动平移，双指缩放，点按任务打开");
        }

        void reset() {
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
                scale=Math.min(1.25f*density,fitScale());
                tx=(getWidth()-graph.width*scale)/2-graph.left*scale;
                ty=(getHeight()-graph.height*scale)/2-graph.top*scale;
            } else {
                Card root=graph.roots.get(0);
                float pair=root.children.isEmpty()?WIDTH:DX+WIDTH;
                scale=Math.min(density,Math.max(.70f*density,(getWidth()-24*density)/pair));
                tx=Math.max(12*density,(getWidth()-pair*scale)/2)-root.x*scale;
                ty=getHeight()/2f-(root.y+HEIGHT/2f)*scale;
                if (graph.height*scale<=getHeight()-32*density) ty=(getHeight()-graph.height*scale)/2-graph.top*scale;
            }
            invalidate();
        }

        @Override protected void onSizeChanged(int width,int height,int oldW,int oldH) {
            if (!placed || fitted) place(fitted);
            else if (oldW>0 && oldH>0) {
                tx+=(width-oldW)/2f;
                ty+=(height-oldH)/2f;
            }
        }

        @Override protected void onDraw(Canvas canvas) {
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
            for (Card c:graph.cards.values()) {
                if (c.parent!=null) edge(canvas,c.parent,c,false,left,top,right,bottom);
                for (Card from:c.extra) edge(canvas,from,c,true,left,top,right,bottom);
            }
            for (Card c:graph.cards.values()) {
                if (c.x>right+4 || c.x+WIDTH<left-4 || c.y>bottom+4 || c.y+HEIGHT<top-4) continue;
                canvas.save();
                canvas.translate(c.x,c.y);
                drawCard(canvas,c);
                canvas.restore();
            }
            canvas.restore();
        }

        private void edge(Canvas canvas,Card from,Card to,boolean extra,float l,float t,float r,float b) {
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
            paint.setStrokeWidth(Math.max(1.8f,1/scale));
            paint.setColor(extra?w.accent:link);
            paint.setPathEffect(extra && scale>.25f*density?dash:null);
            canvas.drawPath(path,paint);
            paint.setPathEffect(null);
            paint.setStyle(Paint.Style.FILL);
            canvas.drawCircle(end,ey,3.5f,paint);
        }

        private void font(float size,int color,boolean bold) {
            text.setTextSize(size);
            text.setColor(color);
            text.setTypeface(bold?Typeface.DEFAULT_BOLD:Typeface.DEFAULT);
        }

        private void drawCard(Canvas canvas,Card c) {
            boolean root=c.parent==null, focus=selected.equals(c.id);
            float radius=15;
            paint.setStyle(Paint.Style.FILL);
            paint.setColor(w.dark?0x33000000:0x0f294a82);
            canvas.drawRoundRect(0,3,WIDTH,HEIGHT+3,radius,radius,paint);
            paint.setColor(root?w.soft:w.surface);
            canvas.drawRoundRect(0,0,WIDTH,HEIGHT,radius,radius,paint);
            paint.setStyle(Paint.Style.STROKE);
            paint.setStrokeWidth(focus?2.6f:1.2f);
            paint.setColor(focus?w.accent:c.pending?amber:root?link:border);
            canvas.drawRoundRect(0,0,WIDTH,HEIGHT,radius,radius,paint);
            if (scale<.23f*density) {
                paint.setStyle(Paint.Style.FILL);
                paint.setColor(w.statusColor(c));
                canvas.drawCircle(WIDTH/2f,HEIGHT/2f,15,paint);
                return;
            }
            boolean small=scale<.84f*density;
            font(small?14:12,root?w.accent:w.muted,true);
            String host=str(c.node,"host").trim();
            String meta=host.isEmpty()?(root?"根节点":"任务")+" · "+engine(c.node):host+" · "+engine(c.node);
            canvas.drawText(TextUtils.ellipsize(meta,text,WIDTH-24,TextUtils.TruncateAt.END).toString(),12,20,text);
            font(small?19:17,w.fg,true);
            // Avoid a single trailing character on a second line for short titles.
            float length=text.measureText(c.title);
            if (length>WIDTH-24 && length<=(WIDTH-24)*1.1f)
                text.setTextSize(text.getTextSize()*(WIDTH-25)/length);
            int split=text.breakText(c.title,true,WIDTH-24,null);
            if (split>0 && Character.isHighSurrogate(c.title.charAt(split-1))) split--;
            boolean wrap=split<c.title.length();
            canvas.drawText(c.title,0,split,12,wrap?43:53,text);
            if (wrap) canvas.drawText(TextUtils.ellipsize(c.title.substring(split),text,WIDTH-24,
                TextUtils.TruncateAt.END).toString(),12,64,text);
            int color=w.statusColor(c);
            paint.setStyle(Paint.Style.FILL);
            paint.setColor(color);
            canvas.drawCircle(16,84,4,paint);
            font(small?16:14,color,true);
            canvas.drawText(WorkspaceWidgets.taskStatus(c),26,89,text);
            String queued=WorkspaceWidgets.queueLabel(c.node);
            if (c.pending) {
                paint.setColor(w.dark?0xff523a1e:0xffffebc5);
                canvas.drawRoundRect(118,73,174,95,10,10,paint);
                font(14,amber,true);
                canvas.drawText("? 待答",125,89,text);
            } else {
                String detail=queued.isEmpty()?activityTimes.computeIfAbsent(c,k->WorkspaceWidgets.activityTime(k.node)):queued;
                if (!detail.isEmpty()) {
                    font(12,WorkspaceWidgets.queueIssue(c.node)?w.warning:queued.isEmpty()?w.muted:w.accent,!queued.isEmpty());
                    String right=TextUtils.ellipsize(detail,text,68,TextUtils.TruncateAt.END).toString();
                    canvas.drawText(right,WIDTH-10-text.measureText(right),89,text);
                }
            }
        }

        private Card hit(float x,float y) { return graph.hit((x-tx)/scale,(y-ty)/scale); }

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
                invalidate();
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
                        invalidate();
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
            open.accept(card.node);
            return true;
        }
    }
}
