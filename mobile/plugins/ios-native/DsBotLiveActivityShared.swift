import ActivityKit
import Foundation

/// Shared ActivityKit model compiled into both the DS Bot app target and the DSBotLiveActivity widget extension.
@available(iOS 16.2, *)
public struct DsBotLiveAttributes: ActivityAttributes {
  public struct ContentState: Codable, Hashable {
    /// "running" | "waiting" | "done" | "failed"
    public var kind: String
    /// Bot or group chat name.
    public var title: String
    /// Current step, prompt, or result detail line.
    public var text: String
    /// Safe lock-screen fallback shown when previews are disabled or redacted.
    public var publicText: String
    /// Compact status pill label (<= 12 chars).
    public var chip: String
    /// Extra concurrent active or waiting items (0 when single).
    public var badgeCount: Int
    /// Epoch milliseconds when the active turn started.
    public var sinceMs: Double?
    /// Epoch milliseconds when a finished turn ended (freezes elapsed timer).
    public var untilMs: Double?
    /// Semantic accent hex color (e.g. "#4D6BFE").
    public var accentHex: String
    /// Optional bot character id, "room", or "inbox".
    public var character: String
    /// Whether detailed preview text may be shown when unlocked.
    public var preview: Bool
    /// Deep link opened on tap (e.g. "dsbot://open?kind=bot&id=...").
    public var deepLink: String
    /// Transition identifier for deduplication and dismissed-episode tracking.
    public var eventId: String
    /// Localized fallback shown when a running activity becomes stale after background suspension.
    public var staleLabel: String

    public init(
      kind: String,
      title: String,
      text: String,
      publicText: String,
      chip: String,
      badgeCount: Int = 0,
      sinceMs: Double? = nil,
      untilMs: Double? = nil,
      accentHex: String = "#4D6BFE",
      character: String = "",
      preview: Bool = true,
      deepLink: String = "dsbot://open?kind=needs",
      eventId: String = "",
      staleLabel: String = "Paused"
    ) {
      self.kind = kind
      self.title = title
      self.text = text
      self.publicText = publicText
      self.chip = chip
      self.badgeCount = badgeCount
      self.sinceMs = sinceMs
      self.untilMs = untilMs
      self.accentHex = accentHex
      self.character = character
      self.preview = preview
      self.deepLink = deepLink
      self.eventId = eventId
      self.staleLabel = staleLabel
    }

    // Separate running vs waiting so waiting cards never turn into dim paused UI after 150s.
    public var isRunning: Bool { kind == "running" }
    public var isWaiting: Bool { kind == "waiting" }
    public var isEnding: Bool { kind == "done" || kind == "failed" }
    public var isActiveEpisode: Bool { isRunning || isWaiting }

    public var sinceDate: Date? {
      guard let ms = sinceMs, ms > 0 else { return nil }
      return Date(timeIntervalSince1970: ms / 1000.0)
    }

    public var untilDate: Date? {
      guard let ms = untilMs, ms > 0 else { return nil }
      return Date(timeIntervalSince1970: ms / 1000.0)
    }

    public var deepLinkURL: URL? {
      if deepLink.hasPrefix("dsbot://"), let url = URL(string: deepLink) {
        return url
      }
      return URL(string: "dsbot://open?kind=needs")
    }

    public func resolvedDetail(isStale: Bool, privacyRedacted: Bool) -> String {
      if isStale && isRunning {
        return staleLabel.isEmpty ? "Paused" : staleLabel
      }
      if privacyRedacted || !preview {
        return publicText.isEmpty ? chip : publicText
      }
      return text.isEmpty ? publicText : text
    }
  }

  public init() {}
}
