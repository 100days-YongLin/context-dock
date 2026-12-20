package app.mindflow.mobile;

import java.net.URL;
import org.json.*;
import static app.mindflow.mobile.TaskRelay.*;

/** JVM-only check of the synthetic service against the app's actual capability and receipt parser. */
public final class ReceiptTest {
    static JSONObject call(String method,JSONObject args) throws Exception {
        TaskRelay relay=new TaskRelay(new URL("https://fixture.invalid/request"));
        JSONObject body=new JSONObject().put("name","mindflow."+method).put("input",args);
        relay.getOutputStream().write(new JSONObject().put("deviceId","hub").put("body",body)
            .toString().getBytes(java.nio.charset.StandardCharsets.UTF_8));
        check(relay.getResponseCode()==200,"fixture transport");
        return new JSONObject(new String(relay.getInputStream().readAllBytes(),java.nio.charset.StandardCharsets.UTF_8))
            .getJSONObject("output");
    }
    public static void main(String[] args) throws Exception {
        mode=args[0];
        JSONObject page=call("getSnapshot",new JSONObject()).getJSONArray("pages").getJSONObject(0);
        JSONObject node=page.getJSONArray("nodes").getJSONObject(1);
        boolean hidden=mode.equals("legacy") || mode.equals("denied");
        check(WorkspaceTaskMenu.visible(node)!=hidden,"capabilities");
        if (hidden) return;
        Object originalParent="sibling-root".equals(mode)?JSONObject.NULL:"root";
        check(node.has("parentId") && originalParent.equals(node.opt("parentId")),"wrong fixture source parent");
        JSONObject input=WorkspaceProtocol.target(page,node).put("op",operation()).put("title",TITLE)
            .put("requestId",java.util.UUID.randomUUID().toString());
        release.countDown();
        JSONObject result=call("manageTask",input);
        if (retry()) {
            check(WorkspaceTaskMenu.receipt(result,input,PIN)==null,"invalid taskId");
            retryAllowed=true;
            result=call("manageTask",input);
        }
        JSONObject task=WorkspaceTaskMenu.receipt(result,input,PIN);
        check(task!=null && task.getString("id").equals(rename()?"source":"created"),"receipt");
        check(WorkspaceTaskMenu.receipt(result,input,"different")==null,"changed connection");
        check(WorkspaceTaskMenu.receipt(result,new JSONObject(input.toString()).put("expectedSessionId","other"),PIN)==null,"changed session");
        if (!rename()) {
            Object expected=switch(mode) {
                case "sibling" -> "root";
                case "sibling-root" -> JSONObject.NULL;
                default -> "source";
            };
            check(task.has("parentId") && expected.equals(task.opt("parentId")),"wrong created parent");
            for (Object parent:new Object[]{JSONObject.NULL,"root","source","unrelated"}) {
                if (expected.equals(parent)) continue;
                task.put("parentId",parent);
                check(WorkspaceTaskMenu.receipt(result,input,PIN)==null,"wrong parent accepted: "+parent);
            }
        }
    }
}
