package app.mindflow.mobile;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;

import static app.mindflow.mobile.WorkspaceProtocol.*;

/** Logical dp coordinates. Only primary edges participate in the ordered forest. */
final class MindMapLayout {
    static final int WIDTH=120, HEIGHT=40, DX=138, DY=56;
    final Map<String,Card> cards=new LinkedHashMap<>();
    final List<Card> roots=new ArrayList<>();
    float left,top,width,height;
    int questions;
    Card lastColumn;

    static final class Card {
        final JSONObject node;
        final String id, title, state;
        final boolean pending,executing;
        final List<Card> children=new ArrayList<>();
        final LinkedHashSet<Card> extra=new LinkedHashSet<>();
        Card parent;
        int mark;
        float x,y;
        boolean activeBelow;

        Card(JSONObject node) { this(node,str(node,"id")); }

        Card(JSONObject node,String key) {
            this.node=node;
            id=key;
            String name=str(node,"title").trim().replace('\n',' ').replace('\r',' ');
            title=name.isEmpty() ? "未命名任务" : name;
            state=str(node,"liveState");
            pending=node.optBoolean("hasPendingQuestion") && !terminal();
            executing=RunningState.executing(node);
        }

        boolean terminal() {
            switch (state) {
                case "failed": case "interrupted": case "cancelled": case "stopped": case "offline": return true;
                default: return false;
            }
        }

        String status() {
            if ("cancelled".equals(state)) return "已取消";
            if ("stopped".equals(state)) return "已停止";
            if (terminal()) return label(state);
            if (node.optBoolean("sessionBlocked") || "paused".equals(state)) return "已暂停";
            if (pending) return "待确认";
            if ("waiting".equals(state)) return "等待中";
            if (busy(state)) return label(state);
            if (activeBelow) return "等待子任务";
            if ("done".equals(state)) return direct(node) ? "本轮结束" : "已完成";
            return label(state);
        }
    }

    MindMapLayout(JSONObject page) {
        this(array(page,"nodes"),"");
    }

    // A partition resolves all links locally before joining the overview. Only
    // the drawing keys are scoped; node and session IDs stay untouched.
    MindMapLayout(JSONArray nodes,String prefix) {
        for (int i=0;i<nodes.length();i++) {
            JSONObject node=nodes.optJSONObject(i);
            String raw=str(node,"id"),id=prefix+raw;
            if (raw.isEmpty() || cards.containsKey(id) || "resource".equals(str(node,"kind"))) continue;
            Card card=new Card(node,id);
            cards.put(id,card);
            if (card.pending) questions++;
        }
        for (Card card:cards.values()) {
            Card parent=cards.get(prefix+str(card.node,"parentId"));
            if (parent!=card) card.parent=parent;
            JSONArray ids=card.node.optJSONArray("extraParentIds");
            for (int i=0;ids!=null && i<ids.length();i++) {
                Card other=ids.opt(i) instanceof String id?cards.get(prefix+id):null;
                if (other!=null && other!=card && other!=parent) card.extra.add(other);
            }
        }
        // A back edge is still visible, but must never own another copy of a subtree.
        int walk=0;
        for (Card start:cards.values()) {
            walk++;
            Card c=start;
            while (c!=null && c.mark==0) { c.mark=walk; c=c.parent; }
            if (c!=null && c.mark==walk) {
                c.extra.add(c.parent);
                c.parent=null;
            }
        }
        for (Card card:cards.values()) {
            if (card.parent==null) roots.add(card);
            else card.parent.children.add(card);
        }
        position();
        measure(prefix.isEmpty());
        propagateActivity();
    }

    private void position() {
        ArrayDeque<Card> stack=new ArrayDeque<>();
        for (Card root:roots) {
            if (height>0) height+=20;
            stack.push(root);
            while (!stack.isEmpty()) {
                Card c=stack.peek();
                if (c.children.isEmpty()) {
                    c.y=height;
                    height+=DY;
                } else if (c.mark>0) {
                    c.mark=-1;
                    for (int i=c.children.size()-1;i>=0;i--) {
                        Card child=c.children.get(i);
                        child.x=c.x+DX;
                        stack.push(child);
                    }
                    continue;
                } else {
                    c.y=(c.children.get(0).y+c.children.get(c.children.size()-1).y)/2;
                }
                stack.pop();
            }
        }
    }

    // Desktop drag offsets are relative to the automatic position of a 316px card.
    private void measure(boolean offsets) {
        if (cards.isEmpty()) return;
        left=top=Float.POSITIVE_INFINITY;
        float right=Float.NEGATIVE_INFINITY,bottom=Float.NEGATIVE_INFINITY;
        for (Card c:cards.values()) {
            JSONObject offset=offsets?c.node.optJSONObject("offset"):null;
            if (offset!=null) {
                double dx=offset.optDouble("x"),dy=offset.optDouble("y");
                if (Math.abs(dx)<=100000 && Math.abs(dy)<=100000) {
                    c.x+=dx*WIDTH/316;
                    c.y+=dy*WIDTH/316;
                }
            }
            left=Math.min(left,c.x);
            top=Math.min(top,c.y);
            if (lastColumn==null || c.x>lastColumn.x ||
                    (c.x==lastColumn.x && c.y<lastColumn.y)) lastColumn=c;
            right=Math.max(right,c.x+WIDTH);
            bottom=Math.max(bottom,c.y+HEIGHT);
        }
        width=right-left;
        height=bottom-top;
    }

    private void propagateActivity() {
        ArrayDeque<Card> queue=new ArrayDeque<>();
        for (Card c:cards.values()) if (c.pending || busy(c.state)) queue.add(c);
        while (!queue.isEmpty()) {
            Card c=queue.remove();
            markParent(queue,c.parent);
            for (Card other:c.extra) markParent(queue,other);
        }
    }

    private static void markParent(ArrayDeque<Card> queue,Card parent) {
        if (parent!=null && !parent.activeBelow) {
            parent.activeBelow=true;
            queue.add(parent);
        }
    }

    // Three columns need 396dp plus the outer ports. Keep narrow screens readable.
    float initialSpan(float viewport) {
        if (roots.isEmpty() || roots.get(0).children.isEmpty()) return WIDTH;
        if (viewport>=2*DX+WIDTH) {
            for (Card child:roots.get(0).children) if (!child.children.isEmpty()) return 2*DX+WIDTH;
        }
        return DX+WIDTH;
    }

    boolean needsLastColumn(float viewport) {
        return lastColumn!=null && lastColumn.x+WIDTH>roots.get(0).x+initialSpan(viewport);
    }

    // Match the precedence of task edges in mindflow-ui/edges.js, including extra parents.
    enum Wire { WORKING, SELECTED, SUBAGENT, IDLE }

    static Wire wire(Card from,Card to,String selected) {
        if ("working".equals(to.state)) return Wire.WORKING;
        if (selected.equals(from.id) || selected.equals(to.id)) return Wire.SELECTED;
        if (to.node.optBoolean("subagent") || !str(to.node,"planStepId").isEmpty()) return Wire.SUBAGENT;
        return Wire.IDLE;
    }

    Card hit(float x,float y) {
        Card hit=null;
        for (Card c:cards.values())
            if (x>=c.x && x<=c.x+WIDTH && y>=c.y && y<=c.y+HEIGHT) hit=c;
        return hit;
    }
}
