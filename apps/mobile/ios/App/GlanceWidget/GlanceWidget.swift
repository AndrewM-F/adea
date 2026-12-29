import ActivityKit
import SwiftUI
import WidgetKit

@main
struct OctyWidgets: WidgetBundle {
    var body: some Widget {
        GlanceWidget()
        GlanceLiveActivity()
    }
}

struct GlanceEntry: TimelineEntry {
    let date: Date
    let counts: GlanceCounts?
}

struct GlanceProvider: TimelineProvider {
    func placeholder(in context: Context) -> GlanceEntry {
        GlanceEntry(date: .now, counts: GlanceCounts(working: 2, needsYou: 1, at: .now))
    }

    func getSnapshot(in context: Context, completion: @escaping (GlanceEntry) -> Void) {
        completion(
            context.isPreview
                ? placeholder(in: context) : GlanceEntry(date: .now, counts: GlanceStore.counts))
    }

    /// The app reloads this when it learned something. The later entries are the same counts, drawn as
    /// old, and then with their day.
    func getTimeline(in context: Context, completion: @escaping (Timeline<GlanceEntry>) -> Void) {
        let now = Date.now
        let counts = GlanceStore.counts
        var dates = [now]
        if let counts {
            let midnight = Calendar.current.startOfDay(for: now.addingTimeInterval(24 * 60 * 60))
            dates += [counts.at.addingTimeInterval(GlanceCounts.staleAfter + 1), midnight]
                .filter { $0 > now }
                .sorted()
        }
        completion(
            Timeline(entries: dates.map { GlanceEntry(date: $0, counts: counts) }, policy: .never))
    }
}

struct GlanceWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "octy.glance", provider: GlanceProvider()) { entry in
            GlanceWidgetView(entry: entry)
        }
        .configurationDisplayName("Tasks")
        .description("Tasks that work and tasks that need you")
        .supportedFamilies([.systemSmall, .systemMedium, .accessoryRectangular])
    }
}

private struct GlanceWidgetView: View {
    @Environment(\.widgetFamily) private var family
    let entry: GlanceEntry

    var body: some View {
        content
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
            .widgetURL(octyLink(entry.counts == nil ? "home" : "tasks"))
            .modifier(WidgetBackground())
    }

    @ViewBuilder private var content: some View {
        if let counts = entry.counts {
            let stale = counts.isStale(at: entry.date)
            if family == .accessoryRectangular {
                VStack(alignment: .leading, spacing: 2) {
                    Text(counts.summary).font(.headline).minimumScaleFactor(0.7)
                    Text(counts.age(at: entry.date)).font(.caption)
                }
                .opacity(stale ? 0.7 : 1)
            } else {
                VStack(alignment: .leading, spacing: 6) {
                    HStack(alignment: .top, spacing: 12) {
                        Count(
                            value: counts.needsYou, label: "Needs you",
                            color: stale ? .secondary : counts.needsYou > 0 ? .octy : .primary)
                        Count(value: counts.working, label: "Working", color: stale ? .secondary : .primary)
                    }
                    Text(counts.age(at: entry.date))
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                        .minimumScaleFactor(0.8)
                }
                .accessibilityElement(children: .ignore)
                .accessibilityLabel("\(counts.summary). \(counts.age(at: entry.date))")
            }
        } else {
            Text("Open Octy to see your tasks").font(.footnote).foregroundStyle(.secondary)
        }
    }
}

private struct Count: View {
    let value: Int
    let label: String
    let color: Color

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(value, format: .number).font(.title.weight(.semibold)).foregroundStyle(color)
            Text(label).font(.caption).lineLimit(1).minimumScaleFactor(0.7)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// iOS 17 draws the background itself, and leaves it out on the lock screen.
private struct WidgetBackground: ViewModifier {
    func body(content: Content) -> some View {
        if #available(iOS 17.0, *) {
            content.containerBackground(.background, for: .widget)
        } else {
            content.padding()
        }
    }
}

struct GlanceLiveActivity: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: GlanceAttributes.self) { context in
            VStack(alignment: .leading, spacing: 2) {
                Text(context.state.summary).font(.headline)
                Text(context.age).font(.subheadline).foregroundStyle(.secondary)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding()
            .widgetURL(octyLink("tasks"))
        } dynamicIsland: { context in
            DynamicIsland {
                DynamicIslandExpandedRegion(.center) {
                    Text(context.state.summary).font(.headline)
                }
                DynamicIslandExpandedRegion(.bottom) {
                    Text(context.age).font(.subheadline).foregroundStyle(.secondary)
                }
            } compactLeading: {
                Image(systemName: context.state.symbol).foregroundStyle(Color.octy)
            } compactTrailing: {
                Text(context.state.first, format: .number)
            } minimal: {
                Text(context.state.first, format: .number).foregroundStyle(Color.octy)
            }
            .widgetURL(octyLink("tasks"))
        }
    }
}

extension ActivityViewContext<GlanceAttributes> {
    /// The system draws this again once the counts are old, so `isStale` answers for that moment.
    fileprivate var age: String {
        if #available(iOS 16.2, *), isStale {
            return state.age(at: state.at.addingTimeInterval(GlanceCounts.staleAfter + 1))
        }
        return state.age(at: state.at)
    }
}

extension GlanceCounts {
    /// What waits on the person comes before what runs by itself.
    fileprivate var first: Int { needsYou > 0 ? needsYou : working }
    fileprivate var symbol: String { needsYou > 0 ? "hand.raised.fill" : "ellipsis" }
}

extension Color {
    fileprivate static let octy = Color(
        uiColor: UIColor { traits in
            traits.userInterfaceStyle == .dark
                ? UIColor(red: 0.77, green: 0.63, blue: 0.94, alpha: 1)
                : UIColor(red: 0.47, green: 0.28, blue: 0.71, alpha: 1)
        })
}
