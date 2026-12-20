package app.mindflow.mobile;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import static app.mindflow.mobile.WorkspaceProtocol.str;

/** Only the flat index authorizes a page. Optional groups describe its display order. */
final class CanvasDirectory {
    private final Map<String,String> titles=new LinkedHashMap<>();
    private final List<Group> groups=new ArrayList<>();

    private static final class Group {
        final String id,title;
        final List<String> pages=new ArrayList<>();
        Group(String id,String title) { this.id=id; this.title=title; }
    }

    static CanvasDirectory read(JSONObject view,String active) {
        JSONArray index=view.optJSONArray("canvasIndex");
        if (index==null) return null;
        CanvasDirectory directory=new CanvasDirectory();
        for (int i=0;i<index.length();i++) {
            JSONObject row=index.optJSONObject(i);
            String id=str(row,"id");
            if (id.trim().isEmpty() || id.length()>256 || !(row.opt("title") instanceof String)
                    || directory.titles.put(id,str(row,"title"))!=null) return null;
        }
        if (!directory.contains(active)) return null;
        JSONArray groups=view.optJSONArray("canvasGroups");
        if (groups!=null && !directory.readGroups(groups)) directory.groups.clear();
        return directory;
    }

    boolean contains(String id) { return titles.containsKey(id); }

    private boolean readGroups(JSONArray rows) {
        if (rows.length()>titles.size()) return false;
        Set<String> keys=new HashSet<>(),seen=new HashSet<>();
        for (int i=0;i<rows.length();i++) {
            JSONObject row=rows.optJSONObject(i);
            String id=str(row,"id"),title=str(row,"title");
            if (id.trim().isEmpty() || id.length()>256 || !keys.add(id) ||
                    title.trim().isEmpty() || title.length()>256) return false;
            JSONArray pages=row.optJSONArray("pageIds");
            if (pages==null || pages.length()==0) return false;
            Group group=new Group(id,title);
            for (int j=0;j<pages.length();j++) {
                Object page=pages.opt(j);
                if (!(page instanceof String) || !contains((String)page) || !seen.add((String)page)) return false;
                group.pages.add((String)page);
            }
            groups.add(group);
        }
        return seen.size()==titles.size();
    }

    // The tab widget consumes display rows. Keep these separate from the wire
    // index used for authorization and search; the widget alone owns history.
    static JSONArray tabs(JSONArray index,JSONArray groups) {
        if (groups==null || index==null) return index;
        JSONArray tabs=new JSONArray();
        try {
            for (int i=0;i<groups.length();i++) {
                JSONObject group=groups.getJSONObject(i);
                JSONArray ids=group.getJSONArray("pageIds");
                for (int j=0;j<ids.length();j++) {
                    JSONObject page=index.getJSONObject(tabs.length());
                    if (!ids.getString(j).equals(page.getString("id"))) return index;
                    tabs.put(new JSONObject().put("id",page.getString("id")).put("title",page.getString("title"))
                        .put("groupId",group.getString("id")).put("groupTitle",group.getString("title")));
                }
            }
            return tabs.length()==index.length()?tabs:index;
        } catch (JSONException malformed) { return index; }
    }

    // Only a complete getSnapshot may publish directory fields. A single-page
    // receipt keeps the pinned display name without replacing the directory.
    static boolean project(JSONObject view,CanvasDirectory directory,String active,boolean snapshot) {
        view.remove("canvasGroups");
        view.remove("canvasIndex");
        view.remove("allPages");
        if (directory==null) return true;
        try {
            // Legacy flat entries can omit the live page title's revision suffix.
            if (!directory.groups.isEmpty())
                view.getJSONArray("pages").getJSONObject(0).put("title",directory.titles.get(active));
            if (!snapshot) return true;
            JSONArray index=new JSONArray(),rows=new JSONArray();
            for (Group group:directory.groups) {
                rows.put(new JSONObject().put("id",group.id).put("title",group.title)
                    .put("pageIds",new JSONArray(group.pages)));
                for (String id:group.pages) index.put(directory.tab(id));
            }
            if (rows.length()>0) view.put("canvasGroups",rows);
            else for (String id:directory.titles.keySet()) index.put(directory.tab(id));
            view.put("allPages",true).put("canvasIndex",index);
            return true;
        } catch (JSONException invalid) { return false; }
    }

    private JSONObject tab(String id) throws JSONException {
        return new JSONObject().put("id",id).put("title",titles.get(id));
    }
}
