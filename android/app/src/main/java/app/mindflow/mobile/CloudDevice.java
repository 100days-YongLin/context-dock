package app.mindflow.mobile;

import org.json.JSONException;
import org.json.JSONObject;

/** A routing hint inside the encrypted login. It confers no workspace access. */
final class CloudDevice {
    static final CloudDevice MANUAL=new CloudDevice("", "", false);
    final String id;
    private final String pin;
    private final boolean allPages;

    private CloudDevice(String id,String pin,boolean allPages) {
        this.id=id;
        this.pin=pin;
        this.allPages=allPages;
    }

    static CloudDevice verified(String id,String pin,boolean allPages) {
        if (id==null || !id.matches("[a-zA-Z0-9._~-]{1,256}") ||
                pin==null || !pin.matches("[0-9a-f]{64}")) return MANUAL;
        return new CloudDevice(id,pin,allPages);
    }

    boolean matches(String candidate,String identity,boolean all) {
        return this!=MANUAL && id.equals(candidate) && pin.equals(identity) && allPages==all;
    }

    JSONObject encode() throws JSONException {
        return new JSONObject().put("id",id).put("pin",pin).put("all",allPages);
    }

    // Legacy logins have no preference. A damaged or incomplete preference
    // must never fall through to entering a different lone online device.
    static CloudDevice read(JSONObject grant) {
        if (!grant.has("preferred")) return null;
        JSONObject o=grant.optJSONObject("preferred");
        if (o==null || !(o.opt("id") instanceof String) || !(o.opt("pin") instanceof String)
                || !(o.opt("all") instanceof Boolean)) return MANUAL;
        return verified(o.optString("id"),o.optString("pin"),o.optBoolean("all"));
    }
}
