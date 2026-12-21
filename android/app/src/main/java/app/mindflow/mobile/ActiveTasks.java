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
            failed=summary.optBoolean("queueFailed") || summary.optBoolean("blocked")
                || "failed".equals(live) || "blocked".equals(live) || "offline".equals(live);
            working=!waiting && "working".equals(live);
            state=waiting?"waiting":failed && !"offline".equals(live) && !"blocked".equals(live)?"failed":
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
        boolean same(Task other) { return other!=null && pageId.equals(other.pageId) && id.equals(other.id); }
        JSONObject resolve(JSONObject page) {
            if (!pageId.equals(str(page,"id"))) return null;
            JSONObject node=find(array(page,"nodes"),id);
            if (node==null || "resource".equals(node.opt("kind")) || node.optBoolean("archived")) return null;
            if (!session.equals(str(node,"orcaSessionId"))) return null;
            return node;
        }
    }

    final Map<String,String> partitions=new LinkedHashMap<>();
    final List<Task> tasks=new ArrayList<>();
    int count;
    boolean live,failed;

    static String unavailable(JSONObject overview) {
        return overview==null?"当前网关尚未提供活跃总览，请升级手机网关和中继后刷新。"
            :"活跃总览数据不完整，请刷新后重试。";
    }

    static ActiveTasks read(JSONArray directory,JSONObject overview) {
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
        for (int i=0;i<directory.length();i++) {
            JSONObject tab=directory.optJSONObject(i);
            String page=str(tab,"id");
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
                        || row.has("orcaSessionId") && !(row.opt("orcaSessionId") instanceof String)) return null;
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
        for (Task current:tasks) if (current.same(selected) && current.session.equals(selected.session))
            return current.resolve(page);
        return null;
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
