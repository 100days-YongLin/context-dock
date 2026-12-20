package app.mindflow.mobile;

import org.json.JSONObject;

/** Runs on the host with layoutlib.jar or on Android. No Android services. */
public final class WorkspaceReadTest {
    private static void check(boolean value,String name) {
        if (!value) throw new AssertionError(name);
    }

    public static void main(String[] args) throws Exception {
        JSONObject node=new JSONObject().put("id","n");
        JSONObject history=new JSONObject().put("orcaSessionId","session");
        for (boolean chatFirst:new boolean[]{true,false}) {
            for (boolean failed:new boolean[]{true,false}) {
                int[] count={0};
                JSONObject reply=failed?null:history;
                String problem=failed?"offline":null;
                WorkspaceRead opening=new WorkspaceRead((task,chat,error)->{
                    check(task==node && chat==reply && error==problem,"joined wrong response");
                    count[0]++;
                });
                if (chatFirst) opening.history(reply,problem);
                else opening.verified(node);
                check(count[0]==0,"must wait for both reads");
                if (chatFirst) opening.verified(node);
                else opening.history(reply,problem);
                opening.history(null,"late");
                opening.verified(node);
                check(count[0]==1,"one delivery");
            }
        }
        WorkspaceRead abandoned=new WorkspaceRead((n,h,e)->{throw new AssertionError("unverified history");});
        abandoned.history(history,null);
        System.out.println("WorkspaceReadTest passed");
    }
}
