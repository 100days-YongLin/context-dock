package app.mindflow.mobile;

import org.json.JSONException;
import org.json.JSONObject;
import java.util.regex.Pattern;
import static app.mindflow.mobile.WorkspaceProtocol.*;

/** A turn grant is ephemeral. Never infer one from queue or question capability. */
final class TurnSteer {
    private static final Pattern TOKEN=Pattern.compile("[a-f0-9]{64}");

    static String token(JSONObject node,WorkspaceTaskState task) {
        if (node==null || task==null || !task.running || !task.compose() || task.paused || task.failed
                || !direct(node) || handoff(node) || unconfirmed(node) || historical(node)
                || !"working".equals(node.opt("liveState")) || str(node,"orcaSessionId").trim().isEmpty()
                || !Boolean.TRUE.equals(node.opt("canSteer"))) return null;
        String token=str(node,"steerToken");
        return TOKEN.matcher(token).matches()?token:null;
    }

    static boolean plain(String text) {
        String prompt=text.trim();
        return !prompt.isEmpty() && text.length()<=12000 && !prompt.startsWith("/")
            && !prompt.startsWith("【后台浏览器") && text.indexOf('\0')<0;
    }

    static void attach(JSONObject input,String token) {
        try { input.put("steer",true).put("steerToken",token); }
        catch (JSONException e) { throw new IllegalArgumentException(e); }
    }

    // Keep the existing pending-question protocol separate from ordinary text.
    static boolean valid(String op,JSONObject input) {
        if (input==null || (!input.has("steer") && !input.has("steerToken"))) return true;
        if (!"mindflow.runNode".equals(op) || !Boolean.TRUE.equals(input.opt("steer"))) return false;
        if (Boolean.TRUE.equals(input.opt("answerQuestion")))
            return !input.has("steerToken") && !str(input,"questionId").trim().isEmpty();
        return input.length()==8 && TOKEN.matcher(str(input,"steerToken")).matches()
            && "direct".equals(input.opt("runtime")) && plain(str(input,"promptOverride"))
            && !str(input,"pageId").trim().isEmpty() && !str(input,"nodeId").trim().isEmpty()
            && !str(input,"expectedSessionId").trim().isEmpty() && !str(input,"requestId").trim().isEmpty();
    }
}
