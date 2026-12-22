package app.mindflow.mobile;

import org.json.JSONArray;
import org.json.JSONObject;

/** Isolated JVM test. Run alongside ActiveTasksTest with the same layoutlib classpath. */
public final class RunningStateTest {
    private static int checks;
    private static void check(boolean ok,String label) {
        if (!ok) throw new AssertionError(label);
        checks++;
    }

    private static JSONObject task(String state) throws Exception {
        return new JSONObject().put("id","task").put("liveState",state).put("orcaSessionId","sample");
    }

    private static MindMapLayout.Card card(JSONObject task) throws Exception {
        return new MindMapLayout(new JSONObject().put("nodes",new JSONArray().put(task))).cards.get("task");
    }

    public static void main(String[] args) throws Exception {
        for (String state:new String[]{"idle","working","waiting","working","done","offline",
                "blocked","paused","failed","cancelled","stopped","interrupted",""}) {
            JSONObject node=task(state).put("queueCount",2);
            boolean active=state.equals("working");
            check(card(node).executing==active,"map/list "+state);
            check(new ActiveTasks.Task("page","project",node).working==active,"overview "+state);
            check(new WorkspaceTaskState(node,null).running==active,"badge "+state);
        }
        for (String flag:new String[]{"blocked","sessionBlocked","hasPendingQuestion","executionPending",
                "executionUnconfirmed","historical","archived"}) {
            check(!RunningState.executing(task("working").put(flag,true)),flag);
        }
        check(!RunningState.executing(task("working").put("kind","resource")),"resource");
        check(!RunningState.executing(task("working").put("runtime","orca")),"legacy");
        check(!RunningState.executing(task("working").put("pendingQuestionKey","q")),"question");
        check(card(task("working").put("queuePaused",true)).executing,"paused queue does not stop current turn");
        check(!card(task("done").put("queueCount",3)).executing,"queued alone");
        for (boolean orbit:new boolean[]{true,false}) {
            long period=orbit?1050:3200;
            check(RunningState.angle(0,orbit)==0,"static angle");
            check(RunningState.angle(period/2,orbit)==180,"desktop cadence");
            check(RunningState.angle(1234,orbit)==RunningState.angle(1234+period*999999,orbit),"phase across refresh");
        }
        System.out.println("RunningStateTest passed "+checks+" checks");
    }
}
