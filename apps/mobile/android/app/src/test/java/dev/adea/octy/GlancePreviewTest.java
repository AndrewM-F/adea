package dev.adea.octy;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import android.app.Notification;
import android.content.Context;
import android.content.res.Configuration;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.os.Build;
import android.os.SystemClock;
import android.text.Layout;
import android.view.View;
import android.view.ViewGroup;
import android.widget.FrameLayout;
import android.widget.RemoteViews;
import android.widget.TextView;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Base64;
import java.util.Calendar;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.junit.After;
import org.junit.AfterClass;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.annotation.Config;

/**
 * Draws the widget and the notification that stays from sample counts, without a phone, a sign-in or
 * a server, and checks that nothing in them is cut off. The pictures are in `app/build/previews`;
 * `index.html` there shows them all.
 */
@RunWith(AndroidJUnit4.class)
@Config(qualifiers = "w411dp-h891dp-xhdpi")
public class GlancePreviewTest {

    private static final long HOUR = 60 * 60 * 1000;

    /** 12:48 PM is about as wide as a time gets, and the pictures stay the same from run to run. */
    private static final long NOW = noon();

    private final Context app = InstrumentationRegistry.getInstrumentation().getTargetContext();
    /** What was cut off, all of it, so one run says everything there is to fix. */
    private final List<String> faults = new ArrayList<>();

    private static long noon() {
        Calendar time = Calendar.getInstance();
        time.clear();
        time.set(2026, Calendar.DECEMBER, 30, 12, 48);
        return time.getTimeInMillis();
    }

    @Before
    public void stopTheClock() {
        SystemClock.setCurrentTimeMillis(NOW);
    }

    @After
    public void nothingWasCutOff() {
        if (!faults.isEmpty()) fail(String.join("\n", faults));
    }

    @AfterClass
    public static void showThemAll() throws IOException {
        StringBuilder page = new StringBuilder(
            "<!doctype html><meta charset=utf-8><title>Octy on Android</title><style>" +
                "body{font:12px sans-serif;background:#8a8794;display:flex;flex-wrap:wrap;gap:16px}" +
                "figure{margin:0}img{zoom:.5;display:block}</style>\n"
        );
        File[] pictures = folder().listFiles((folder, name) -> name.endsWith(".png"));
        Arrays.sort(pictures);
        for (File picture : pictures)
            page.append("<figure><img src=\"data:image/png;base64,")
                .append(Base64.getEncoder().encodeToString(Files.readAllBytes(picture.toPath())))
                .append("\"><figcaption>").append(picture.getName()).append("</figcaption></figure>\n");
        Files.write(folder().toPath().resolve("index.html"), page.toString().getBytes(StandardCharsets.UTF_8));
    }

    /** Every state a surface can be in. */
    private static Map<String, Glance.Counts> samples() {
        Map<String, Glance.Counts> samples = new LinkedHashMap<>();
        samples.put("needs-you", Glance.Counts.of(2, 1, NOW, NOW));
        samples.put("working", Glance.Counts.of(1, 0, NOW, NOW));
        samples.put("waiting", Glance.Counts.of(0, 3, NOW, NOW));
        samples.put("quiet", Glance.Counts.of(0, 0, NOW, NOW));
        samples.put("many", Glance.Counts.of(120, 100, NOW, NOW));
        samples.put("old", Glance.Counts.of(2, 1, NOW - 26 * HOUR, NOW));
        samples.put("signed-out", Glance.Counts.none());
        return samples;
    }

    @Test
    public void everyWidgetSizeShowsEveryStateWhole() throws IOException {
        for (boolean dark : new boolean[] { false, true })
            for (Map.Entry<String, Glance.Counts> sample : samples().entrySet())
                for (Glance.Size size : Glance.Size.values()) widget(dark, 1f, sample, size);
    }

    /** Android's largest text without a special setting. */
    @Test
    public void largerTextStillFits() throws IOException {
        for (Map.Entry<String, Glance.Counts> sample : samples().entrySet())
            for (Glance.Size size : Glance.Size.values()) widget(false, 1.3f, sample, size);
    }

    /** The home screen draws the layout itself before Android 12, with the size the app picked. */
    @Test
    @Config(sdk = 30, qualifiers = "w411dp-h891dp-xhdpi")
    public void olderAndroidDrawsTheSame() throws IOException {
        for (Glance.Size size : Glance.Size.values()) {
            assertEquals(size, Glance.Size.within(size.width + 9, size.height + 9));
            widget(false, 1f, samples().entrySet().iterator().next(), size);
        }
        assertEquals(Glance.Size.LINE, Glance.Size.within(60, 30));
    }

    /** Opened, with its bar and its button. The shade around it is the phone's own and is not drawn. */
    @Test
    public void theNotificationShowsEveryState() throws IOException {
        for (boolean dark : new boolean[] { false, true }) {
            // The system reads its own colors from the phone's setting, not from the app's.
            RuntimeEnvironment.setQualifiers(dark ? "+night" : "+notnight");
            for (Map.Entry<String, Glance.Counts> sample : samples().entrySet()) {
                if (!sample.getValue().some()) continue;
                Context context = context(dark, 1f);
                Notification.Builder builder = Notification.Builder.recoverBuilder(
                    context,
                    Glance.notification(context, sample.getValue())
                );
                RemoteViews views = builder.createBigContentView();
                if (views == null) views = builder.createContentView();
                View drawn = lay(context, views, 380, 0);
                drawn.setBackgroundColor(dark ? 0xFF1D1B20 : 0xFFFFFFFF);
                save(drawn, name("notification", dark, 1f, sample.getKey()));
            }
        }
    }

    private void widget(boolean dark, float text, Map.Entry<String, Glance.Counts> sample, Glance.Size size)
        throws IOException {
        Context context = context(dark, text);
        String name = name("widget-" + size.name().toLowerCase().replace('_', '-'), dark, text, sample.getKey());
        View drawn = lay(context, Glance.widget(context, sample.getValue(), size), size.width, size.height);
        save(drawn, name);
        whole(name, drawn);
    }

    private Context context(boolean dark, float text) {
        Configuration configuration = new Configuration(app.getResources().getConfiguration());
        configuration.fontScale = text;
        configuration.uiMode =
            (configuration.uiMode & ~Configuration.UI_MODE_NIGHT_MASK) |
            (dark ? Configuration.UI_MODE_NIGHT_YES : Configuration.UI_MODE_NIGHT_NO);
        Context context = app.createConfigurationContext(configuration);
        context.setTheme(android.R.style.Theme_DeviceDefault_DayNight);
        return context;
    }

    /** Lays the surface out as the system does; a height of 0 is as high as it wants to be. */
    private static View lay(Context context, RemoteViews views, int width, int height) {
        float density = context.getResources().getDisplayMetrics().density;
        FrameLayout parent = new FrameLayout(context);
        View view = views.apply(context, parent);
        parent.addView(view);
        parent.measure(
            View.MeasureSpec.makeMeasureSpec(Math.round(width * density), View.MeasureSpec.EXACTLY),
            height == 0
                ? View.MeasureSpec.makeMeasureSpec(0, View.MeasureSpec.UNSPECIFIED)
                : View.MeasureSpec.makeMeasureSpec(Math.round(height * density), View.MeasureSpec.EXACTLY)
        );
        parent.layout(0, 0, parent.getMeasuredWidth(), parent.getMeasuredHeight());
        return parent;
    }

    /** No text is shortened, and none runs out of what holds it. */
    private void whole(String name, View view) {
        if (view.getVisibility() != View.VISIBLE) return;
        if (view instanceof TextView) {
            Layout lines = ((TextView) view).getLayout();
            String text = name + ": " + ((TextView) view).getText();
            for (int line = 0; line < lines.getLineCount(); line++)
                if (lines.getEllipsisCount(line) > 0) faults.add(text + " is shortened");
            if (lines.getHeight() > view.getHeight()) faults.add(text + " is cut off");
        }
        for (View up = view; up.getParent() instanceof View; up = (View) up.getParent())
            if (up.getTop() < 0 || up.getBottom() > ((View) up.getParent()).getHeight())
                faults.add(name + ": " + up.getClass().getSimpleName() + " runs out of its place");
        if (view instanceof ViewGroup)
            for (int child = 0; child < ((ViewGroup) view).getChildCount(); child++)
                whole(name, ((ViewGroup) view).getChildAt(child));
    }

    private static String name(String surface, boolean dark, float text, String sample) {
        return surface + "_" + sample + (dark ? "_dark" : "") + (text > 1 ? "_large-text" : "");
    }

    private static void save(View view, String name) throws IOException {
        Bitmap picture = Bitmap.createBitmap(view.getWidth(), view.getHeight(), Bitmap.Config.ARGB_8888);
        view.draw(new Canvas(picture));
        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        assertTrue(picture.compress(Bitmap.CompressFormat.PNG, 100, bytes));
        String file = name + (Build.VERSION.SDK_INT < 31 ? "_android-" + Build.VERSION.SDK_INT : "") + ".png";
        Files.write(folder().toPath().resolve(file), bytes.toByteArray());
    }

    private static File folder() {
        File folder = new File(System.getProperty("octy.previews", "build/previews"));
        assertTrue(folder.isDirectory() || folder.mkdirs());
        return folder;
    }
}
