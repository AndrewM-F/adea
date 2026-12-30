package dev.adea.octy;

import android.Manifest;
import android.app.AlarmManager;
import android.app.Notification;
import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.content.res.Resources;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.SystemClock;
import android.text.format.DateFormat;
import android.text.format.DateUtils;
import android.util.ArrayMap;
import android.util.SizeF;
import android.view.View;
import android.webkit.CookieManager;
import android.widget.RemoteViews;
import androidx.core.app.NotificationChannelCompat;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.content.ContextCompat;
import com.getcapacitor.CapConfig;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Date;
import java.util.List;
import java.util.Map;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * How much works and waits, on the home screen and as a notification that stays (adea#498).
 *
 * The app asks the server for two counts with the sign-in its web view holds, so a push never
 * carries them, and a sign-in that ended anywhere answers 401 and empties every surface.
 */
final class Glance {

    static final String ACTION_TICK = "dev.adea.octy.GLANCE_TICK";
    static final String ACTION_DISMISSED = "dev.adea.octy.GLANCE_DISMISSED";

    private static final String PATH = "/api/v1/account/glance";
    private static final String CHANNEL = "octy-progress";
    private static final int NOTIFICATION = 498;
    /** Counts older than this are shown as old. */
    static final long STALE_MS = DateUtils.HOUR_IN_MILLIS;
    /** A widget broadcast and a push both have to end within ten seconds. */
    private static final int TIMEOUT_MS = 4_000;
    private static final int LIMIT_BYTES = 4_096;

    // What is kept, in the app's private storage: two counts, their time and three switches.
    private static final String ACTIVE = "active";
    private static final String WORKING = "working";
    private static final String NEEDS_YOU = "needsYou";
    private static final String AT = "at";
    private static final String PROGRESS = "progress";
    private static final String DISMISSED = "dismissed";

    /** What is known now, and whether it is old: all a surface is drawn from. */
    static final class Counts {

        final boolean known;
        final boolean stale;
        final int working;
        final int needsYou;
        final long at;

        private Counts(boolean known, boolean stale, int working, int needsYou, long at) {
            this.known = known;
            this.stale = stale;
            this.working = working;
            this.needsYou = needsYou;
            this.at = at;
        }

        static Counts none() {
            return new Counts(false, false, 0, 0, 0);
        }

        static Counts of(int working, int needsYou, long at, long now) {
            // A clock set back makes a time from the future, which says nothing about now.
            return new Counts(true, at > now || now - at > STALE_MS, working, needsYou, at);
        }

        boolean some() {
            return known && working + needsYou > 0;
        }
    }

    /** What the widget draws, from the smallest size in dp that has room for it. */
    enum Size {
        LINE(110, 50, R.layout.glance_widget_line),
        WIDE_LINE(200, 50, R.layout.glance_widget_line),
        TALL(110, 110, R.layout.glance_widget_tall),
        FULL(200, 110, R.layout.glance_widget);

        final int width;
        final int height;
        final int layout;

        Size(int width, int height, int layout) {
            this.width = width;
            this.height = height;
            this.layout = layout;
        }

        static Size within(int width, int height) {
            Size fits = LINE;
            for (Size size : values()) if (width >= size.width && height >= size.height) fits = size;
            return fits;
        }
    }

    /** Raised by every sign-out, so an answer asked for before it is dropped. */
    private static int generation = 0;

    private Glance() {}

    private static SharedPreferences store(Context context) {
        return context.getSharedPreferences("octy-glance", Context.MODE_PRIVATE);
    }

    /** Someone is signed in: from here on the app may ask by itself. */
    static synchronized void activate(Context context) {
        store(context).edit().putBoolean(ACTIVE, true).apply();
    }

    static synchronized void setProgress(Context context, boolean enabled) {
        store(context).edit().putBoolean(PROGRESS, enabled).remove(DISMISSED).apply();
        draw(context);
    }

    /** The person swiped the notification away: it stays away until the work it was about ends. */
    static synchronized void dismissed(Context context) {
        store(context).edit().putBoolean(DISMISSED, true).apply();
        draw(context);
    }

    static synchronized void clear(Context context) {
        generation++;
        store(context).edit().clear().apply();
        draw(context);
    }

    /** Asks the server, then draws. It blocks, so never call it on the main thread. */
    static void refresh(Context context) {
        refresh(context, CapConfig.loadDefault(context).getServerUrl());
    }

    static void refresh(Context context, String origin) {
        int asked;
        synchronized (Glance.class) {
            if (!store(context).getBoolean(ACTIVE, false)) {
                draw(context);
                return;
            }
            asked = generation;
        }
        long at = System.currentTimeMillis();
        int[] counts = null;
        boolean signedOut = false;
        try {
            counts = read(origin);
            signedOut = counts == null;
        } catch (IOException | JSONException | RuntimeException error) {
            // No answer: what was read last stays, with its age.
        }
        synchronized (Glance.class) {
            if (asked != generation) return;
            if (signedOut) {
                clear(context);
                return;
            }
            SharedPreferences store = store(context);
            if (counts != null && at >= store.getLong(AT, 0)) {
                SharedPreferences.Editor edit = store
                    .edit()
                    .putInt(WORKING, counts[0])
                    .putInt(NEEDS_YOU, counts[1])
                    .putLong(AT, at);
                if (counts[0] + counts[1] == 0) edit.remove(DISMISSED);
                edit.apply();
            }
            draw(context);
        }
    }

    /** The two counts, or null when nobody is signed in any more. */
    private static int[] read(String origin) throws IOException, JSONException {
        CookieManager cookies = CookieManager.getInstance();
        String cookie = cookies.getCookie(origin + PATH);
        if (cookie == null || cookie.isEmpty()) return null;
        HttpURLConnection connection = (HttpURLConnection) new URL(origin + PATH).openConnection();
        try {
            // The sign-in goes to Octy's own address and is never carried anywhere else.
            connection.setInstanceFollowRedirects(false);
            connection.setConnectTimeout(TIMEOUT_MS);
            connection.setReadTimeout(TIMEOUT_MS);
            connection.setUseCaches(false);
            connection.setRequestProperty("Accept", "application/json");
            connection.setRequestProperty("Cookie", cookie);
            int status = connection.getResponseCode();
            if (status == 401 || status == 403) return null;
            if (status != 200) throw new IOException("Unexpected answer");
            for (Map.Entry<String, List<String>> header : connection.getHeaderFields().entrySet())
                if ("set-cookie".equalsIgnoreCase(header.getKey()))
                    for (String value : header.getValue()) cookies.setCookie(origin, value);
            JSONObject body = new JSONObject(text(connection.getInputStream()));
            return new int[] { count(body, WORKING), count(body, NEEDS_YOU) };
        } finally {
            connection.disconnect();
        }
    }

    private static int count(JSONObject body, String key) throws JSONException {
        int value = body.getInt(key);
        if (value < 0) throw new JSONException("Not a count");
        return value;
    }

    private static String text(InputStream stream) throws IOException {
        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        byte[] part = new byte[1024];
        try (InputStream input = stream) {
            for (int read; (read = input.read(part)) != -1; ) {
                bytes.write(part, 0, read);
                if (bytes.size() > LIMIT_BYTES) throw new IOException("Too long");
            }
        }
        return new String(bytes.toByteArray(), StandardCharsets.UTF_8);
    }

    /** Draws what is kept, without asking for anything. */
    static synchronized void draw(Context context) {
        SharedPreferences store = store(context);
        long at = store.getLong(AT, 0);
        Counts counts =
            store.getBoolean(ACTIVE, false) && at > 0
                ? Counts.of(
                      store.getInt(WORKING, 0),
                      store.getInt(NEEDS_YOU, 0),
                      at,
                      System.currentTimeMillis()
                  )
                : Counts.none();

        AppWidgetManager widgets = AppWidgetManager.getInstance(context);
        if (widgets != null)
            for (int id : widgets.getAppWidgetIds(new ComponentName(context, GlanceWidget.class)))
                widgets.updateAppWidget(id, widget(context, counts, widgets.getAppWidgetOptions(id)));

        boolean ongoing =
            counts.some() && store.getBoolean(PROGRESS, false) && !store.getBoolean(DISMISSED, false);
        if (ongoing) ongoing = notify(context, counts);
        else NotificationManagerCompat.from(context).cancel(NOTIFICATION);
        askAgainLater(context, ongoing);
    }

    /** From Android 12 the home screen picks the size itself, also while the person drags it. */
    private static RemoteViews widget(Context context, Counts counts, Bundle options) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) {
            // Held upright, a widget has its smallest width and its largest height.
            int width = options.getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH, Size.FULL.width);
            int height = options.getInt(AppWidgetManager.OPTION_APPWIDGET_MAX_HEIGHT, Size.FULL.height);
            return widget(context, counts, Size.within(width, height));
        }
        ArrayMap<SizeF, RemoteViews> sizes = new ArrayMap<>();
        for (Size size : Size.values())
            sizes.put(new SizeF(size.width, size.height), widget(context, counts, size));
        return new RemoteViews(sizes);
    }

    static RemoteViews widget(Context context, Counts counts, Size size) {
        Resources text = context.getResources();
        int layout = counts.known ? size.layout : R.layout.glance_widget_start;
        RemoteViews views = new RemoteViews(context.getPackageName(), layout);
        views.setOnClickPendingIntent(android.R.id.background, open(context, counts.known ? "tasks" : "home"));
        if (!counts.known) {
            String signedOut = text.getString(R.string.glance_signed_out);
            boolean room = size != Size.LINE;
            views.setTextViewText(R.id.glance_title, room ? signedOut : text.getString(R.string.glance_open));
            views.setContentDescription(android.R.id.background, signedOut);
            return views;
        }
        int main = counts.stale ? R.color.glance_muted : R.color.glance_text;
        int first = !counts.stale && counts.needsYou > 0 ? R.color.glance_accent : main;
        views.setTextViewText(R.id.glance_age, age(context, counts, size == Size.LINE));
        if (size.layout == R.layout.glance_widget_line) {
            views.setTextViewText(
                R.id.glance_title,
                size == Size.LINE ? shortSummary(text, counts) : shortSummaries(text, counts)
            );
            views.setViewVisibility(R.id.glance_mark, size == Size.LINE ? View.GONE : View.VISIBLE);
            color(context, views, R.id.glance_title, first);
        } else {
            views.setTextViewText(R.id.glance_needs_you, figure(text, counts.needsYou));
            views.setTextViewText(R.id.glance_working, figure(text, counts.working));
            color(context, views, R.id.glance_needs_you, first);
            color(context, views, R.id.glance_working, main);
        }
        views.setContentDescription(
            android.R.id.background,
            summary(text, counts) + ". " + age(context, counts, false)
        );
        return views;
    }

    /** The home screen resolves the color itself where it can, so it follows light and dark. */
    private static void color(Context context, RemoteViews views, int view, int color) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) views.setColor(view, "setTextColor", color);
        else views.setTextColor(view, context.getColor(color));
    }

    /** False when the person does not allow Octy to notify. */
    private static boolean notify(Context context, Counts counts) {
        NotificationManagerCompat manager = NotificationManagerCompat.from(context);
        boolean allowed =
            Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU ||
            ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) ==
                PackageManager.PERMISSION_GRANTED;
        if (!allowed || !manager.areNotificationsEnabled()) return false;
        manager.createNotificationChannel(
            new NotificationChannelCompat.Builder(CHANNEL, NotificationManagerCompat.IMPORTANCE_LOW)
                .setName(context.getString(R.string.glance_progress))
                .setShowBadge(false)
                .build()
        );
        manager.notify(NOTIFICATION, notification(context, counts));
        return true;
    }

    static Notification notification(Context context, Counts counts) {
        Resources text = context.getResources();
        PendingIntent dismissed = broadcast(
            context,
            new Intent(context, GlanceWidget.class).setAction(ACTION_DISMISSED)
        );
        NotificationCompat.Builder notification = new NotificationCompat.Builder(context, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_octy)
            .setColor(context.getColor(R.color.glance_accent))
            .setContentTitle(summary(text, counts))
            .setContentText(age(context, counts, false))
            .setCategory(NotificationCompat.CATEGORY_PROGRESS)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setContentIntent(open(context, "tasks"))
            .setDeleteIntent(dismissed)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setLocalOnly(true)
            .setShowWhen(false)
            // Android 16 keeps it in the status bar and on the lock screen, where the person lets it.
            .setRequestPromotedOngoing(!counts.stale)
            .setShortCriticalText(figure(text, counts.needsYou > 0 ? counts.needsYou : counts.working));
        // Nobody knows how far a task is, so the bar only says that one runs, while that is known.
        if (counts.working > 0 && !counts.stale) notification.setProgress(0, 0, true);
        // Before Android 14 a notification that stays cannot be swiped away.
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE)
            notification.addAction(0, text.getString(R.string.glance_hide), dismissed);
        return notification.build();
    }

    private static String summary(Resources text, Counts counts) {
        if (!counts.some()) return text.getString(R.string.glance_none);
        String works = text.getQuantityString(R.plurals.glance_working, counts.working, counts.working);
        if (counts.needsYou == 0) return works;
        String waits = text.getQuantityString(R.plurals.glance_needs_you, counts.needsYou, counts.needsYou);
        return counts.working == 0 ? waits : text.getString(R.string.glance_both, waits, works);
    }

    /** What waits on the person comes before what runs by itself. */
    private static String shortSummary(Resources text, Counts counts) {
        if (!counts.some()) return text.getString(R.string.glance_none_short);
        return counts.needsYou > 0 ? shortWaits(text, counts) : shortWorks(text, counts);
    }

    /** "1 needs you, 2 working" */
    private static String shortSummaries(Resources text, Counts counts) {
        return counts.needsYou > 0 && counts.working > 0
            ? text.getString(R.string.glance_both, shortWaits(text, counts), shortWorks(text, counts))
            : summary(text, counts);
    }

    private static String shortWaits(Resources text, Counts counts) {
        return text.getQuantityString(
            R.plurals.glance_needs_you_short,
            counts.needsYou,
            figure(text, counts.needsYou)
        );
    }

    private static String shortWorks(Resources text, Counts counts) {
        return text.getString(R.string.glance_working_short, figure(text, counts.working));
    }

    /** A count with room for two digits. */
    private static String figure(Resources text, int count) {
        return count > 99 ? text.getString(R.string.glance_many) : String.valueOf(count);
    }

    private static String age(Context context, Counts counts, boolean small) {
        String time = DateUtils.isToday(counts.at)
            ? DateFormat.getTimeFormat(context).format(new Date(counts.at))
            : DateUtils.formatDateTime(
                  context,
                  counts.at,
                  DateUtils.FORMAT_SHOW_DATE | DateUtils.FORMAT_ABBREV_MONTH
              );
        if (!counts.stale) return context.getString(R.string.glance_as_of, time);
        return context.getString(small ? R.string.glance_stale_short : R.string.glance_stale, time);
    }

    /** Opens one of Octy's own pages, by the link the web client already checks. */
    private static PendingIntent open(Context context, String page) {
        Uri link = Uri.parse(context.getString(R.string.octy_scheme) + "://" + page);
        Intent intent = new Intent(Intent.ACTION_VIEW, link, context, MainActivity.class)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        return PendingIntent.getActivity(
            context,
            0,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
    }

    private static PendingIntent broadcast(Context context, Intent intent) {
        return PendingIntent.getBroadcast(
            context,
            0,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
    }

    /**
     * A notification that stays has no update period of its own, so while it is up the app asks again
     * about every half hour. The alarm never wakes the phone.
     */
    private static void askAgainLater(Context context, boolean ongoing) {
        AlarmManager alarms = context.getSystemService(AlarmManager.class);
        PendingIntent tick = broadcast(context, new Intent(context, GlanceWidget.class).setAction(ACTION_TICK));
        if (!ongoing) alarms.cancel(tick);
        else alarms.set(
            AlarmManager.ELAPSED_REALTIME,
            SystemClock.elapsedRealtime() + AlarmManager.INTERVAL_HALF_HOUR,
            tick
        );
    }
}
