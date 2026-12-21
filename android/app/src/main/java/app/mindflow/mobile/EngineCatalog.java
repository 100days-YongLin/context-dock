package app.mindflow.mobile;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import static app.mindflow.mobile.WorkspaceProtocol.*;

/** Explicit engine catalogs are restricted to the already bound execution worker.
 * Qualified keys exist only in the UI. The wire always carries a plain model ID. */
final class EngineCatalog {
    private EngineCatalog() {}
    static boolean known(String agent) { return "codex".equals(agent) || "antigravity".equals(agent); }
    static String label(String agent) { return "antigravity".equals(agent)?"Antigravity":"Codex"; }
    static String destination(JSONObject node) {
        if (!handoff(node)) return str(node,"agent");
        return node.has("executionAgent")?str(node,"executionAgent"):"codex";
    }
    static String title(JSONObject node) {
        String model=str(node,"executionModel");
        return label(destination(node))+(model.isEmpty()?"":" · "+model);
    }
    static boolean eligible(JSONObject node) {
        return canPage(node) && known(str(node,"agent")) && idle(node);
    }

    static boolean idle(JSONObject node) {
        return !node.optBoolean("blocked")
            && !node.optBoolean("sessionBlocked") && !node.optBoolean("hasPendingApproval")
            && !node.optBoolean("hasPendingQuestion") && !node.optBoolean("queuePaused")
            && !node.optBoolean("queueFailed") && node.optInt("queueCount",0)==0
            && java.util.Arrays.asList("idle","done","interrupted","stopped","cancelled").contains(str(node,"liveState"));
    }

    static JSONObject query(JSONObject page,JSONObject node,String agent) {
        JSONObject request=target(page,node);
        try { if (!agent.isEmpty()) request.put("agent",agent); }
        catch (JSONException invalid) { throw new IllegalArgumentException(invalid); }
        return request;
    }

    static boolean valid(JSONObject catalog,JSONObject page,JSONObject node,String connection,String agent) {
        return catalog!=null && catalogMatches(catalog,page,node)
            && (!catalog.has("connectionId") || connection.equals(catalog.opt("connectionId")))
            && (agent.isEmpty()?(!catalog.has("agent") || destination(node).equals(catalog.opt("agent"))):
                agent.equals(catalog.opt("agent")) && catalog.optInt("affectedCount",1)==1);
    }

    static void load(ChatPictures.Reader api,JSONObject page,JSONObject node,String connection,
                     LanClient.Callback<JSONObject> reply) {
        String active=destination(node);
        boolean pending=handoff(node) && node.has("executionAgent");
        boolean explicit=pending || "antigravity".equals(active) && direct(node) && !historical(node);
        if (handoff(node) && (pending?!known(active):"antigravity".equals(node.opt("agent"))
                || node.has("executionModel") || node.has("executionEffort"))) {
            reply.complete(null,"接手目标不完整");
            return;
        }
        String queryAgent=explicit?active:"";
        api.read("mindflow.executionCatalog",query(page,node,queryAgent),(base,error)->{
            if (error!=null || !valid(base,page,node,connection,queryAgent) || !pendingMatches(node,base)) {
                reply.complete(null,"无法确认执行设置");
                return;
            }
            if (!eligible(node) && !(pending && idle(node))) {
                reply.complete(combine(base,null,active,explicit),null);
                return;
            }
            String other="codex".equals(active)?"antigravity":"codex";
            api.read("mindflow.executionCatalog",query(page,node,other),(extra,failure)->{
                boolean ok=failure==null && valid(extra,page,node,connection,other);
                reply.complete(combine(base,ok?extra:null,active,explicit),null);
            });
        });
    }

    static boolean hasLevel(JSONObject model,String effort) {
        JSONArray levels=array(model,"efforts");
        for (int i=0;i<levels.length();i++) if (effort.equals(levels.opt(i))) return true;
        return false;
    }

    static boolean pendingMatches(JSONObject node,JSONObject catalog) {
        if (!handoff(node) || !node.has("executionAgent")) return true;
        String agent=destination(node);
        JSONObject current=effective(catalog);
        String model=str(node,"executionModel"), effort=str(node,"executionEffort");
        JSONObject worker=option(array(catalog,"workers"),executionWorker(node));
        JSONObject row=option(array(worker,"models"),model);
        return known(agent) && agent.equals(node.opt("agent")) && agent.equals(catalog.opt("agent"))
            && model.equals(node.opt("model")) && effort.equals(node.opt("effort"))
            && node.opt("executionEffort") instanceof String && readyWorker(worker)
            && executionWorker(node).equals(current.opt("workerId"))
            && !model.isEmpty() && model.equals(current.opt("model"))
            && effort.equals(current.opt("effort")) && (row!=null || "default".equals(model))
            && (effort.isEmpty() || hasLevel(row,effort));
    }

    static JSONObject combine(JSONObject base,JSONObject other,String active,boolean explicit) {
        try {
            JSONObject catalog=new JSONObject(base.toString());
            catalog.remove("explicitEngine");
            String host=str(effective(catalog),"workerId");
            JSONObject worker=option(array(catalog,"workers"),host);
            if (explicit) catalog.put("explicitEngine",active);
            if (!readyWorker(worker) || host.isEmpty()) return catalog;
            JSONObject alternate=other==null?null:option(array(other,"workers"),host);
            if (!readyWorker(alternate) || !host.equals(str(effective(other),"workerId"))) return catalog;
            JSONArray models=array(worker,"models"), extra=array(alternate,"models");
            String agent=str(other,"agent");
            if (!known(agent) || agent.equals(active)) return catalog;
            for (int i=0;i<extra.length();i++) {
                JSONObject source=extra.getJSONObject(i);
                String model=optionId(extra,i),caption=str(source,"label");
                JSONObject row=new JSONObject(source.toString()).put("model",agent+"::"+model)
                    .put("label",(caption.isEmpty()?model:caption)+" · "+label(agent));
                row.remove("isDefault");
                models.put(row);
            }
            return catalog;
        } catch (JSONException invalid) { return null; }
    }

    static String agent(JSONObject catalog,String key) {
        int separator=key.indexOf("::");
        return separator<0?str(catalog,"explicitEngine"):key.substring(0,separator);
    }

    static JSONObject selection(JSONObject page,JSONObject node,JSONObject catalog,String host,String key,
                                String effort,boolean browser,boolean children) {
        String agent=agent(catalog,key);
        if (agent.isEmpty()) return execution(page,node,host,key,effort,browser,children);
        if (children || !known(agent) || !host.equals(str(effective(catalog),"workerId"))) return null;
        JSONObject worker=option(onlineWorkers(catalog),host);
        JSONObject row=option(array(worker,"models"),key);
        if (row==null || !effort.isEmpty() && !hasLevel(row,effort)) return null;
        String model=key.substring(key.indexOf("::")<0?0:key.indexOf("::")+2);
        try {
            return execution(page,node,host,model,effort,browser && "codex".equals(agent),false).put("agent",agent);
        } catch (JSONException invalid) { return null; }
    }
}
