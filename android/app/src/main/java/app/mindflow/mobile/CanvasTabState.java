package app.mindflow.mobile;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

/** Per-grant navigation state. Receives only the directory verified by CloudClient. */
final class CanvasTabState {
    static final class Group {
        final String label;
        final Map<String,String> pages=new LinkedHashMap<>();
        Group(String label) { this.label=label; }
    }

    static final class Tab {
        final String label,target;
        final int count;
        final boolean selected;

        Tab(String label,String target,int count,boolean selected) {
            this.label=label;
            this.target=target;
            this.count=count;
            this.selected=selected;
        }
    }

    private final Map<String,String> history=new LinkedHashMap<>();
    private final Set<String> flatVisits=new LinkedHashSet<>();
    List<Tab> groups=new ArrayList<>(), pages=new ArrayList<>();

    void clear() {
        history.clear();
        flatVisits.clear();
        groups=new ArrayList<>();
        pages=new ArrayList<>();
    }

    void update(Map<String,Group> directory,String active,String selected) {
        // A flat snapshot still proves page access, but says nothing about
        // former group membership. Discard revoked IDs even during fallback.
        boolean flat=active.isEmpty();
        history.entrySet().removeIf(e->{
            Group group=directory.get(flat?"":e.getKey());
            return group==null || !group.pages.containsKey(e.getValue());
        });
        if (flat) {
            flatVisits.retainAll(directory.get("").pages.keySet());
            flatVisits.remove(selected);
            flatVisits.add(selected);
        } else {
            // A user can keep switching via search in flat mode. Resolve those
            // visits in order only after group membership has been verified.
            if (!flatVisits.isEmpty()) {
                Map<String,String> owners=new LinkedHashMap<>();
                directory.forEach((key,group)->group.pages.keySet().forEach(id->owners.put(id,key)));
                for (String id:flatVisits) {
                    String key=owners.get(id);
                    if (key!=null) history.put(key,id);
                }
                flatVisits.clear();
            }
            history.put(active,selected);
        }

        List<Tab> upper=new ArrayList<>(),lower=new ArrayList<>();
        for (Map.Entry<String,Group> entry:directory.entrySet()) {
            Group group=entry.getValue();
            boolean current=active.equals(entry.getKey());
            String target=current?selected:history.get(entry.getKey());
            if (target==null) target=group.pages.keySet().iterator().next();
            upper.add(new Tab(group.label,target,group.pages.size(),current));
        }
        for (Map.Entry<String,String> item:directory.get(active).pages.entrySet())
            lower.add(new Tab(item.getValue(),item.getKey(),0,selected.equals(item.getKey())));
        groups=reuse(groups,upper);
        pages=reuse(pages,lower);
    }

    // Preserve the view, scroll position and accessibility focus of an unchanged
    // strip. Equal labels alone do not imply equal click targets.
    private static List<Tab> reuse(List<Tab> old,List<Tab> next) {
        if (old.size()!=next.size()) return next;
        for (int i=0;i<old.size();i++) {
            Tab a=old.get(i),b=next.get(i);
            if (a.selected!=b.selected || a.count!=b.count ||
                    !a.target.equals(b.target) || !a.label.equals(b.label)) return next;
        }
        return old;
    }
}
