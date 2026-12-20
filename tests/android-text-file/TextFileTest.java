package app.mindflow.mobile;

import android.app.Activity;
import android.app.Instrumentation;
import android.content.*;
import android.database.Cursor;
import android.net.Uri;
import android.os.*;
import android.widget.EditText;
import android.widget.TextView;
import org.json.JSONObject;
import java.io.*;
import java.lang.reflect.*;
import java.util.Arrays;
import java.util.concurrent.*;
import java.util.concurrent.atomic.AtomicReference;
import static java.nio.charset.StandardCharsets.UTF_8;

/** Run with tests/android-load/build.sh android OUT.apk android-text-file on a disposable emulator.
 * No INTERNET, real files, login or discovery. Only the picker and snapshot responses are simulated. */
public final class TextFileTest extends Instrumentation {
    static final Uri URI=Uri.parse("content://app.mindflow.textfixture.source/sample.md");
    static volatile int opens;
    static volatile boolean mainRead;
    static volatile CountDownLatch gate;
    private int checks;
    private WorkspaceView view;
    private Host host;
    private LanClient client;
    private EditText editor;
    private JSONObject node,page;
    private Method complete;

    public static final class Host extends Activity {
        Intent intent;
        int code;
        @Override public void startActivityForResult(Intent data,int request) { intent=data; code=request; }
    }

    public static final class Source extends ContentProvider {
        public boolean onCreate() { return true; }
        public String getType(Uri u) { return "application/octet-stream"; }
        public Cursor query(Uri u,String[] cols,String where,String[] args,String sort) { return null; }
        public int delete(Uri u,String s,String[] args) { return 0; }
        public Uri insert(Uri u,ContentValues values) { return null; }
        public int update(Uri u,ContentValues values,String s,String[] args) { return 0; }
        @Override public ParcelFileDescriptor openFile(Uri uri,String mode) throws FileNotFoundException {
            mainRead=Looper.myLooper()==Looper.getMainLooper();
            opens++;
            try {
                if (gate!=null) gate.await(3,TimeUnit.SECONDS);
                ParcelFileDescriptor[] pipe=ParcelFileDescriptor.createPipe();
                try (OutputStream out=new ParcelFileDescriptor.AutoCloseOutputStream(pipe[1])) {
                    out.write("# 示例\n  int x;".getBytes(UTF_8));
                }
                return pipe[0];
            } catch (Exception e) { throw new FileNotFoundException(); }
        }
    }

    private void check(boolean ok,String name) {
        if (!ok) throw new AssertionError(name);
        checks++;
    }

    private void reject(byte[] data,String draft) throws Exception {
        try {
            WorkspaceTextFile.append(new ByteArrayInputStream(data),draft);
            throw new AssertionError("unexpected success");
        } catch (IOException expected) { checks++; }
    }

    private void bytes() throws Exception {
        char[] chars=new char[12000];
        Arrays.fill(chars,'字');
        String full=new String(chars);
        String bom="\ufeff"+full;
        check(full.equals(WorkspaceTextFile.append(new ByteArrayInputStream(bom.getBytes(UTF_8)),"")),"BOM + 12000");
        String code="\t// 😺\r\n";
        check(("a\n"+code).equals(WorkspaceTextFile.append(new ByteArrayInputStream(code.getBytes(UTF_8)),"a\n")),"exact");
        reject(full.getBytes(UTF_8),"x");
        reject((full+"a").getBytes(UTF_8),"");
        Arrays.fill(chars,'a');
        reject((new String(chars)+"a").getBytes(UTF_8),"");
        reject("😺".getBytes(UTF_8),new String(chars,0,11998));
        reject(new byte[]{65,0,66},"");
        reject(new byte[]{65,7,66},"");
        reject(new byte[]{(byte)0xc3,0x28},"");
        reject(new byte[]{(byte)0xe4,(byte)0xb8},"");
        reject(new byte[0],"");
        reject(" \t\n".getBytes(UTF_8),"");
        ByteArrayInputStream huge=new ByteArrayInputStream(new byte[1000000]);
        try { WorkspaceTextFile.append(huge,""); throw new AssertionError("limit"); }
        catch (IOException expected) { check(huge.available()==1000000-36004,"bounded stream"); }
    }

    private interface Action { void run() throws Exception; }
    private void ui(Action a) {
        AtomicReference<Throwable> failure=new AtomicReference<>();
        runOnMainSync(()->{ try { a.run(); } catch (Throwable t) { failure.set(t); } });
        if (failure.get()!=null) throw new AssertionError(failure.get());
    }

    private Field field(String name) throws Exception {
        Field f=WorkspaceView.class.getDeclaredField(name);
        f.setAccessible(true);
        return f;
    }

    private void verified() throws Exception {
        field("paused").set(view,false);
        complete.invoke(view,node,new JSONObject().put("orcaSessionId",node.getString("orcaSessionId")));
        ((Handler)field("handler").get(view)).removeCallbacksAndMessages(null);
    }

    private void pick() throws Exception {
        host.intent=null;
        view.pickTextFile();
        check(host.intent!=null && Intent.ACTION_OPEN_DOCUMENT.equals(host.intent.getAction())
            && host.intent.hasCategory(Intent.CATEGORY_OPENABLE) && "*/*".equals(host.intent.getType())
            && host.code==WorkspaceTextFile.REQUEST,"SAF picker");
        view.pause();
        view.onActivityResult(host.code,Activity.RESULT_OK,new Intent().setData(URI));
    }

    private void waitFor(String expected) throws Exception {
        for (int i=0;i<100;i++) {
            AtomicReference<String> value=new AtomicReference<>();
            ui(()->value.set(editor.getText().toString()));
            if (expected.equals(value.get())) return;
            Thread.sleep(20);
        }
        throw new AssertionError("draft timeout");
    }

    private void integration() throws Exception {
        ui(()->{
            client=new LanClient(host,null);
            view=new WorkspaceView(host,client,()->{});
            host.setContentView(view);
            view.pause();
            page=new JSONObject().put("id","page");
            node=new JSONObject().put("id","task").put("runtime","direct").put("orcaSessionId","session");
            field("page").set(view,page);
            field("node").set(view,node);
            complete=WorkspaceView.class.getDeclaredMethod("completeRead",JSONObject.class,JSONObject.class);
            complete.setAccessible(true);
            editor=(EditText)field("editor").get(view);
            verified();
            editor.setText("原草稿");
            pick();
        });
        Thread.sleep(120);
        check(opens==0,"read before authorization");
        ui(this::verified);
        waitFor("原草稿\n# 示例\n  int x;");
        ui(()->{
            check(opens==1 && !mainRead,"off-main single read");
            check(!field("writing").getBoolean(view) && editor.isEnabled() && editor.getSelectionEnd()==editor.length(),"editable only");
            String original=editor.getText().toString();
            for (String key:new String[]{"page","id","orcaSessionId","runtime"}) {
                JSONObject obj=key.equals("page")?page:node;
                String name=obj==page?"id":key, old=obj.getString(name);
                pick();
                obj.put(name,"other");
                verified();
                obj.put(name,old);
                check(opens==1 && original.contentEquals(editor.getText()),"changed "+key);
            }
            view.pickTextFile();
            view.onActivityResult(host.code,Activity.RESULT_CANCELED,null);
            view.pickTextFile();
            view.onActivityResult(host.code,Activity.RESULT_OK,new Intent().setData(Uri.parse("file:///fixture")));
            check(opens==1 && original.contentEquals(editor.getText()),"cancel or bad URI");
            gate=new CountDownLatch(1);
            pick();
            verified();
        });
        for (int i=0;i<100 && opens<2;i++) Thread.sleep(15);
        check(opens==2,"slow provider");
        ui(()->editor.setText("新输入"));
        gate.countDown();
        Thread.sleep(200);
        ui(()->{
            check("新输入".contentEquals(editor.getText()),"late callback");
            check(((TextView)field("notice").get(view)).getText().toString().contains("未导入"),"notice");
            pick();
            node.put("blocked",true);
            verified();
            check(opens==2 && "新输入".contentEquals(editor.getText()),"composer restricted after resume");
            node.remove("blocked");
            verified();
            gate=new CountDownLatch(1);
            pick();
            verified();
        });
        for (int i=0;i<100 && opens<3;i++) Thread.sleep(15);
        check(opens==3,"read in flight");
        ui(()->{
            view.pause();
            gate.countDown();
            verified();
        });
        Thread.sleep(200);
        ui(()->{
            check(opens==3 && "新输入".contentEquals(editor.getText()),"pause cancels without reread");
            gate=new CountDownLatch(1);
            pick();
            verified();
        });
        for (int i=0;i<100 && opens<4;i++) Thread.sleep(15);
        check(opens==4,"session test started");
        ui(()->{
            node.put("orcaSessionId","new-session");
            gate.countDown();
        });
        Thread.sleep(200);
        ui(()->{
            check("新输入".contentEquals(editor.getText()),"changed session after read");
            check(!field("writing").getBoolean(view),"no send");
        });
    }

    @Override public void onCreate(Bundle args) { super.onCreate(args); start(); }
    @Override public void onStart() {
        Bundle result=new Bundle();
        try {
            bytes();
            host=(Host)startActivitySync(new Intent(getTargetContext(),Host.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
            integration();
            result.putString("result","passed "+checks);
        } catch (Throwable t) { result.putString("failure",android.util.Log.getStackTraceString(t)); }
        finally {
            runOnMainSync(()->{
                if (view!=null) view.close();
                if (client!=null) client.close();
                if (host!=null) host.finish();
            });
        }
        finish(result.containsKey("failure")?Activity.RESULT_CANCELED:Activity.RESULT_OK,result);
    }
}
