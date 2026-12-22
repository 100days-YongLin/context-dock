package app.mindflow.mobile;

import org.json.JSONObject;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import static app.mindflow.mobile.WorkspaceProtocol.*;

/** Only a unique current chat.files projection can authorize a delivery. */
final class DeliveryGrant {
    static final int MAX=16*1024*1024;
    final String id,name,owner,connection,key;
    final long size;

    private DeliveryGrant(String domain,String owner,String connection,String id,String name,long size,boolean hub) {
        this.id=id;
        this.name=name;
        this.size=size;
        this.owner=owner;
        this.connection=connection;
        key=digest(domain,owner,connection,id,name,Long.toString(size),hub?"hub":"archive");
    }

    private static String digest(String... fields) {
        try {
            MessageDigest digest=MessageDigest.getInstance("SHA-256");
            for (String field:fields) {
                digest.update((field.length()+":").getBytes(StandardCharsets.US_ASCII));
                digest.update(field.getBytes(StandardCharsets.UTF_8));
            }
            StringBuilder key=new StringBuilder(64);
            for (byte b:digest.digest()) key.append(Character.forDigit((b&255)>>>4,16)).append(Character.forDigit(b&15,16));
            return key.toString();
        } catch (NoSuchAlgorithmException e) { throw new AssertionError(e); }
    }

    static DeliveryGrant from(String domain,String owner,String connection,JSONObject row) {
        String id=str(row,"id"),name=str(row,"name");
        if (id.trim().isEmpty() || id.length()>64 || name.trim().isEmpty()
                || name.matches("(?s).*[/\\\\\\p{Cntrl}\\u202a-\\u202e\\u2066-\\u2069].*")) return null;
        boolean hub="hub".equals(str(row,"source"));
        Object value=row.opt("size");
        if (!(value instanceof Integer || value instanceof Long) && !(hub && !row.has("size"))) return null;
        long size=value==null?-1:((Number)value).longValue();
        if (value!=null && (size<0 || size>MAX)) return null;
        return new DeliveryGrant(domain,owner,connection,id,name,size,hub);
    }

    boolean matches(String domain,String current,String link,JSONObject chat) {
        if (!owner.equals(current) || !connection.equals(link)) return false;
        DeliveryGrant grant=from(domain,current,link,find(array(chat,"files"),id));
        return grant!=null && key.equals(grant.key);
    }

    boolean accepts(int length) {
        return length>=0 && length<=MAX && (size<0 || size==length);
    }
}
