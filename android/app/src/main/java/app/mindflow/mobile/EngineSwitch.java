package app.mindflow.mobile;

import org.json.JSONObject;
import java.util.HashMap;
import static app.mindflow.mobile.WorkspaceProtocol.*;

/** Retain an unconfirmed choice across list navigation. Never treat an old
 * sendable snapshot as acceptance of a failed engine switch. */
final class EngineSwitch {
    private final HashMap<String,Choice> choices=new HashMap<>();

    private static String key(JSONObject page,JSONObject node) {
        return target(page,node).toString();
    }

    static final class Choice {
        final String agent,model,effort,worker,source;
        final boolean changing;
        boolean confirmed;
        Choice(JSONObject node,JSONObject input,String owner) {
            agent=str(input,"agent");
            model=str(input,"model");
            effort=str(input,"effort");
            worker=str(input,"workerId");
            source=owner;
            changing=!handoff(node) && !agent.equals(str(node,"agent"));
        }
        boolean matches(JSONObject next) {
            if (!direct(next) || historical(next) || unconfirmed(next) || (!handoff(next) && changing)) return false;
            if (handoff(next)) return agent.equals(next.opt("agent")) && model.equals(next.opt("model"))
                && effort.equals(next.opt("effort")) && worker.equals(executionWorker(next)) && agent.equals(next.opt("executionAgent"))
                && model.equals(next.opt("executionModel")) && effort.equals(next.opt("executionEffort"));
            return agent.equals(next.opt("agent")) && model.equals(next.opt("model")) && effort.equals(next.opt("effort"));
        }
    }

    Choice begin(JSONObject page,JSONObject node,JSONObject input,String owner) {
        Choice choice=new Choice(node,input,owner);
        choices.put(key(page,node),choice);
        return choice;
    }

    Choice choice(JSONObject page,JSONObject node) { return choices.get(key(page,node)); }

    boolean blocked(JSONObject page,JSONObject node) {
        Choice choice=choice(page,node);
        return choice!=null && (!choice.confirmed || !choice.matches(node));
    }

    void forget(JSONObject page,JSONObject node) { choices.remove(key(page,node)); }

    static boolean stillPending(JSONObject snapshot,JSONObject page,JSONObject node,String connection,boolean photos) {
        if (!sentTo(snapshot,str(page,"id")) || !connection.equals(str(snapshot,"connectionId"))) return false;
        JSONObject current=array(snapshot,"pages").optJSONObject(0);
        JSONObject next=find(array(current,"nodes"),str(node,"id"));
        if (!handoff(next) || !direct(next) || historical(next) || unconfirmed(next) || !EngineCatalog.idle(next)
                || !Boolean.TRUE.equals(next.opt("canConfigureExecution")) || !str(next,"planId").isEmpty()
                || photos && !Boolean.TRUE.equals(next.opt("canSendImages"))) return false;
        for (String field:new String[]{"orcaSessionId","workerId","agent","model","effort","executionAgent",
                "executionModel","executionEffort","backgroundBrowser"}) {
            if (!java.util.Objects.equals(node.opt(field),next.opt(field))) return false;
        }
        return true;
    }

    // A cancellation keeps the same SID. Bind the write itself to the
    // confirmed target, even if another client changes it after preflight.
    static boolean attachExpected(JSONObject input,JSONObject node) {
        if (!node.has("executionAgent") && !node.has("executionModel") && !node.has("executionEffort")) return true;
        String agent=str(node,"executionAgent"), model=str(node,"executionModel"), effort=str(node,"executionEffort");
        if (!handoff(node) || !EngineCatalog.known(agent) || model.isEmpty() || !(node.opt("executionEffort") instanceof String)
                || !agent.equals(node.opt("agent")) || !model.equals(node.opt("model")) || !effort.equals(node.opt("effort"))) return false;
        try {
            input.put("expectedEngine",new JSONObject().put("agent",agent).put("model",model).put("effort",effort));
            return true;
        } catch (org.json.JSONException invalid) { return false; }
    }

    static boolean thread(JSONObject before,JSONObject after,String sid) {
        if (!newThread(after,sid,EngineCatalog.destination(before))) return false;
        if (!before.has("executionAgent")) return true;
        return str(before,"executionModel").equals(str(after,"model"))
            && str(before,"executionEffort").equals(str(after,"effort"));
    }
}
