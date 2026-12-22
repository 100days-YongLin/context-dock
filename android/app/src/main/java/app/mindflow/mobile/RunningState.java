package app.mindflow.mobile;

import org.json.JSONObject;

import static app.mindflow.mobile.WorkspaceProtocol.*;

/** Animation is a projection of verified task state, never of poll/queue activity. */
final class RunningState {
    private RunningState() {}

    static boolean executing(JSONObject node) {
        return "working".equals(str(node,"liveState")) && !"resource".equals(node.opt("kind"))
            && !historical(node) && !handoff(node) && !unconfirmed(node)
            && !node.optBoolean("archived") && !node.optBoolean("blocked") && !node.optBoolean("sessionBlocked")
            && !node.optBoolean("hasPendingQuestion") && str(node,"pendingQuestionKey").isEmpty();
    }

    // One absolute clock across recycled rows, theme changes and fresh snapshots.
    static float angle(long millis,boolean orbit) {
        int period=orbit?1050:3200;
        return (millis%period)*360f/period;
    }
}
