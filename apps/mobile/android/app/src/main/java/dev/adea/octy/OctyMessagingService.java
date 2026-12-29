package dev.adea.octy;

import androidx.annotation.NonNull;
import com.capacitorjs.plugins.pushnotifications.MessagingService;
import com.google.firebase.messaging.RemoteMessage;

/** The push plugin's own service, except that a push for the counts never reaches a page. */
public class OctyMessagingService extends MessagingService {

    @Override
    public void onMessageReceived(@NonNull RemoteMessage message) {
        // It holds no count: anyone could have sent it, and all it does is ask Octy again.
        if (message.getData().containsKey("glance")) Glance.refresh(getApplicationContext());
        else super.onMessageReceived(message);
    }
}
