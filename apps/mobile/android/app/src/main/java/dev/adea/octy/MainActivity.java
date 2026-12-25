package dev.adea.octy;

import android.net.Uri;
import android.os.Bundle;
import android.webkit.WebView;
import androidx.activity.OnBackPressedCallback;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        // Octy's pages answer the back button themselves. Sign-in and the offline page do not, so
        // without this the button would do nothing there. The last callback added is asked first.
        getOnBackPressedDispatcher().addCallback(
            this,
            new OnBackPressedCallback(true) {
                @Override
                public void handleOnBackPressed() {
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
}
