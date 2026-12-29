import ActivityKit
import Foundation
import WebKit
import WidgetKit

/// Keeps the widget and the Live Activity current (adea#498).
///
/// The app asks the server for two counts with the sign-in its web view holds, so a push never
/// carries them, and a sign-in that ended anywhere answers 401 and empties every surface.
@MainActor
enum Glance {
    private static let path = "/api/v1/account/glance"
    private static let activeKey = "octy.glance.active"
    private static let progressKey = "octy.glance.progress"
    /// Set while a Live Activity this app started should be on screen.
    private static let shownKey = "octy.glance.shown"
    /// The person ended the Live Activity: it stays away until the work it was about ends.
    private static let dismissedKey = "octy.glance.dismissed"

    /// Raised by every sign-out, so an answer asked for before it is dropped.
    private static var generation = 0

    private enum Answer {
        case counts(GlanceCounts)
        case signedOut
        /// No network, no server or no readable sign-in: what was read last stays, with its age.
        case none
    }

    /// Someone is signed in: from here on the app may ask by itself.
    static func activate() {
        UserDefaults.standard.set(true, forKey: activeKey)
    }

    static func setProgress(_ enabled: Bool) async {
        let defaults = UserDefaults.standard
        defaults.set(enabled, forKey: progressKey)
        defaults.removeObject(forKey: dismissedKey)
        await showProgress()
    }

    static func clear() async {
        generation += 1
        for key in [activeKey, progressKey, shownKey, dismissedKey] {
            UserDefaults.standard.removeObject(forKey: key)
        }
        GlanceStore.counts = nil
        WidgetCenter.shared.reloadAllTimelines()
        await showProgress()
    }

    /// Asks the server, then draws. True when it learned something.
    @discardableResult
    static func refresh() async -> Bool {
        guard UserDefaults.standard.bool(forKey: activeKey) else { return false }
        let asked = generation
        let at = Date()
        let answer = await read(at: at)
        guard asked == generation else { return false }
        switch answer {
        case .signedOut:
            await clear()
            return true
        case .none:
            await showProgress()
            return false
        case .counts(let counts):
            if let last = GlanceStore.counts, last.at > at, last.at <= Date() { return false }
            GlanceStore.counts = counts
            if counts.working + counts.needsYou == 0 {
                UserDefaults.standard.removeObject(forKey: dismissedKey)
            }
            WidgetCenter.shared.reloadAllTimelines()
            await showProgress()
            return true
        }
    }

    private static func read(at: Date) async -> Answer {
        guard let origin = origin(), let url = URL(string: path, relativeTo: origin)?.absoluteURL,
            let host = url.host
        else { return .none }
        let cookies = await WKWebsiteDataStore.default().httpCookieStore.allCookies().filter {
            belongs($0, to: host, secure: url.scheme == "https")
        }
        // The system may not have the web view's cookies ready while the app is in the background, so
        // finding none is not a sign-out. The page that signs out says so itself.
        guard !cookies.isEmpty else { return .none }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 8)
        request.httpShouldHandleCookies = false
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        for (name, value) in HTTPCookie.requestHeaderFields(with: cookies) {
            request.setValue(value, forHTTPHeaderField: name)
        }
        let session = URLSession(configuration: .ephemeral, delegate: StayHere(), delegateQueue: nil)
        defer { session.finishTasksAndInvalidate() }
        guard let (data, response) = try? await session.data(for: request),
            let status = (response as? HTTPURLResponse)?.statusCode
        else { return .none }
        if status == 401 || status == 403 { return .signedOut }
        guard status == 200, let body = try? JSONDecoder().decode(Body.self, from: data),
            body.working >= 0, body.needsYou >= 0
        else { return .none }
        return .counts(GlanceCounts(working: body.working, needsYou: body.needsYou, at: at))
    }

    private struct Body: Decodable {
        let working: Int
        let needsYou: Int
    }

    /// The one address the app opens, from the config the web view uses.
    private static func origin() -> URL? {
        struct Config: Decodable {
            struct Server: Decodable { let url: String }
            let server: Server
        }
        guard let file = Bundle.main.url(forResource: "capacitor.config", withExtension: "json"),
            let data = try? Data(contentsOf: file),
            let config = try? JSONDecoder().decode(Config.self, from: data)
        else { return nil }
        return URL(string: config.server.url)
    }

    private static func belongs(_ cookie: HTTPCookie, to host: String, secure: Bool) -> Bool {
        if cookie.isSecure && !secure { return false }
        if let expires = cookie.expiresDate, expires <= Date() { return false }
        guard path.hasPrefix(cookie.path) else { return false }
        return cookie.domain.hasPrefix(".")
            ? host == cookie.domain.dropFirst() || host.hasSuffix(cookie.domain)
            : host == cookie.domain
    }

    /// Starts, updates or ends the Live Activity. iOS lets it start only while Octy is open; a push
    /// that wakes the app can update it and end it.
    private static func showProgress() async {
        guard #available(iOS 16.2, *) else { return }
        let defaults = UserDefaults.standard
        let running = Activity<GlanceAttributes>.activities.filter {
            $0.activityState == .active || $0.activityState == .stale
        }
        if defaults.bool(forKey: shownKey), running.isEmpty {
            defaults.removeObject(forKey: shownKey)
            defaults.set(true, forKey: dismissedKey)
        }
        guard defaults.bool(forKey: progressKey), let counts = GlanceStore.counts,
            counts.working + counts.needsYou > 0
        else {
            defaults.removeObject(forKey: shownKey)
            defaults.removeObject(forKey: dismissedKey)
            for activity in Activity<GlanceAttributes>.activities {
                await activity.end(nil, dismissalPolicy: .immediate)
            }
            return
        }
        let content = ActivityContent(
            state: counts, staleDate: counts.at.addingTimeInterval(GlanceCounts.staleAfter))
        if !running.isEmpty {
            for activity in running { await activity.update(content) }
        } else if !defaults.bool(forKey: dismissedKey),
            ActivityAuthorizationInfo().areActivitiesEnabled,
            (try? Activity.request(attributes: GlanceAttributes(), content: content)) != nil
        {
            defaults.set(true, forKey: shownKey)
        }
    }
}

/// The sign-in goes to Octy's own address and is never carried anywhere else.
private final class StayHere: NSObject, URLSessionTaskDelegate {
    func urlSession(
        _ session: URLSession, task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest
    ) async -> URLRequest? {
        nil
    }
}
