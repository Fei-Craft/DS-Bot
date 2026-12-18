import ActivityKit
import SwiftUI
import WidgetKit

/// Dynamic Island and Lock Screen Live Activity presentation for DS Bot.
@available(iOS 16.2, *)
struct DsBotLiveActivityWidget: Widget {
  var body: some WidgetConfiguration {
    ActivityConfiguration(for: DsBotLiveAttributes.self) { context in
      DsBotLockScreenView(state: context.state, isStale: context.isStale)
        .widgetURL(context.state.deepLinkURL)
        .activityBackgroundTint(DsBotTone.lockScreenBackground)
        .activitySystemActionForegroundColor(DsBotTone.accent(for: context.state, dark: true))
    } dynamicIsland: { context in
      let state = context.state
      let stale = context.isStale
      let accent = DsBotTone.accent(for: state, dark: true)

      return DynamicIsland {
        DynamicIslandExpandedRegion(.leading) {
          DsBotMarkBadge(accent: accent, size: 40)
            .padding(.leading, 4)
            .padding(.top, 2)
        }
        DynamicIslandExpandedRegion(.trailing) {
          VStack(alignment: .trailing, spacing: 4) {
            DsBotElapsedView(state: state, isStale: stale, dark: true, fontSize: 16, compact: false)
            if state.badgeCount > 0 {
              Text("+\(state.badgeCount)")
                .font(.system(size: 11, weight: .semibold, design: .rounded))
                .monospacedDigit()
                .foregroundStyle(Color.white.opacity(0.9))
                .padding(.horizontal, 6)
                .padding(.vertical, 2)
                .background(Capsule().fill(accent.opacity(0.28)))
            }
          }
          .padding(.trailing, 4)
          .padding(.top, 4)
        }
        DynamicIslandExpandedRegion(.center) {
          DsBotExpandedCenterView(state: state, isStale: stale)
        }
        DynamicIslandExpandedRegion(.bottom) {
          DsBotExpandedBottomView(state: state, isStale: stale, accent: accent)
        }
      } compactLeading: {
        DsBotMarkBadge(accent: accent, size: 22)
      } compactTrailing: {
        DsBotCompactTrailingView(state: state, isStale: stale, accent: accent)
      } minimal: {
        DsBotMinimalView(state: state, accent: accent)
      }
      .widgetURL(state.deepLinkURL)
      .keylineTint(accent)
    }
  }
}

// MARK: - DS Bot Original Vector Mark (matches ic_dsbot_notification.xml)

private struct DsBotMarkShape: Shape {
  private static let outlinePoints: [(CGFloat, CGFloat)] = [
    (65.3, 20.9), (70.4, 21.0), (75.2, 21.9), (80.0, 23.6), (84.3, 25.9),
    (88.1, 29.0), (91.1, 32.4), (93.4, 36.2), (95.0, 40.5), (95.9, 44.8),
    (95.9, 49.6), (95.1, 54.4), (93.7, 58.7), (91.4, 63.0), (88.2, 67.3),
    (84.8, 70.6), (80.5, 73.7), (73.3, 77.2), (65.7, 78.9), (58.5, 79.0),
    (48.9, 77.4), (45.6, 76.4), (42.7, 74.7), (33.9, 65.8), (27.9, 61.1),
    (24.6, 60.6), (16.9, 61.7), (12.1, 61.6), (7.4, 60.4), (5.5, 59.2),
    (4.5, 58.2), (4.0, 56.7), (4.4, 55.3), (5.5, 54.0), (7.4, 52.7),
    (12.1, 51.2), (19.8, 50.6), (20.9, 50.1), (21.6, 49.1), (21.6, 47.7),
    (18.8, 40.5), (17.6, 35.2), (17.5, 30.9), (17.9, 29.5), (18.8, 28.3),
    (20.7, 28.1), (22.7, 29.1), (24.9, 31.4), (27.1, 34.8), (30.3, 42.4),
    (32.2, 52.1), (32.7, 52.0), (33.8, 44.8), (35.6, 40.0), (38.8, 34.8),
    (42.7, 30.5), (47.6, 26.6), (53.2, 23.7), (59.0, 21.8),
  ]

  func path(in rect: CGRect) -> Path {
    let side = min(rect.width, rect.height)
    let scale = side / 100.0
    let dx = rect.midX - (side / 2.0)
    let dy = rect.midY - (side / 2.0)
    func pt(_ x: CGFloat, _ y: CGFloat) -> CGPoint {
      CGPoint(x: dx + x * scale, y: dy + y * scale)
    }

    var path = Path()
    if let first = Self.outlinePoints.first {
      path.move(to: pt(first.0, first.1))
      for point in Self.outlinePoints.dropFirst() {
        path.addLine(to: pt(point.0, point.1))
      }
      path.closeSubpath()
    }
    path.addEllipse(in: CGRect(x: dx + 69.5 * scale, y: dy + 34.3 * scale, width: 8.4 * scale, height: 8.4 * scale))
    path.addEllipse(in: CGRect(x: dx + 81.5 * scale, y: dy + 31.0 * scale, width: 7.0 * scale, height: 7.0 * scale))
    return path
  }
}

private struct DsBotMarkBadge: View {
  let accent: Color
  let size: CGFloat

  var body: some View {
    ZStack {
      Circle()
        .fill(accent)
      Circle()
        .strokeBorder(Color.white.opacity(0.22), lineWidth: max(0.75, size * 0.04))
      DsBotMarkShape()
        .fill(Color.white, style: FillStyle(eoFill: true))
        .padding(size * 0.16)
    }
    .frame(width: size, height: size)
    .accessibilityHidden(true)
  }
}

// MARK: - Tone & Symbols

@available(iOS 16.2, *)
private enum DsBotTone {
  static let lockScreenBackground = Color(red: 0.09, green: 0.10, blue: 0.14).opacity(0.92)

  static func accent(for state: DsBotLiveAttributes.ContentState, dark: Bool) -> Color {
    if let parsed = parseHex(state.accentHex) {
      return parsed
    }
    switch state.kind {
    case "waiting":
      return dark ? Color(red: 0.95, green: 0.67, blue: 0.22) : Color(red: 0.78, green: 0.49, blue: 0.07)
    case "done":
      return dark ? Color(red: 0.18, green: 0.76, blue: 0.49) : Color(red: 0.13, green: 0.63, blue: 0.42)
    case "failed":
      return dark ? Color(red: 0.94, green: 0.38, blue: 0.38) : Color(red: 0.85, green: 0.28, blue: 0.28)
    default:
      return dark ? Color(red: 0.37, green: 0.48, blue: 1.00) : Color(red: 0.30, green: 0.42, blue: 0.99)
    }
  }

  static func symbol(for state: DsBotLiveAttributes.ContentState) -> String {
    switch state.kind {
    case "waiting": return "hand.raised.fill"
    case "done": return "checkmark.circle.fill"
    case "failed": return "exclamationmark.triangle.fill"
    default: return "bolt.fill"
    }
  }

  private static func parseHex(_ raw: String) -> Color? {
    var hex = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    if hex.hasPrefix("#") { hex.removeFirst() }
    guard hex.count == 6 || hex.count == 8, let value = UInt64(hex, radix: 16) else { return nil }
    let r, g, b: Double
    if hex.count == 8 {
      r = Double((value >> 16) & 0xFF) / 255.0
      g = Double((value >> 8) & 0xFF) / 255.0
      b = Double(value & 0xFF) / 255.0
    } else {
      r = Double((value >> 16) & 0xFF) / 255.0
      g = Double((value >> 8) & 0xFF) / 255.0
      b = Double(value & 0xFF) / 255.0
    }
    return Color(red: r, green: g, blue: b)
  }
}

// MARK: - Subviews

@available(iOS 16.2, *)
private struct DsBotElapsedView: View {
  let state: DsBotLiveAttributes.ContentState
  let isStale: Bool
  let dark: Bool
  let fontSize: CGFloat
  let compact: Bool

  var body: some View {
    let color = DsBotTone.accent(for: state, dark: dark)
    Group {
      if isStale && state.isRunning {
        Image(systemName: "pause.fill")
          .font(.system(size: fontSize * 0.78, weight: .semibold))
          .accessibilityLabel(state.staleLabel)
      } else if let since = state.sinceDate, let until = state.untilDate, since < until {
        Text(timerInterval: since...until, pauseTime: until, countsDown: false, showsHours: !compact)
      } else if let since = state.sinceDate, state.isRunning, since < Date.distantFuture {
        Text(timerInterval: since...Date.distantFuture, countsDown: false, showsHours: !compact)
      } else {
        Image(systemName: DsBotTone.symbol(for: state))
          .font(.system(size: fontSize * 0.88, weight: .semibold))
      }
    }
    .font(.system(size: fontSize, weight: .semibold, design: .rounded))
    .monospacedDigit()
    .multilineTextAlignment(.trailing)
    .foregroundStyle(color)
    .opacity(isStale && state.isRunning ? 0.55 : 1.0)
    .lineLimit(1)
  }
}

@available(iOS 16.2, *)
private struct DsBotCompactTrailingView: View {
  let state: DsBotLiveAttributes.ContentState
  let isStale: Bool
  let accent: Color

  var body: some View {
    if isStale && state.isRunning {
      Image(systemName: "pause.fill")
        .font(.system(size: 12, weight: .semibold))
        .foregroundStyle(Color.white.opacity(0.55))
        .accessibilityLabel(state.staleLabel)
    } else if state.isWaiting {
      Text(state.chip.isEmpty ? "Action" : state.chip)
        .font(.system(size: 12, weight: .semibold))
        .foregroundStyle(accent)
        .lineLimit(1)
        .minimumScaleFactor(0.75)
        .frame(maxWidth: 68, alignment: .trailing)
    } else if state.isRunning, let since = state.sinceDate, since < Date.distantFuture {
      Text(timerInterval: since...Date.distantFuture, countsDown: false)
        .font(.system(size: 12, weight: .semibold, design: .rounded))
        .monospacedDigit()
        .multilineTextAlignment(.trailing)
        .foregroundStyle(accent)
        .lineLimit(1)
        .minimumScaleFactor(0.8)
        .frame(minWidth: 34, idealWidth: 46, maxWidth: 64, alignment: .trailing)
    } else {
      Image(systemName: DsBotTone.symbol(for: state))
        .font(.system(size: 13, weight: .semibold))
        .foregroundStyle(accent)
        .accessibilityLabel(state.chip)
    }
  }
}

@available(iOS 16.2, *)
private struct DsBotMinimalView: View {
  let state: DsBotLiveAttributes.ContentState
  let accent: Color

  var body: some View {
    DsBotMarkBadge(accent: accent, size: 20)
      .overlay(alignment: .topTrailing) {
        if state.isWaiting || state.kind == "failed" || state.badgeCount > 0 {
          Circle()
            .fill(state.kind == "failed" ? Color.red : (state.isWaiting ? Color.orange : Color.white))
            .frame(width: 6, height: 6)
            .offset(x: 1, y: -1)
        }
      }
      .accessibilityLabel(state.chip)
  }
}

@available(iOS 16.2, *)
private struct DsBotPrivacyText: View {
  let sensitive: String
  let fallback: String
  let allowPreview: Bool

  var body: some View {
    if allowPreview {
      Inner(sensitive: sensitive, fallback: fallback)
        .privacySensitive()
    } else {
      Text(fallback)
    }
  }

  private struct Inner: View {
    let sensitive: String
    let fallback: String
    @Environment(\.redactionReasons) private var reasons

    var body: some View {
      if reasons.contains(.privacy) {
        Text(fallback).unredacted()
      } else {
        Text(sensitive)
      }
    }
  }
}

@available(iOS 16.2, *)
private struct DsBotExpandedCenterView: View {
  let state: DsBotLiveAttributes.ContentState
  let isStale: Bool

  var body: some View {
    let title = state.title.isEmpty ? "DS Bot" : state.title
    let detail = state.resolvedDetail(isStale: isStale, privacyRedacted: false)
    let safeDetail = state.resolvedDetail(isStale: isStale, privacyRedacted: true)
    VStack(alignment: .leading, spacing: 3) {
      DsBotPrivacyText(sensitive: title, fallback: "DS Bot", allowPreview: state.preview)
        .font(.system(size: 15, weight: .semibold))
        .foregroundStyle(Color.white)
        .lineLimit(1)
      DsBotPrivacyText(sensitive: detail, fallback: safeDetail, allowPreview: state.preview)
        .font(.system(size: 13, weight: .regular))
        .foregroundStyle(Color.white.opacity(0.74))
        .lineLimit(2)
    }
    .frame(maxWidth: .infinity, alignment: .leading)
  }
}

@available(iOS 16.2, *)
private struct DsBotExpandedBottomView: View {
  let state: DsBotLiveAttributes.ContentState
  let isStale: Bool
  let accent: Color

  var body: some View {
    let label = isStale && state.isRunning ? state.staleLabel : state.chip
    if !label.isEmpty {
      HStack(spacing: 6) {
        HStack(spacing: 4) {
          Image(systemName: isStale && state.isRunning ? "pause.fill" : DsBotTone.symbol(for: state))
            .font(.system(size: 10, weight: .semibold))
          Text(label)
            .font(.system(size: 11, weight: .semibold))
            .lineLimit(1)
        }
        .foregroundStyle(accent)
        .padding(.horizontal, 9)
        .padding(.vertical, 3.5)
        .background(Capsule().fill(accent.opacity(0.18)))

        Spacer(minLength: 0)
      }
      .padding(.horizontal, 4)
      .padding(.top, 2)
    }
  }
}

@available(iOS 16.2, *)
private struct DsBotLockScreenView: View {
  let state: DsBotLiveAttributes.ContentState
  let isStale: Bool

  var body: some View {
    let accent = DsBotTone.accent(for: state, dark: true)
    let heading = state.title.isEmpty ? "DS Bot" : state.title
    let detail = state.resolvedDetail(isStale: isStale, privacyRedacted: false)
    let safeDetail = state.resolvedDetail(isStale: isStale, privacyRedacted: true)

    HStack(alignment: .center, spacing: 12) {
      DsBotMarkBadge(accent: accent, size: 42)
      VStack(alignment: .leading, spacing: 3) {
        HStack(spacing: 6) {
          DsBotPrivacyText(sensitive: heading, fallback: "DS Bot", allowPreview: state.preview)
            .font(.system(size: 15, weight: .semibold))
            .foregroundStyle(Color.white)
            .lineLimit(1)
          if state.badgeCount > 0 {
            Text("+\(state.badgeCount)")
              .font(.system(size: 11, weight: .semibold, design: .rounded))
              .monospacedDigit()
              .foregroundStyle(Color.white.opacity(0.88))
              .padding(.horizontal, 5)
              .padding(.vertical, 1)
              .background(Capsule().fill(accent.opacity(0.28)))
              .privacySensitive()
          }
        }
        DsBotPrivacyText(sensitive: detail, fallback: safeDetail, allowPreview: state.preview)
          .font(.system(size: 13))
          .foregroundStyle(Color.white.opacity(0.76))
          .lineLimit(2)
      }
      .frame(maxWidth: .infinity, alignment: .leading)

      VStack(alignment: .trailing, spacing: 5) {
        DsBotElapsedView(state: state, isStale: isStale, dark: true, fontSize: 16, compact: false)
        if isStale && state.isRunning {
          HStack(spacing: 4) {
            Image(systemName: "pause.fill")
              .font(.system(size: 9, weight: .semibold))
            if !state.chip.isEmpty {
              Text(state.chip)
                .font(.system(size: 11, weight: .semibold))
                .lineLimit(1)
            }
          }
          .foregroundStyle(accent)
          .padding(.horizontal, 7)
          .padding(.vertical, 2)
          .background(Capsule().fill(accent.opacity(0.20)))
        } else if !state.chip.isEmpty {
          Text(state.chip)
            .font(.system(size: 11, weight: .semibold))
            .foregroundStyle(accent)
            .lineLimit(1)
            .padding(.horizontal, 7)
            .padding(.vertical, 2)
            .background(Capsule().fill(accent.opacity(0.20)))
        }
      }
    }
    .padding(.horizontal, 16)
    .padding(.vertical, 14)
  }
}
