package app.mindflow.mobile;

import org.json.JSONArray;
import java.util.LinkedHashMap;
import java.util.Map;
import static app.mindflow.mobile.MindMapLayout.*;
import app.mindflow.mobile.ActiveTasks.Task;

/** Read-only overview. A page's forest is laid out before translating it into the shared plane. */
final class OverviewGraph {
    static final int INSET=9, HEADER=31, GAP=16;
    static final class Band {
        final String page,title;
        final float top,bottom,width;
        String label;
        float room;

        Band(Task first,float top,MindMapLayout part) {
            page=first.pageId;
            title=first.location.isEmpty()?"未命名画布":first.location;
            this.top=top;
            bottom=top+HEADER+part.height+INSET;
            width=Math.max(180,part.width+INSET*2);
        }
    }

    final MindMapLayout graph=new MindMapLayout(null);
    final Map<String,Band> bands=new LinkedHashMap<>();
    private final Map<String,Task> owners=new LinkedHashMap<>();

    OverviewGraph(ActiveTasks data) {
        // ActiveTasks.read already pins surviving partitions and groups their tasks.
        int i=0;
        while (i<data.tasks.size()) {
            Task first=data.tasks.get(i);
            String prefix=first.pageId.length()+":"+first.pageId;
            JSONArray nodes=new JSONArray();
            while (i<data.tasks.size() && first.pageId.equals(data.tasks.get(i).pageId)) {
                Task task=data.tasks.get(i++);
                nodes.put(task.summary);
                owners.put(prefix+task.id,task);
            }
            MindMapLayout part=new MindMapLayout(nodes,prefix);
            if (part.roots.isEmpty()) continue;
            Band band=new Band(first,bands.isEmpty()?0:graph.height+GAP,part);
            bands.put(first.pageId,band);
            graph.width=Math.max(graph.width,band.width);
            graph.height=band.bottom;
            graph.roots.addAll(part.roots);
            graph.questions+=part.questions;
            for (Card c:part.cards.values()) {
                c.x+=INSET;
                c.y+=band.top+HEADER;
                graph.cards.put(c.id,c);
                if (graph.lastColumn==null || c.x>graph.lastColumn.x) graph.lastColumn=c;
            }
        }
    }

    Task owner(Card card) {
        return card!=null && graph.cards.get(card.id)==card?owners.get(card.id):null;
    }

    // Pin the nearest surviving visible task, even when a project above grows or disappears.
    Card anchor(OverviewGraph next,float x,float y,float width,float height) {
        Card best=null;
        float distance=Float.MAX_VALUE;
        for (Card card:graph.cards.values()) {
            if (card.x+WIDTH<x || card.x>x+width || card.y+HEIGHT<y || card.y>y+height) continue;
            if (!owners.get(card.id).same(next.owners.get(card.id))) continue;
            float dx=card.x+WIDTH*.5f-x-width*.5f,dy=card.y+HEIGHT*.5f-y-height*.5f;
            float d=dx*dx+dy*dy;
            if (d<distance) { best=card; distance=d; }
        }
        return best;
    }
}
