package app.mindflow.mobile;

import android.app.Activity;
import android.content.Context;
import android.content.SharedPreferences;
import android.content.res.Configuration;

/** One local display preference, independent of the account and workspace. */
final class AppTheme {
    private static final String KEY="dark";

    private static SharedPreferences settings(Context context) {
        return context.getSharedPreferences("appearance",Context.MODE_PRIVATE);
    }

    static boolean dark(Context context) {
        int mode=context.getResources().getConfiguration().uiMode;
        return settings(context).getBoolean(KEY,
            (mode & Configuration.UI_MODE_NIGHT_MASK)==Configuration.UI_MODE_NIGHT_YES);
    }

    static void choose(Activity activity,Boolean dark) {
        SharedPreferences.Editor edit=settings(activity).edit();
        if (dark==null) edit.remove(KEY);
        else edit.putBoolean(KEY,dark);
        edit.apply();
        if (activity instanceof MainActivity main) main.refreshTheme();
    }

    // Native controls and subsequently opened dialogs must match the custom palette.
    static void apply(Activity activity,boolean dark) {
        activity.setTheme(dark?android.R.style.Theme_Material_NoActionBar:
            android.R.style.Theme_Material_Light_NoActionBar);
    }
}
