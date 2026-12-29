import ActivityKit
import Foundation

/// How much works and waits, as the app read it last (adea#498). Two numbers and their time: nothing
/// here names a task, so nothing a lock screen shows does either.
struct GlanceCounts: Codable, Hashable {
    var working: Int
    var needsYou: Int
    var at: Date

    /// Counts older than this are shown as old.
    static let staleAfter: TimeInterval = 60 * 60

    /// A clock set back makes a time from the future, which says nothing about now.
    func isStale(at now: Date) -> Bool {
        at > now || now.timeIntervalSince(at) > Self.staleAfter
    }

    /// "1 task needs you, 2 tasks working"
    var summary: String {
        let waits = needsYou == 1 ? "1 task needs you" : "\(needsYou) tasks need you"
        let works = working == 1 ? "1 task working" : "\(working) tasks working"
        if needsYou == 0 { return works }
        return working == 0 ? waits : "\(waits), \(works)"
    }

    /// "As of 2:41 PM", or the day when that was not today.
    func age(at now: Date) -> String {
        let time = Calendar.current.isDate(at, inSameDayAs: now)
            ? at.formatted(date: .omitted, time: .shortened)
            : at.formatted(date: .abbreviated, time: .omitted)
        return isStale(at: now) ? "Not updated since \(time)" : "As of \(time)"
    }
}

/// The counts, where the app writes them and the widget reads them. The widget has no sign-in of its
/// own and asks the server for nothing.
enum GlanceStore {
    private static let key = "counts"

    private static var defaults: UserDefaults? {
        (Bundle.main.object(forInfoDictionaryKey: "OctyAppGroup") as? String)
            .flatMap(UserDefaults.init(suiteName:))
    }

    static var counts: GlanceCounts? {
        get {
            defaults?.data(forKey: key).flatMap { try? JSONDecoder().decode(GlanceCounts.self, from: $0) }
        }
        set {
            guard let newValue, let data = try? JSONEncoder().encode(newValue) else {
                defaults?.removeObject(forKey: key)
                return
            }
            defaults?.set(data, forKey: key)
        }
    }
}

/// The Live Activity: one for all of the person's work, so it carries no fixed detail.
@available(iOS 16.1, *)
struct GlanceAttributes: ActivityAttributes {
    typealias ContentState = GlanceCounts
}

/// Octy's own link to a page, which the web client checks before it opens it.
func octyLink(_ page: String) -> URL? {
    (Bundle.main.object(forInfoDictionaryKey: "OctyScheme") as? String)
        .flatMap { URL(string: "\($0)://\(page)") }
}
