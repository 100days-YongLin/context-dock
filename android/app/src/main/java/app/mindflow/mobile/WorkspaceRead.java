package app.mindflow.mobile;

import org.json.JSONObject;

/** Main-thread rendezvous for a single tap during a live overview poll.
 * History alone never authorizes displaying a node. */
final class WorkspaceRead {
    interface Result { void accept(JSONObject node,JSONObject history,String error); }

    private Result done;
    private JSONObject node, history;
    private String error;
    private boolean received;

    WorkspaceRead(Result done) { this.done=done; }

    void history(JSONObject value,String problem) {
        if (received) return;
        received=true;
        history=value;
        error=problem;
        deliver();
    }

    void verified(JSONObject current) {
        node=current;
        deliver();
    }

    private void deliver() {
        if (node==null || !received || done==null) return;
        Result result=done;
        done=null;
        result.accept(node,history,error);
    }
}
