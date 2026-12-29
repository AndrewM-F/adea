package dev.adea.octy;

import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.Context;
import android.content.Intent;

/** The home screen widget, and what wakes the app to keep it and the notification current. */
public class GlanceWidget extends AppWidgetProvider {

    @Override
    public void onReceive(Context context, Intent intent) {
        String action = intent.getAction();
        if (Glance.ACTION_DISMISSED.equals(action)) Glance.dismissed(context);
        else if (Glance.ACTION_TICK.equals(action)) refresh(context);
        else super.onReceive(context, intent);
    }

    /** A widget was added, the phone restarted, or half an hour passed. */
    @Override
    public void onUpdate(Context context, AppWidgetManager manager, int[] widgetIds) {
        refresh(context);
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
