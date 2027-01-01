package dev.adea.octy;

import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.webkit.WebView;
import androidx.activity.OnBackPressedCallback;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    /**
     * Android starts the app again with its old intent after a text size change or from the recent
     * apps. The link in it was already followed, so only a new launch may open one.
     */
    static Intent launchIntent(Intent launch, boolean restored) {
        boolean again = restored
            || (launch.getFlags() & Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0;
        return again && launch.getData() != null ? new Intent(launch).setData(null) : launch;
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(AppLockPlugin.class);
        registerPlugin(GlancePlugin.class);
        setIntent(launchIntent(getIntent(), savedInstanceState != null));
        super.onCreate(savedInstanceState);
        lock = new AppLock(this, getBridge().getWebView());
        getLifecycle().addObserver(lock);
        // Octy's pages answer the back button themselves. Sign-in and the offline page do not, so
        // without this the button would do nothing there. The last callback added is asked first.
        getOnBackPressedDispatcher().addCallback(
            this,
            new OnBackPressedCallback(true) {
                @Override
                public void handleOnBackPressed() {
                    if (lock.locked()) {
                        moveTaskToBack(true);
                        return;
                    }
                    WebView view = getBridge().getWebView();
                    String url = view.getUrl();
                    if (url == null || url.equals(getBridge().getErrorUrl())) {
                        moveTaskToBack(true);
                        return;
                    }
                    String path = Uri.parse(url).getPath();
                    if (path != null && path.startsWith("/auth/")) {
                        // Whatever came before sign-in only leads back to it.
                        if (view.canGoBack() && !path.equals("/auth/sign-in")) view.goBack();
                        else moveTaskToBack(true);
                        return;
                    }
                    setEnabled(false);
                    getOnBackPressedDispatcher().onBackPressed();
                    setEnabled(true);
                }
            }
        );
    }

    AppLock lock;
}
