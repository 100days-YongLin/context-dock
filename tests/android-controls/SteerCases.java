package app.mindflow.mobile;

import org.json.*;
import static app.mindflow.mobile.ControlsRelay.*;

/** Independent wire assertions. The turn handle must never replace the queue item handle. */
final class SteerCases {
    static final String TOKEN="af03".repeat(16), DRAFT="保留这份草稿";
    static boolean active() { return mode.startsWith("steer-"); }
    static boolean row() { return mode.startsWith("steer-row"); }
    static boolean ordinary() { return mode.equals("steer-ordinary") || mode.equals("steer-legacy"); }
    static boolean error() { return mode.equals("steer-error") || mode.equals("steer-lost") || mode.equals("steer-wrong-receipt"); }
    static boolean pending() { return mode.equals("steer-pending"); }
    static boolean denied() { return mode.startsWith("steer-bad") || mode.equals("steer-disabled"); }

    static void project(JSONObject node,JSONArray items) throws JSONException {
        if (ordinary() && applied) items.put(new JSONObject().put("text",DRAFT).put("itemId","89".repeat(32)));
        if (mode.equals("steer-legacy")) return;
        if (pending()) node.put("hasPendingQuestion",true).put("pendingQuestionKey","fixture-thread:7");
        if (!row()) {
            node.put("canSteer",!mode.equals("steer-disabled"));
            if (!mode.equals("steer-bad-missing"))
                node.put("steerToken",switch(mode) {
                    case "steer-bad-case" -> TOKEN.toUpperCase(java.util.Locale.ROOT);
                    case "steer-bad-length" -> TOKEN.substring(1);
                    default -> TOKEN;
                });
        }
        if (row() && !applied) {
            items.getJSONObject(0).put("canSteer",!mode.equals("steer-row-old"))
                .put("canSendNow",!mode.equals("steer-row-denied"));
        }
    }

    static JSONObject history(JSONObject chat) throws JSONException {
        if (pending()) chat.put("pendingQuestion",new JSONObject().put("id","question").put("ordinal",7)
            .put("questions",new JSONArray().put(new JSONObject().put("title","选择样例")
                .put("options",new JSONArray().put(new JSONObject().put("label","样例答案"))))));
        return chat;
    }

    static void validate(String op,JSONObject in) throws JSONException {
        require(!pending() && !denied(),"unexpected steer");
        if (row()) {
            require(mode.equals("steer-row") && op.equals("mindflow.queue") && in.length()==6
                && "sendNow".equals(in.get("op")) && FIRST.equals(in.get("itemId"))
                && Integer.valueOf(27).equals(in.get("expectedQueueRevision")),"wrong queue dispatch");
            return;
        }
        require(op.equals("mindflow.runNode") && "direct".equals(in.get("runtime"))
            && DRAFT.equals(in.get("promptOverride")) && in.get("requestId") instanceof String id && !id.isBlank(),
            "invalid runNode");
        if (ordinary()) require(in.length()==6 && !in.has("steer") && !in.has("steerToken"),"queue changed to steer");
        else require(in.length()==8 && Boolean.TRUE.equals(in.get("steer")) && TOKEN.equals(in.get("steerToken")),
            "wrong turn or extra fields");
    }
}
