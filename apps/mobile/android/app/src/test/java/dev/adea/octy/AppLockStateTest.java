package dev.adea.octy;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;
import static org.robolectric.Shadows.shadowOf;

import android.app.KeyguardManager;
import android.content.Context;
import android.content.pm.PackageInfo;
import android.view.View;
import android.webkit.ServiceWorkerClient;
import android.webkit.ServiceWorkerController;
import android.webkit.ServiceWorkerWebSettings;
import android.widget.FrameLayout;
import androidx.fragment.app.testing.EmptyFragmentActivity;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.function.Consumer;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.Robolectric;
import org.robolectric.android.controller.ActivityController;
import org.robolectric.annotation.Config;
import org.robolectric.annotation.Implementation;
import org.robolectric.annotation.Implements;
import org.robolectric.shadows.ShadowSystemClock;
import org.robolectric.shadows.ShadowWebView;

/**
 * When the app's lock closes and opens, with the phone's own question answered by the test.
 * AppLockTest asks the real one, on an emulator.
 */
@RunWith(AndroidJUnit4.class)
@Config(shadows = AppLockStateTest.ShadowServiceWorkers.class)
public class AppLockStateTest {

    /** Capacitor asks for this when the app starts, and Robolectric has no web view to answer. */
    @Implements(ServiceWorkerController.class)
    public static class ShadowServiceWorkers {

        @Implementation
        protected static ServiceWorkerController getInstance() {
            return new ServiceWorkerController() {
                @Override
                public ServiceWorkerWebSettings getServiceWorkerWebSettings() {
                    return null;
                }

                @Override
                public void setServiceWorkerClient(ServiceWorkerClient client) {}
            };
        }
    }

    private final Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
    private final List<Consumer<Boolean>> questions = new ArrayList<>();
    private ActivityController<?> controller;
    private AppLock lock;
    private View page;

    @Before
    public void setUp() {
        screenLock(true);
        AppLock.reset(context, false);
    }

    @After
    public void tearDown() {
        if (controller != null) controller.close();
        AppLock.reset(context, false);
        screenLock(false);
    }

    @Test
    public void staysOpenUntilItIsTurnedOn() {
        open();
        assertOpen();
        assertEquals(0, questions.size());
    }

    @Test
    public void startsLockedAndOpensOnceThePhoneSaysSo() {
        AppLock.reset(context, true);
        open();
        assertLocked();
        assertEquals(1, questions.size());
        answer(true);
        assertOpen();
    }

    @Test
    public void staysLockedAfterACancelUntilUnlockIsPressed() {
        AppLock.reset(context, true);
        open();
        answer(false);
        assertLocked();
        controller.pause().resume();
        assertEquals("It does not ask again by itself", 0, questions.size());
        controller.get().getWindow().getDecorView().findViewById(R.id.app_lock_open).performClick();
        answer(true);
        assertOpen();
    }

    @Test
    public void locksAgainOnlyAfterAMinuteAway() {
        AppLock.reset(context, true);
        open();
        answer(true);
        leaveFor(Duration.ofSeconds(59));
        assertOpen();
        leaveFor(Duration.ofSeconds(60));
        assertLocked();
        answer(true);
        assertOpen();
    }

    @Test
    public void changesOnlyOnceThePersonConfirms() {
        open();
        List<Boolean> results = new ArrayList<>();
        lock.setEnabled(true, results::add);
        answer(false);
        assertFalse(AppLock.enabled(context));
        lock.setEnabled(true, results::add);
        answer(true);
        assertTrue(AppLock.enabled(context));
        assertOpen();
        lock.setEnabled(false, results::add);
        answer(false);
        assertTrue("A cancel does not turn it off", AppLock.enabled(context));
        lock.setEnabled(false, results::add);
        answer(true);
        assertFalse(AppLock.enabled(context));
        assertEquals(List.of(false, true, true, false), results);
    }

    @Test
    public void turnsOffWithThePhonesScreenLock() {
        AppLock.reset(context, true);
        screenLock(false);
        open();
        assertOpen();
        assertFalse(AppLock.enabled(context));
    }

    /** The whole app: Octy's own page is what the lock covers. */
    @Test
    public void coversOctyWhenTheAppStarts() {
        AppLock.reset(context, true);
        MainActivity app = openOcty();
        assertLocked();
        app.getOnBackPressedDispatcher().onBackPressed();
        assertLocked();
    }

    @Test
    public void leavesOctyOpenWhenTheLockIsOff() {
        openOcty();
        assertOpen();
    }

    private MainActivity openOcty() {
        PackageInfo webView = new PackageInfo();
        webView.packageName = "com.google.android.webview";
        webView.versionName = "150.0.0.0";
        ShadowWebView.setCurrentWebViewPackage(webView);
        var app = Robolectric.buildActivity(MainActivity.class).setup();
        controller = app;
        lock = app.get().lock;
        page = app.get().getBridge().getWebView();
        return app.get();
    }

    private void screenLock(boolean set) {
        shadowOf(context.getSystemService(KeyguardManager.class)).setIsDeviceSecure(set);
    }

    private void open() {
        var empty = Robolectric.buildActivity(EmptyFragmentActivity.class).create();
        controller = empty;
        page = new View(empty.get());
        empty.get().setContentView(page, new FrameLayout.LayoutParams(-1, -1));
        lock = new AppLock(empty.get(), page, questions::add);
        empty.get().getLifecycle().addObserver(lock);
        empty.start().resume().visible();
    }

    private void leaveFor(Duration away) {
        controller.pause().stop();
        ShadowSystemClock.advanceBy(away);
        controller.restart().resume();
    }

    private void answer(boolean confirmed) {
        assertEquals("The phone asks once", 1, questions.size());
        questions.remove(0).accept(confirmed);
    }

    private void assertLocked() {
        assertTrue(lock.locked());
        assertEquals(View.INVISIBLE, page.getVisibility());
    }

    private void assertOpen() {
        assertFalse(lock.locked());
        assertEquals(View.VISIBLE, page.getVisibility());
    }
}
