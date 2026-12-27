// One look for everything in the Settings window, on a page or under the input: a setting
// is a line of text with its control at the end, a hairline apart from the next one, and no
// frame around them. Every page keeps its own rows; only their cards lose the frame here, so
// the same forms stay cards in the chat's side drawer. The Usage page is not touched: its
// cards are the look other surfaces are measured against (docs/design/ui-standard.md).
const LINE = 'linear-gradient(to right,transparent 16px,var(--bt-line) 16px,var(--bt-line) calc(100% - 16px),transparent calc(100% - 16px)) 1'
const CARD = ':is(.bt-set-card,.bt-connectors-card)'
const GROUP = ':is(.bt-set-section,.bt-la-sec-head,.bt-ov-head,.bt-plg-sec-head,.bt-app-section-head,.dsb-preset-group)>h3'

/** A settings page of a plugin, which takes the whole height there is. */
export const FILLS = ':is([data-page]:not(:has(.dsb-engine-page)))'

export const SETTINGS_LOOK_CSS = `
/* Text lines up with the page's title; the line under the pointer reaches past it. */
.bt-intent ${CARD}{margin-inline:-16px;border:0;border-radius:0;background:none;box-shadow:none;overflow:visible}
.bt-intent ${CARD}>*+*,.bt-intent .bt-dsh-item>.bt-set-row+*,.bt-intent-item+.bt-intent-item{border-image:${LINE}}
.bt-intent .bt-set-row,.bt-intent ${CARD}>.bt-set-row:is(:first-child,:last-child),.bt-intent ${CARD}>:is(:first-child,:last-child)>.bt-set-row{border-radius:10px}
/* Three sizes of heading and no more: the page, a part of it, a group of rows. */
.bt-intent ${GROUP}{margin:0;padding:0;font-size:13px;line-height:18px;font-weight:500;letter-spacing:.005em;color:var(--bt-ink-2)}
.bt-intent :is(.bt-part-head,.bt-ov-head,.bt-about-ask,.bt-plg-sec-head){margin:0;padding-inline:0}
.bt-intent :is(.bt-set-section,.bt-app-section,.bt-plg-section){gap:4px;margin-top:0}
.bt-intent .bt-settings-scroll{gap:28px}
.bt-intent .bt-set-part{gap:24px}
.bt-intent .bt-set-part>.bt-part-head:first-child{margin-bottom:-12px}
.bt-intent .bt-set-part+.bt-set-part{margin-top:16px;padding-top:0;border-top:0}
/* A page is as tall as what it holds, so the window can be too. A plugin's own page may
   count on the height it is given instead (a list that scrolls by itself), so it gets it. */
.bt-intent .bt-dsh-section:not(${FILLS}){flex:none}
.bt-live-page .bt-dsh-section${FILLS}{height:min(560px,60vh)}
.bt-intent .bt-about-hero{padding:4px 0;border:0;background:none;box-shadow:none}
.bt-intent :is(.bt-plugins-page,.bt-apps){gap:24px}
/* The form for a new Bot: its looks in two lines instead of a screen of them. */
.bt-intent :is(.bt-create-looks,.bt-create-section,.bt-create-more){padding:0;border:0;border-radius:0;background:none}
.bt-intent .bt-create-more{padding-top:4px;border-top:1px solid var(--bt-line);overflow:visible}
.bt-intent .bt-create-more-toggle{width:calc(100% + 24px);margin-inline:-12px;padding:12px;border-radius:10px}
.bt-intent .bt-create-more-body{padding:12px 0 0;border-top:0}
.bt-intent .bt-create-looks .bt-shapes{grid-template-columns:repeat(auto-fill,minmax(80px,1fr))}
.bt-intent .bt-create-looks .bt-colors{grid-template-columns:repeat(auto-fit,minmax(40px,1fr))}
.bt-intent .bt-pv-row-name{font-size:13px;line-height:18px}
/* Apps and plugins: a list in two columns, each a name and what can be done with it. */
.bt-intent :is(.bt-app,.bt-plg-tile){border:0;background:none;box-shadow:none}
.bt-intent :is(.bt-app,.bt-plg-tile):hover{background:var(--bt-hover)}
.bt-intent :is(.bt-app-grid,.bt-plg-grid){gap:2px 20px;margin-inline:-12px}
.bt-intent .bt-plg-stage{margin-inline:-12px;border:0;background:none;box-shadow:none;overflow:visible}
.bt-intent .bt-plg-stage-body{padding:10px 12px;border-radius:12px;transition:background-color .12s ease}
.bt-intent .bt-plg-stage-body:hover{background:var(--bt-hover)}
.bt-intent .bt-plg-stage-alert{margin-inline:12px}
.bt-intent .bt-plg-detail-hero{margin-inline:0;padding:2px 0}
.bt-intent .bt-plg-detail-hero>*+*{border-top:0}
.bt-intent .bt-app-only .bt-connector-actions>.bt-soft-sm{min-width:72px;height:28px;padding:0 14px;font-size:13px}
.bt-intent .bt-plg-list{margin-inline:-12px;border:0;border-radius:0;background:none;box-shadow:none;overflow:visible}
.bt-intent .bt-plg-list>.bt-plg-tile{padding:10px 12px;border-radius:12px}
.bt-intent .bt-plg-list>.bt-plg-tile+.bt-plg-tile{border-top:0}
`
