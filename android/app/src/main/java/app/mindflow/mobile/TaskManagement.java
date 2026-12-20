package app.mindflow.mobile;

import org.json.JSONArray;
import org.json.JSONObject;
import java.util.ArrayList;
import java.util.List;
import java.util.regex.Pattern;

import static app.mindflow.mobile.WorkspaceProtocol.*;

/** Shared LAN/cloud request boundary for mindflow.manageTask. */
final class TaskManagement {
    private TaskManagement() {}

    private static final Pattern UNSAFE=Pattern.compile("[\\p{C}\\p{Zl}\\p{Zp}]|^[\\p{Zs}]|[\\p{Zs}]$");

    private static boolean clean(String text,int limit) {
        return !text.isEmpty() && text.length()<=limit && !UNSAFE.matcher(text).find();
    }

    static boolean valid(JSONObject input) {
        if (input==null || input.length()!=(input.has("agent")?7:6)
                || !clean(str(input,"pageId"),256) || !clean(str(input,"nodeId"),256)
                || !clean(str(input,"title"),128) || !clean(str(input,"requestId"),128)
                || !(input.opt("expectedSessionId") instanceof String)) return false;
        String sid=str(input,"expectedSessionId");
        if (!sid.isEmpty() && !clean(sid,256)) return false;
        String op=str(input,"op");
        if ("rename".equals(op)) return !input.has("agent");
        return ("child".equals(op) || "sibling".equals(op)) && (!input.has("agent")
            || "codex".equals(input.opt("agent")) || "antigravity".equals(input.opt("agent")));
    }

    // No list means the original protocol, which accepts a default-only creation.
    static List<String> agents(JSONObject node) {
        JSONArray rows=array(node,"taskAgents");
        List<String> options=new ArrayList<>(2);
        for (int i=0;i<rows.length();i++) {
            Object value=rows.opt(i);
            if ("codex".equals(value) && !options.contains("codex")) options.add(0,"codex");
            if ("antigravity".equals(value) && !options.contains("antigravity")) options.add("antigravity");
        }
        return options;
    }

    static boolean available(JSONObject node,JSONObject input) {
        if (!valid(input) || node==null) return false;
        if ("rename".equals(input.opt("op"))) return true;
        if (!node.has("taskAgents")) return !input.has("agent");
        return agents(node).contains(input.optString("agent","codex"));
    }
}
