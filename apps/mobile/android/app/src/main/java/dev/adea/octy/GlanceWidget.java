package dev.adea.octy;

import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.os.Bundle;

/** The home screen widget, and what wakes the app to keep it and the notification current. */
public class GlanceWidget extends AppWidgetProvider {

    @Override
    public void onReceive(Context context, Intent intent) {
        String action = intent.getAction();
        if (Glance.ACTION_DISMISSED.equals(action)) Glance.dismissed(context);
        // A restart or an update of the app takes the notification and the alarm away.
        else if (
            Glance.ACTION_TICK.equals(action) ||
            Intent.ACTION_BOOT_COMPLETED.equals(action) ||
            Intent.ACTION_MY_PACKAGE_REPLACED.equals(action)
        ) refresh(context);
        else super.onReceive(context, intent);
    }

    /** A widget was added, the phone restarted, or half an hour passed. */
    @Override
    public void onUpdate(Context context, AppWidgetManager manager, int[] widgetIds) {
        refresh(context);
    }

    /** Before Android 12 the app picks the layout for a size; later the home screen does. */
    @Override
    public void onAppWidgetOptionsChanged(
        Context context,
        AppWidgetManager manager,
        int widgetId,
        Bundle options
    ) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) Glance.draw(context);
    }

    private void refresh(Context context) {
        PendingResult result = goAsync();
        Context app = context.getApplicationContext();
        new Thread(() -> {
            try {
                Glance.refresh(app);
            } finally {
                result.finish();
            }
        }).start();
    }
}
