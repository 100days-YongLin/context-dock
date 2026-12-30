package app.mindflow.mobile;

import org.json.JSONArray;
import org.json.JSONObject;

import java.time.DateTimeException;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

import static app.mindflow.mobile.WorkspaceProtocol.*;

/** Display only. The directory grants pages, and only a new full page can open a chat. */
final class ActiveTasks {
    enum Filter {
        ALL("全部"), WORKING("运行中"), WAITING("待答"), QUEUED("待发"), FAILED("异常");
        final String title;
        Filter(String title) { this.title=title; }
    }
    // The two "全部" controls have independent state. Refresh may only
    // invalidate a partition, never a user's status filter.
    static final class Selection {
        private String page="";
        private Filter status=Filter.ALL;

        String page() { return page; }
        Filter status() { return status; }

        boolean filter(Filter next) {
            if (status==next) return false;
            status=next;
            return true;
        }

        boolean partition(String id,ActiveTasks data) {
            if (data==null || page.equals(id) || !id.isEmpty() && !data.partitions.containsKey(id)) return false;
            page=id;
            return true;
        }

        boolean reconcile(JSONArray directory,ActiveTasks data) {
            if (page.isEmpty()) return false;
            if (directory!=null && (data==null ? find(directory,page)!=null : data.partitions.containsKey(page))) return false;
            page="";
            return true;
        }
    }

    enum Order {
        PROJECT("项目顺序"), RECENT("最近活跃"), STATUS("状态优先");
        final String title;
        Order(String title) { this.title=title; }
    }

    static final class Task {
        final String pageId,id,title,location,state,session;
        final JSONObject summary;
        final long time;
        final boolean waiting,working,failed,queued;

        Task(String pageId,String location,JSONObject summary) {
            this.pageId=pageId;
            this.location=location;
            this.summary=summary;
            id=str(summary,"id");
            session=str(summary,"orcaSessionId");
            String name=str(summary,"title").trim();
            title=name.isEmpty()?"未命名任务":name;
            String live=str(summary,"liveState");
            queued=summary.optInt("queueCount")>0;
            // A waiting task can be awaiting approval rather than a user answer.
            waiting=Boolean.TRUE.equals(summary.opt("hasPendingQuestion"))
                && !java.util.Arrays.asList("failed","interrupted","stopped","cancelled","offline").contains(live);
            failed=(summary.optBoolean("queueFailed") && !WorkspaceProtocol.emptyQueue(summary)) || summary.optBoolean("blocked")
                || "failed".equals(live) || "blocked".equals(live) || "offline".equals(live);
            working=!waiting && "working".equals(live);
            // Queue failures stay visible in the secondary label and issue filter.
            // They do not change the status of the executing turn.
            state=waiting?"waiting":working && !summary.optBoolean("blocked")?"working":failed && !"offline".equals(live) && !"blocked".equals(live)?"failed":
                queued && summary.optBoolean("queuePaused") && "idle".equals(live)?"paused":live;
            long stamp=0;
            if (summary.opt("lastActivityAt") instanceof Number) stamp=summary.optLong("lastActivityAt",0);
            else try { stamp=Instant.parse(str(summary,"lastActivityAt")).toEpochMilli(); }
            catch (DateTimeException | ArithmeticException ignored) {}
            time=stamp>0 && stamp<=8640000000000000L?stamp:0;
        }

        boolean matches(Filter filter) {
            switch (filter) {
                case WORKING:return working;
                case WAITING:return waiting;
                case QUEUED:return queued;
                case FAILED:return failed;
                default:return true;
            }
        }
        int priority() { return waiting?0:failed?1:working?2:queued?3:4; }
        boolean same(Task other) {
            return other!=null && pageId.equals(other.pageId) && id.equals(other.id) && session.equals(other.session);
        }
        JSONObject resolve(JSONObject page) {
            if (!pageId.equals(str(page,"id"))) return null;
            JSONObject node=find(array(page,"nodes"),id);
            if (node==null || "resource".equals(node.opt("kind")) || node.optBoolean("archived")) return null;
            if (!session.equals(node.opt("orcaSessionId"))) return null;
            return node;
        }
    }

    private final Set<String> authorized=new HashSet<>();
    final Map<String,String> partitions=new LinkedHashMap<>();
    final List<Task> tasks=new ArrayList<>();
    int count;
    boolean live,failed;

    static String unavailable(JSONObject overview) {
        return overview==null?"当前网关尚未提供活跃总览，请升级手机网关和中继后刷新。"
            :"活跃总览数据不完整，请刷新后重试。";
    }

    // Display scope only. Never turn a single-page grant into a switchable directory.
    static JSONArray singleScope(JSONObject page,JSONObject overview) {
        if (overview==null || str(page,"id").isEmpty()) return null;
        Map<String,String> tab=new HashMap<>();
        tab.put("id",str(page,"id"));
        tab.put("title",str(page,"title"));
        return new JSONArray().put(new JSONObject(tab));
    }

    static boolean fastPoll(boolean dashboard,ActiveTasks data,JSONObject page) {
        if (dashboard) return data!=null && data.live;
        JSONArray tasks=array(page,"nodes");
        for (int i=0;i<tasks.length();i++) {
            JSONObject row=tasks.optJSONObject(i);
            if (row!=null && ("working".equals(str(row,"liveState")) || row.optInt("queueCount")>0)) return true;
        }
        return false;
    }

    static ActiveTasks read(JSONArray directory,JSONObject overview) {
        return read(directory,overview,null);
    }

    static ActiveTasks read(JSONArray directory,JSONObject overview,ActiveTasks previous) {
        if (directory==null || overview==null) return null;
        JSONArray parts=overview.optJSONArray("parts");
        if (parts==null || parts.length()>directory.length()) return null;
        Map<String,JSONObject> byPage=new HashMap<>();
        for (int i=0;i<parts.length();i++) {
            JSONObject part=parts.optJSONObject(i);
            String id=str(part,"pageId");
            if (id.isEmpty() || byPage.put(id,part)!=null) return null;
        }
        ActiveTasks result=new ActiveTasks();
        // Match PC pinOverviewParts: retain surviving partitions, append new ones.
        Map<String,JSONObject> tabs=new LinkedHashMap<>();
        for (int i=0;i<directory.length();i++) {
            JSONObject tab=directory.optJSONObject(i);
            String id=str(tab,"id");
            if (id.isEmpty() || tabs.put(id,tab)!=null) return null;
        }
        result.authorized.addAll(tabs.keySet());
        Set<String> order=new LinkedHashSet<>();
        // Scope changes invalidate the old ordering, even if page IDs later reappear.
        if (previous!=null && previous.authorized.equals(result.authorized))
            order.addAll(previous.partitions.keySet());
        order.addAll(tabs.keySet());
        for (String page:order) {
            JSONObject tab=tabs.get(page);
            JSONObject part=byPage.remove(page);
            if (part==null) continue;
            String group=str(tab,"groupTitle"), name=str(tab,"title");
            String location=group.isEmpty()?name:group+" · "+name;
            JSONArray nodes=part.optJSONArray("nodes");
            if (nodes==null) return null;
            Set<String> ids=new HashSet<>();
            for (int j=0;j<nodes.length();j++) {
                JSONObject row=nodes.optJSONObject(j);
                String id=str(row,"id");
                if (id.trim().isEmpty() || !ids.add(id) || row.has("pageId") && !page.equals(row.opt("pageId"))
                        || !(row.opt("orcaSessionId") instanceof String)) return null;
                Task task=new Task(page,location,row);
                result.tasks.add(task);
                result.live|="waiting".equals(task.state) || task.working || "blocked".equals(task.state) || task.queued && !row.optBoolean("queuePaused") && !task.failed;
                result.failed|=task.failed;
            }
            if (!ids.isEmpty()) result.partitions.put(page,location);
        }
        if (!byPage.isEmpty()) return null;
        if (!(overview.opt("count") instanceof Integer)) return null;
        result.count=overview.optInt("count");
        if (result.count<0 || result.count>result.tasks.size()) return null;
        return result;
    }

    // Recheck membership against the fresh snapshot too. A task may be
    // removed from the authorized overview while its page still exists.
    JSONObject resolve(Task selected,JSONObject page) {
        for (Task current:tasks) if (current.same(selected))
            return current.resolve(page);
        return null;
    }

    static int position(List<Task> rows,Task anchor) {
        for (int i=0;i<rows.size();i++) if (rows.get(i).same(anchor)) return i;
        return -1;
    }

    static boolean same(JSONObject previous,JSONObject next) {
        if (previous==next) return true;
        if (previous==null || next==null || !java.util.Objects.equals(previous.opt("count"),next.opt("count"))) return false;
        JSONArray a=previous.optJSONArray("parts"),b=next.optJSONArray("parts");
        if (a==null || b==null || a.length()!=b.length()) return false;
        for (int i=0;i<a.length();i++) {
            JSONObject x=a.optJSONObject(i),y=b.optJSONObject(i);
            if (x==null || y==null || !str(x,"pageId").equals(str(y,"pageId"))
                    || !sameRows(x.optJSONArray("nodes"),y.optJSONArray("nodes"))) return false;
        }
        return true;
    }

    List<Task> rows(String pageId,Filter filter,Order order) {
        List<Task> rows=new ArrayList<>();
        for (Task task:tasks)
            if ((pageId.isEmpty() || pageId.equals(task.pageId)) && task.matches(filter)) rows.add(task);
        Comparator<Task> recent=Comparator.comparingLong((Task t)->t.time).reversed();
        if (order==Order.RECENT) rows.sort(recent);
        if (order==Order.STATUS) rows.sort(Comparator.comparingInt(Task::priority).thenComparing(recent));
        return rows;
    }
}
