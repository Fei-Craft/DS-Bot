// The Side Apps' look: the Canvas and Reader views, the shared source and diff, and the
// chat card. Colors come from the theme tokens; corners and springs from the shared sets.
import { SPRING_POP, SPRING_SHAPE, SPRING_TAP, spring } from './motion.js'

export const SIDE_APP_CSS = `
.bt-sapp{min-height:0;flex:1;display:flex;flex-direction:column;min-width:0}
.bt-sapp-bar{display:flex;align-items:center;flex-wrap:wrap;gap:4px;flex:none;min-height:38px;padding:4px 6px;box-sizing:border-box;border-bottom:.5px solid var(--bt-line);min-width:0}
.bt-sapp-bar>.bt-icon-btn{flex:none}
.bt-sapp-end{margin-left:auto;flex:none}
.bt-sapp-live+.bt-sapp-end{margin-left:0}
.bt-sapp-end[data-copied]{color:var(--bt-green)}
.bt-sapp-seg{flex:none}
.bt-sapp-bar .bt-sapp-seg button{min-height:26px;height:26px;padding:0 6px;font-size:12px;line-height:26px;display:inline-flex;align-items:center;justify-content:center;gap:4px;white-space:nowrap}
.bt-sapp-count{min-width:16px;height:16px;padding:0 4px;border-radius:999px;background:var(--bt-accent);color:var(--bt-accent-ink);font-size:10px;line-height:16px;font-variant-numeric:tabular-nums;text-align:center}
.bt-sapp-devices{display:inline-flex;gap:1px;margin-left:auto;flex:none}
.bt-sapp-devices+.bt-sapp-live{margin-left:0}
.bt-sapp-device{height:26px;padding:0 5px;border:0;border-radius:6px;background:none;color:var(--bt-ink-2);font:inherit;font-size:11px;cursor:pointer}
.bt-sapp-device:hover{background:var(--bt-hover)}
.bt-sapp-device[aria-pressed=true]{background:var(--bt-active);color:var(--bt-ink)}
.bt-sapp-live{display:inline-flex;align-items:center;gap:4px;height:26px;padding:0 6px;border:.5px solid var(--bt-line-2);border-radius:999px;background:none;color:var(--bt-ink-2);font:inherit;font-size:11px;cursor:pointer;flex:none}
.bt-sapp-live:hover{background:var(--bt-hover)}
.bt-sapp-live-dot{width:6px;height:6px;border-radius:999px;background:var(--bt-ink-3)}
.bt-sapp-live[aria-pressed=true] .bt-sapp-live-dot{background:var(--bt-green)}
.bt-sapp-bar>.bt-sapp-seg:first-child{margin-left:0}
.bt-sapp-status{display:flex;align-items:center;gap:8px;flex:none;height:24px;padding:0 12px;font-size:11px;line-height:16px;color:var(--bt-ink-3);min-width:0;border-bottom:.5px solid var(--bt-line)}
.bt-sapp-status-path{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;direction:rtl;text-align:left}
.bt-sapp-status-note{flex:none;font-variant-numeric:tabular-nums}
.bt-sapp-status[data-status=missing] .bt-sapp-status-note,.bt-sapp-status[data-status=error] .bt-sapp-status-note{color:var(--bt-danger)}
.bt-sapp-retry{flex:none;border:0;background:none;color:var(--bt-accent);font:inherit;font-size:11px;cursor:pointer;padding:0}
.bt-sapp-body{position:relative;flex:1;min-height:0;display:flex;flex-direction:column;overflow:hidden}
.bt-sapp-stage{position:relative;flex:1;min-height:0;display:flex;justify-content:center;background:var(--bt-sidebar);overflow:auto}
.bt-sapp-frame{flex:1 1 0%;width:100%;height:100%;min-width:0;min-height:0;display:block;border:0;background:Canvas;color-scheme:light;transition:opacity 140ms ease-out}
.bt-sapp-stage:not([data-fit]) .bt-sapp-frame{flex:none;max-width:100%;height:100%;border-left:.5px solid var(--bt-line-2);border-right:.5px solid var(--bt-line-2)}
.bt-sapp-frame[data-fade]{animation:bt-sapp-fade 140ms ease-out}
.bt-sapp-frame-next{position:absolute;top:0;bottom:0;height:100%;visibility:hidden;pointer-events:none}
@keyframes bt-sapp-fade{from{opacity:.55}}
.bt-sapp-empty{flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px;padding:24px;text-align:center;color:var(--bt-ink-2);font-size:13px;line-height:19px}
.bt-sapp-empty-title{font-weight:540;color:var(--bt-ink)}
.bt-sapp-empty-path{max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:var(--bt-mono,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:12px;color:var(--bt-ink-3)}
.bt-sapp-empty-note{font-size:12px;color:var(--bt-ink-3);max-width:320px}
.bt-sapp-empty .bt-soft{margin-top:6px}
.bt-sapp-source,.bt-sapp-diff{flex:1;min-height:0;display:flex;flex-direction:column;overflow:auto;background:var(--bt-main);font-family:var(--bt-mono,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:12px;line-height:19px}
.bt-sapp-note{flex:none;padding:6px 12px;color:var(--bt-ink-3);font-family:var(--bt-font);font-size:11px;border-bottom:.5px solid var(--bt-line)}
.bt-sapp-lines{min-width:max-content;padding:6px 0}
.bt-sapp-line{display:flex;align-items:flex-start;padding-right:14px}
.bt-sapp-no{flex:none;width:44px;padding-right:10px;text-align:right;color:var(--bt-ink-3);user-select:none;font-variant-numeric:tabular-nums}
.bt-sapp-mark{flex:none;width:14px;text-align:center;color:var(--bt-ink-3);user-select:none}
.bt-sapp-code{white-space:pre;color:var(--bt-ink)}
.bt-sapp-line[data-kind=add]{background:color-mix(in srgb,var(--bt-green) 13%,transparent)}
.bt-sapp-line[data-kind=add] .bt-sapp-mark{color:var(--bt-green)}
.bt-sapp-line[data-kind=del]{background:color-mix(in srgb,var(--bt-danger) 11%,transparent)}
.bt-sapp-line[data-kind=del] .bt-sapp-mark{color:var(--bt-danger)}
.bt-sapp-line[data-kind=del] .bt-sapp-code{color:var(--bt-ink-2)}
.bt-sapp-sr{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
.bt-sapp-fold{display:block;width:100%;padding:3px 12px 3px 58px;border:0;border-top:.5px solid var(--bt-line);border-bottom:.5px solid var(--bt-line);background:var(--bt-sidebar);color:var(--bt-ink-3);font:inherit;font-family:var(--bt-font);font-size:11px;text-align:left;cursor:pointer}
.bt-sapp-fold:hover{color:var(--bt-ink)}
.bt-sapp-diffbar{position:sticky;top:0;z-index:1;display:flex;align-items:center;gap:10px;flex:none;padding:6px 12px;background:var(--bt-main);border-bottom:.5px solid var(--bt-line);font-family:var(--bt-font);font-size:11px;color:var(--bt-ink-2)}
.bt-sapp-diffnote{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-sapp-diffnum{display:inline-flex;gap:6px;font-variant-numeric:tabular-nums}
.bt-sapp-add{color:var(--bt-green)}
.bt-sapp-del{color:var(--bt-danger)}
.bt-sapp-reader{flex:1;min-height:0;display:flex}
.bt-sapp-outline{flex:none;width:168px;overflow:auto;padding:12px 6px;border-right:.5px solid var(--bt-line);display:flex;flex-direction:column;gap:1px}
.bt-sapp-outline-item{border:0;border-radius:6px;background:none;padding:5px 8px;color:var(--bt-ink-2);font:inherit;font-size:12px;line-height:17px;text-align:left;cursor:pointer;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-sapp-outline-item:hover{background:var(--bt-hover)}
.bt-sapp-outline-item[data-depth="1"]{padding-left:16px}
.bt-sapp-outline-item[data-depth="2"]{padding-left:28px}
.bt-sapp-outline-item[aria-current]{color:var(--bt-accent);font-weight:500}
.bt-sapp-scroll{flex:1;min-width:0;overflow:auto;padding:20px 22px 48px;outline:none}
.bt-sapp-article{max-width:680px;margin:0 auto;font-size:14.5px;line-height:1.7;color:var(--bt-ink);overflow-wrap:anywhere}
.bt-sapp-article :is(h1,h2,h3,h4){line-height:1.35;margin:1.5em 0 .5em}
.bt-sapp-article :is(p,ul,ol,blockquote,pre,table){margin:0 0 1em}
.bt-sapp-article img{max-width:100%;height:auto;display:block;margin:0 auto;border-radius:6px}
.bt-sapp-figure{margin:0 0 1em}
.bt-sapp-figure[data-state=loading],.bt-sapp-figure[data-state=error]{color:var(--bt-ink-3,var(--bt-ink));opacity:.7;font-size:13px}
.bt-sapp-contents{flex:0 1 auto;min-width:0}
.bt-sapp-contents-btn{display:inline-flex;align-items:center;gap:6px;max-width:100%;height:26px;padding:0 8px;border:.5px solid var(--bt-line-2);border-radius:999px;background:none;color:var(--bt-ink-2);font:inherit;font-size:12px;cursor:pointer}
.bt-sapp-contents-btn:hover{background:var(--bt-hover)}
.bt-sapp-contents-label{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-sapp-menu{position:absolute;z-index:6;top:calc(100% + 4px);right:0;left:auto;max-height:min(360px,60vh);overflow:auto;min-width:200px;max-width:min(300px,100vw - 32px)}
.bt-sapp-menu button[data-depth="1"]{padding-left:22px}
.bt-sapp-menu button[data-depth="2"]{padding-left:34px}
.bt-sapp-menu button[aria-current]{color:var(--bt-accent);font-weight:500}
.bt-sapp-pill{position:fixed;z-index:var(--bt-z-float);height:28px;padding:0 12px;border:.5px solid var(--bt-line-2);border-radius:999px;background:var(--bt-main);color:var(--bt-ink);font:inherit;font-size:12px;cursor:pointer;box-shadow:0 4px 14px rgba(0,0,0,.12);animation:bt-pop-drop ${SPRING_TAP.duration}ms ${SPRING_TAP.easing}}
.bt-sapp-pill:hover{background:var(--bt-hover)}
.bt-sapp-ask{position:fixed;z-index:var(--bt-z-float);width:min(320px,calc(100vw - 16px));display:flex;flex-direction:column;gap:8px;padding:10px;border:.5px solid var(--bt-line-2);border-radius:12px;background:var(--bt-main);color:var(--bt-ink);box-shadow:0 8px 28px rgba(0,0,0,.18);animation:bt-pop-drop ${SPRING_TAP.duration}ms ${SPRING_TAP.easing}}
.bt-sapp-ask[data-leaving]{opacity:0;transition:opacity .12s ease}
.bt-sapp-ask-quote{margin:0;padding:2px 0 2px 8px;border-left:2px solid var(--bt-line-2);color:var(--bt-ink-2);font-size:12px;line-height:17px;max-height:72px;overflow:auto}
.bt-sapp-ask-input{box-sizing:border-box;width:100%;resize:none;border:1px solid var(--bt-line);border-radius:8px;background:var(--bt-card);color:var(--bt-ink);font:inherit;font-size:13px;line-height:19px;padding:6px 8px}
.bt-sapp-ask-input:focus-visible{outline:2px solid var(--bt-accent);outline-offset:-1px}
.bt-sapp-ask-actions{display:flex;justify-content:flex-end;gap:6px}
.bt-sapp-primary{background:var(--bt-accent);color:var(--bt-accent-ink)}
.bt-sapp-card{max-width:min(420px,100%);margin:6px 0 0 46px}
[data-bt-layout=flat] .bt-sapp-card{margin-left:0}
@media (max-width:640px){.bt-sapp-card{margin-left:0}}
.bt-sapp-card[data-failed] .dsb-tool-summary{color:var(--bt-danger)}
.bt-sapp-live-bar{flex-wrap:nowrap;gap:6px}
.bt-sapp-url{flex:1;min-width:0;display:flex;align-items:center;gap:4px;height:28px;padding:0 4px 0 10px;border:.5px solid var(--bt-line-2);border-radius:999px;background:var(--bt-hover)}
.bt-sapp-url:focus-within{background:var(--bt-main);border-color:var(--bt-accent)}
.bt-sapp-url-in{flex:1;min-width:0;border:0;background:none;outline:none;color:var(--bt-ink);font:inherit;font-size:12px;line-height:18px;padding:0}
.bt-sapp-url-in::placeholder{color:var(--bt-ink-3)}
.bt-sapp-url-go{flex:none;height:22px;padding:0 8px;border:0;border-radius:999px;background:var(--bt-active);color:var(--bt-ink);font:inherit;font-size:11px;font-weight:500;cursor:pointer}
.bt-sapp-url-go:hover:not(:disabled){background:var(--bt-accent);color:var(--bt-accent-ink)}
.bt-sapp-url-go:disabled{opacity:.4;cursor:default}
.bt-sapp-live-controls{min-height:34px;padding:3px 6px;gap:6px;justify-content:flex-start}
.bt-sapp-group{display:inline-flex;align-items:center;gap:1px;flex:none}
.bt-sapp-sep{width:1px;height:14px;background:var(--bt-line-2);flex:none;margin:0 2px}
.bt-sapp-zoom-group{margin-left:auto}
.bt-sapp[data-app=live-preview] .bt-sapp-status-path{direction:ltr}
.bt-sapp-live-stage{align-items:stretch}
.bt-sapp-live-stage[data-zoom]{justify-content:flex-start}
.bt-sapp-zoom-box{position:relative;flex:1 0 auto;min-width:100%;min-height:100%;display:flex;justify-content:center}
.bt-sapp-live-stage:not([data-fit]) .bt-sapp-zoom-box{flex:none;min-width:0}
.bt-sapp-live-stage[data-zoom] .bt-sapp-zoom-box{display:block;flex:none}
.bt-sapp-live-frame{color-scheme:normal}
.bt-sapp-live-stage[data-appearance=dark] .bt-sapp-live-frame{color-scheme:dark;background:var(--bt-main)}
.bt-sapp-live-stage[data-appearance=light] .bt-sapp-live-frame{color-scheme:light}
.bt-sapp-live-ico{width:40px;height:40px;border-radius:10px;background:var(--bt-hover);color:var(--bt-ink-2);display:inline-flex;align-items:center;justify-content:center;margin-bottom:4px}
.bt-sapp-empty-form{display:flex;align-items:center;gap:6px;width:100%;max-width:340px;margin-top:8px}
.bt-sapp-empty-input{flex:1;min-width:0;height:32px;padding:0 10px;border:1px solid var(--bt-line-2);border-radius:8px;background:var(--bt-card);color:var(--bt-ink);font:inherit;font-size:12px}
.bt-sapp-empty-input:focus-visible{outline:2px solid var(--bt-accent);outline-offset:-1px}
.bt-sapp-empty-form .bt-soft{margin-top:0;flex:none}
@media (hover:none){.bt-sapp-device,.bt-sapp-live{height:34px}.bt-sapp-bar{height:52px}}
@media (prefers-reduced-motion:reduce){.bt-sapp-frame,.bt-sapp-frame[data-fade],.bt-sapp-pill,.bt-sapp-ask{animation:none;transition:none}}

/* Thread Map Side App */
.bt-cmap{background:var(--bt-main);color:var(--bt-ink);min-height:0;overflow:hidden}
.bt-cmap-bar{padding:6px 10px;gap:6px;row-gap:4px}
.bt-cmap-bar-end{margin-left:auto;display:inline-flex;align-items:center;gap:4px;flex:none}
.bt-cmap-scope{height:26px;padding:0 8px;border:.5px solid var(--bt-line-2);border-radius:999px;background:none;color:var(--bt-ink-2);font:inherit;font-size:11px;font-weight:500;cursor:pointer;white-space:nowrap;flex:none;transition:background-color .12s ease,color .12s ease,border-color .12s ease}
.bt-cmap-scope:hover{background:var(--bt-hover);color:var(--bt-ink)}
.bt-cmap-scope[aria-pressed=true]{background:var(--bt-accent-soft);border-color:color-mix(in srgb,var(--bt-accent) 32%,transparent);color:var(--bt-accent)}
.bt-cmap-scope:focus-visible,.bt-cmap-ai-btn:focus-visible,.bt-cmap-origin:focus-visible,.bt-cmap-detour:focus-visible,.bt-cmap-bchip:focus-visible,.bt-cmap-row-hit:focus-visible,.bt-cmap-expand-btn:focus-visible,.bt-cmap-tag-btn:focus-visible,.bt-cmap-foot:focus-visible,.bt-cmap-add-btn:focus-visible,.bt-cmap-act:focus-visible,.bt-cmap-clear-btn:focus-visible{outline:2px solid var(--bt-accent);outline-offset:-1px}
.bt-cmap-ai-btn{display:inline-flex;align-items:center;gap:5px;height:28px;padding:0 10px;border:.5px solid var(--bt-line-2);border-radius:999px;background:var(--bt-card);color:var(--bt-ink);font:inherit;font-size:12px;font-weight:500;cursor:pointer;white-space:nowrap;transition:background-color .12s ease,border-color .12s ease,color .12s ease,${spring(SPRING_TAP, 'scale')}}
.bt-cmap-ai-btn:hover{background:var(--bt-hover)}
.bt-cmap-ai-btn:active{scale:.96}
.bt-cmap-ai-btn.is-accent{background:var(--bt-accent-soft);border-color:color-mix(in srgb,var(--bt-accent) 28%,transparent);color:var(--bt-accent)}
.bt-cmap-ai-btn.is-accent:hover{background:color-mix(in srgb,var(--bt-accent) 18%,transparent)}
.bt-cmap-ai-btn.is-busy{color:var(--bt-ink-2)}
.bt-cmap-ai-badge{min-width:16px;height:16px;padding:0 4px;border-radius:999px;background:var(--bt-accent);color:var(--bt-accent-ink);font-size:10px;line-height:16px;text-align:center;font-variant-numeric:tabular-nums}
.bt-cmap-spin{width:11px;height:11px;border-radius:50%;corner-shape:round;border:1.5px solid var(--bt-line-2);border-top-color:var(--bt-accent);box-sizing:border-box;animation:bt-cmap-spin .85s linear infinite}
@keyframes bt-cmap-spin{to{transform:rotate(360deg)}}
.bt-cmap-status{min-height:26px;height:auto;padding:4px 12px}
.bt-cmap-status-msg{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-cmap-status[data-status=error] .bt-cmap-status-msg{color:var(--bt-danger);white-space:normal}

/* Lane colors resolved strictly from theme tokens */
.bt-cmap-lane-0{--bt-lane:var(--bt-accent)}
.bt-cmap-lane-1{--bt-lane:var(--bt-warn)}
.bt-cmap-lane-2{--bt-lane:var(--bt-green)}

/* Pinned origin problem anchor */
.bt-cmap-origin-wrap{flex:none;padding:10px 12px 8px;display:flex;flex-direction:column;gap:6px;border-bottom:.5px solid var(--bt-line);background:var(--bt-main)}
.bt-cmap-origin{position:relative;display:flex;flex-direction:column;gap:3px;width:100%;padding:9px 11px 9px 15px;border:1px solid var(--bt-line);border-radius:10px;background:color-mix(in srgb,var(--bt-card) 82%,var(--bt-sidebar));color:var(--bt-ink);font:inherit;text-align:left;cursor:pointer;box-sizing:border-box;overflow:hidden;transition:background-color .12s ease,border-color .12s ease,${spring(SPRING_TAP, 'scale')}}
.bt-cmap-origin::before{content:"";position:absolute;left:4px;top:9px;bottom:9px;width:2.5px;border-radius:999px;background:var(--bt-accent)}
.bt-cmap-origin:hover{background:var(--bt-hover);border-color:var(--bt-line-2)}
.bt-cmap-origin:active{scale:.992}
.bt-cmap-origin:hover .bt-cmap-jump-ico,.bt-cmap-origin:focus-visible .bt-cmap-jump-ico{opacity:1;transform:translateX(0)}
.bt-cmap-origin-top{display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0}
.bt-cmap-origin-label{display:inline-flex;align-items:center;gap:5px;font-size:11px;line-height:16px;font-weight:500;color:var(--bt-accent)}
.bt-cmap-origin-label svg{flex:none;width:13px;height:13px}
.bt-cmap-origin-title{font-size:13px;line-height:19px;font-weight:600;color:var(--bt-ink);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}
.bt-cmap-origin-sum{font-size:12px;line-height:17px;color:var(--bt-ink-2);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}

/* Active detour alert strip */
.bt-cmap-detour{display:flex;align-items:center;gap:6px;width:100%;min-height:28px;padding:4px 9px;border:0;border-radius:8px;background:color-mix(in srgb,var(--bt-lane) 11%,transparent);color:var(--bt-ink);font:inherit;font-size:12px;line-height:16px;text-align:left;cursor:pointer;box-sizing:border-box;transition:background-color .12s ease}
.bt-cmap-detour:hover{background:color-mix(in srgb,var(--bt-lane) 18%,transparent)}
.bt-cmap-detour-dot{flex:none;width:6px;height:6px;border-radius:50%;corner-shape:round;background:var(--bt-lane)}
.bt-cmap-detour-text{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--bt-ink-2);font-weight:500}
.bt-cmap-detour-go{flex:none;display:inline-flex;color:var(--bt-lane)}

/* Branch legend chips */
.bt-cmap-legend{display:flex;align-items:center;gap:4px;overflow-x:auto;scrollbar-width:none;padding:1px 0}
.bt-cmap-legend::-webkit-scrollbar{display:none}
.bt-cmap-bchip{display:inline-flex;align-items:center;gap:5px;flex:none;max-width:168px;height:24px;padding:0 8px;border:.5px solid var(--bt-line);border-radius:999px;background:transparent;color:var(--bt-ink-2);font:inherit;font-size:11px;line-height:16px;font-weight:500;cursor:pointer;transition:background-color .12s ease,border-color .12s ease,color .12s ease}
.bt-cmap-bchip:hover,.bt-cmap-bchip.is-hover{background:color-mix(in srgb,var(--bt-lane) 12%,transparent);border-color:color-mix(in srgb,var(--bt-lane) 35%,transparent);color:var(--bt-ink)}
.bt-cmap-bchip-dot{flex:none;width:6px;height:6px;border-radius:50%;corner-shape:round;background:var(--bt-lane)}
.bt-cmap-bchip[data-status=open] .bt-cmap-bchip-dot{background:transparent;border:1.5px solid var(--bt-lane);box-sizing:border-box}
.bt-cmap-bchip-label{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-cmap-bchip-mark{flex:none;display:inline-flex;color:var(--bt-green)}
.bt-cmap-bchip-mark svg{width:10px;height:10px}

/* Scrollable flowchart + precision SVG Bézier rail */
.bt-cmap-scroll{flex:1;min-height:0;overflow-y:auto;overflow-x:hidden;padding:8px 10px 20px;box-sizing:border-box}
.bt-cmap-flow{position:relative;min-height:48px;--bt-cmap-rail-w:28px}
.bt-cmap-rail{position:absolute;left:0;top:0;pointer-events:none;overflow:visible}
.bt-cmap-edge{fill:none;stroke-linecap:round;stroke-linejoin:round;transition:opacity .15s ease,stroke-width .15s ease}
.bt-cmap-edge-main{stroke:color-mix(in srgb,var(--bt-ink) 20%,transparent);stroke-width:1.75}
.bt-cmap-edge-main.is-lit{stroke:var(--bt-accent);stroke-width:2}
.bt-cmap-edge-fork,.bt-cmap-edge-branch{stroke:color-mix(in srgb,var(--bt-lane) 72%,transparent);stroke-width:1.75}
.bt-cmap-edge-merge{stroke:color-mix(in srgb,var(--bt-lane) 68%,transparent);stroke-width:1.75}
.bt-cmap-edge.is-lit:not(.bt-cmap-edge-main){stroke:var(--bt-lane);stroke-width:2.1}
.bt-cmap-edge.is-dim,.bt-cmap-stub.is-dim,.bt-cmap-pt.is-dim{opacity:.24}
.bt-cmap-stub{stroke:color-mix(in srgb,var(--bt-lane) 65%,transparent);stroke-width:1.5;stroke-dasharray:2.5 3;stroke-linecap:round;transition:opacity .15s ease}

.bt-cmap-pt{transition:opacity .15s ease}
.bt-cmap-pt-halo{fill:var(--bt-accent-soft)}
.bt-cmap-pt-fill{fill:var(--bt-lane);stroke:var(--bt-main);stroke-width:1.8}
.bt-cmap-pt-core{fill:var(--bt-main)}
.bt-cmap-pt-merge-outer{fill:var(--bt-main);stroke:var(--bt-green);stroke-width:1.9}
.bt-cmap-pt-merge-inner{fill:var(--bt-green)}
.bt-cmap-pt-open{fill:var(--bt-main);stroke:var(--bt-lane);stroke-width:1.9}
.bt-cmap-pt-ring{fill:none;stroke:color-mix(in srgb,var(--bt-lane) 34%,transparent);stroke-width:2}

/* Editorial borderless timeline rows */
.bt-cmap-list{display:flex;flex-direction:column;gap:2px;padding-left:var(--bt-cmap-rail-w,28px);min-width:0}
.bt-cmap-row{position:relative;border-radius:8px;transition:background-color .12s ease,opacity .15s ease;min-width:0}
.bt-cmap-row:hover{background:var(--bt-hover)}
.bt-cmap-row.is-now{background:color-mix(in srgb,var(--bt-accent) 7%,transparent)}
.bt-cmap-row.is-selected{background:var(--bt-accent-soft)}
.bt-cmap-row.is-side:hover{background:color-mix(in srgb,var(--bt-lane) 8%,transparent)}
.bt-cmap-row.is-dim{opacity:.42}
.bt-cmap-row-main{display:flex;align-items:flex-start;min-width:0}
.bt-cmap-row-hit{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px;padding:7px 4px 7px 8px;border:0;border-radius:8px;background:none;color:inherit;font:inherit;text-align:left;cursor:pointer}
.bt-cmap-row-head{position:relative;display:flex;align-items:baseline;gap:6px;min-width:0}
.bt-cmap-dot-anchor{position:absolute;left:0;top:9px;width:1px;height:1px;pointer-events:none}
.bt-cmap-row-title{flex:1;min-width:0;font-size:13px;line-height:18px;font-weight:500;color:var(--bt-ink);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}
.bt-cmap-row.is-side .bt-cmap-row-title{color:color-mix(in srgb,var(--bt-ink) 92%,var(--bt-lane))}
.bt-cmap-row-sum{font-size:12px;line-height:17px;color:var(--bt-ink-2);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}
.bt-cmap-turn{flex:none;display:inline-flex;align-items:center;gap:2px;font-size:11px;line-height:16px;color:var(--bt-ink-3);font-variant-numeric:tabular-nums;white-space:nowrap;transition:color .12s ease}
.bt-cmap-row:hover .bt-cmap-turn,.bt-cmap-row.is-selected .bt-cmap-turn,.bt-cmap-origin:hover .bt-cmap-turn{color:var(--bt-accent)}
.bt-cmap-jump-ico{display:inline-flex;opacity:0;transform:translateX(-3px);transition:opacity .12s ease,${spring(SPRING_SHAPE, 'transform')}}
.bt-cmap-row:hover .bt-cmap-jump-ico,.bt-cmap-row:focus-within .bt-cmap-jump-ico{opacity:1;transform:translateX(0)}
.bt-cmap-expand-btn{flex:none;width:28px;height:28px;margin:2px 2px 0 0;padding:0;border:0;border-radius:6px;background:none;color:var(--bt-ink-3);display:inline-flex;align-items:center;justify-content:center;cursor:pointer;opacity:0;transition:opacity .12s ease,background-color .12s ease,color .12s ease}
.bt-cmap-row:hover .bt-cmap-expand-btn,.bt-cmap-row:focus-within .bt-cmap-expand-btn,.bt-cmap-expand-btn[aria-expanded=true]{opacity:1}
.bt-cmap-expand-btn:hover{background:var(--bt-active);color:var(--bt-ink)}

/* Row micro tags */
.bt-cmap-row-tags{display:flex;flex-wrap:wrap;align-items:center;gap:4px;padding:0 8px 6px}
.bt-cmap-tag{display:inline-flex;align-items:center;gap:3px;height:18px;padding:0 6px;border-radius:4px;background:var(--bt-tag-bg);color:var(--bt-tag-ink);font-size:11px;line-height:16px;font-weight:500;max-width:180px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-cmap-tag-merge{background:color-mix(in srgb,var(--bt-green) 13%,transparent);color:color-mix(in srgb,var(--bt-green) 78%,var(--bt-ink))}
.bt-cmap-tag-branch,.bt-cmap-tag-open{background:color-mix(in srgb,var(--bt-lane) 13%,transparent);color:color-mix(in srgb,var(--bt-lane) 80%,var(--bt-ink))}
.bt-cmap-tag-btn{display:inline-flex;align-items:center;gap:3px;height:20px;padding:0 6px;border:.5px solid var(--bt-line-2);border-radius:4px;background:transparent;color:var(--bt-ink-2);font:inherit;font-size:11px;line-height:16px;font-weight:500;font-variant-numeric:tabular-nums;cursor:pointer;transition:background-color .12s ease,color .12s ease,border-color .12s ease}
.bt-cmap-tag-btn:hover{background:var(--bt-active);color:var(--bt-ink)}
.bt-cmap-tag-btn svg{width:11px;height:11px;flex:none}
.bt-cmap-tag-todo{color:var(--bt-accent);border-color:color-mix(in srgb,var(--bt-accent) 28%,transparent);background:var(--bt-accent-soft)}
.bt-cmap-tag-todo:hover{background:color-mix(in srgb,var(--bt-accent) 18%,transparent);color:var(--bt-accent)}

/* Expanded inline node detail */
.bt-cmap-detail{margin:0 8px 8px;padding:8px 10px;border:.5px solid var(--bt-line);border-radius:8px;background:var(--bt-card);display:flex;flex-direction:column;gap:8px;animation:bt-cmap-in ${SPRING_TAP.duration}ms ${SPRING_TAP.easing}}
@keyframes bt-cmap-in{from{opacity:0;transform:translateY(-3px)}}
.bt-cmap-snippet{margin:0;padding:2px 0 2px 8px;border-left:2px solid var(--bt-line-2);color:var(--bt-ink-2);font-size:12px;line-height:17px;overflow-wrap:anywhere}
.bt-cmap-earlier-note{margin:0;font-size:11px;line-height:16px;color:var(--bt-ink-3)}
.bt-cmap-detail-todos{display:flex;flex-direction:column;gap:4px}
.bt-cmap-mini-todo{display:flex;align-items:flex-start;gap:7px;font-size:12px;line-height:17px;color:var(--bt-ink);cursor:pointer;user-select:none}
.bt-cmap-mini-todo[data-checked] .bt-cmap-mini-todo-text{text-decoration:line-through;color:var(--bt-ink-3)}
.bt-cmap-detail-actions{display:flex;flex-wrap:wrap;gap:6px}

/* Sticky bottom follow-up teaser */
.bt-cmap-foot{flex:none;display:flex;align-items:center;gap:8px;width:100%;height:38px;padding:0 12px;border:0;border-top:.5px solid var(--bt-line);background:color-mix(in srgb,var(--bt-sidebar) 65%,var(--bt-main));color:var(--bt-ink);font:inherit;font-size:12px;text-align:left;cursor:pointer;box-sizing:border-box;transition:background-color .12s ease}
.bt-cmap-foot:hover{background:var(--bt-hover)}
.bt-cmap-foot-ico{flex:none;display:inline-flex;color:var(--bt-accent)}
.bt-cmap-foot-ico svg{width:14px;height:14px}
.bt-cmap-foot-count{flex:none;font-weight:600;color:var(--bt-ink);font-variant-numeric:tabular-nums;white-space:nowrap}
.bt-cmap-foot-preview{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--bt-ink-3)}
.bt-cmap-foot-go{flex:none;display:inline-flex;color:var(--bt-ink-3)}

/* To-dos tab */
.bt-cmap-todos-wrap{flex:1;min-height:0;display:flex;flex-direction:column;overflow:hidden}
.bt-cmap-add{flex:none;display:flex;align-items:center;gap:6px;padding:10px 12px 8px;border-bottom:.5px solid var(--bt-line)}
.bt-cmap-add-in{flex:1;min-width:0;height:32px;padding:0 10px;border:1px solid var(--bt-line);border-radius:8px;background:var(--bt-card);color:var(--bt-ink);font:inherit;font-size:13px;line-height:18px;outline:none;box-sizing:border-box;transition:border-color .12s ease,box-shadow .12s ease}
.bt-cmap-add-in:focus{border-color:var(--bt-accent);box-shadow:0 0 0 2px var(--bt-accent-soft)}
.bt-cmap-add-in::placeholder{color:var(--bt-ink-3)}
.bt-cmap-add-btn{flex:none;width:32px;height:32px;padding:0;border:0;border-radius:8px;background:var(--bt-accent);color:var(--bt-accent-ink);display:inline-flex;align-items:center;justify-content:center;cursor:pointer;transition:opacity .12s ease,${spring(SPRING_TAP, 'scale')}}
.bt-cmap-add-btn svg{width:15px;height:15px}
.bt-cmap-add-btn:active:not(:disabled){scale:.94}
.bt-cmap-add-btn:disabled{opacity:.35;cursor:default}
.bt-cmap-filter-bar{flex:none;display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 12px;border-bottom:.5px solid var(--bt-line);background:var(--bt-accent-soft);font-size:11px;color:var(--bt-ink-2)}
.bt-cmap-filter-label{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-cmap-todo-scroll{padding:8px 8px 20px}
.bt-cmap-todo-sec{display:flex;flex-direction:column;gap:2px}
.bt-cmap-todo-sec.is-done-sec{margin-top:14px;padding-top:10px;border-top:.5px solid var(--bt-line)}
.bt-cmap-todo-head{display:flex;align-items:center;gap:6px;padding:2px 8px 6px;font-size:12px;line-height:16px;font-weight:600;color:var(--bt-ink-2)}
.bt-cmap-todo-num{font-weight:500;color:var(--bt-ink-3);font-variant-numeric:tabular-nums}
.bt-cmap-clear-btn{margin-left:auto;border:0;background:none;padding:2px 6px;border-radius:6px;color:var(--bt-ink-3);font:inherit;font-size:11px;font-weight:500;cursor:pointer}
.bt-cmap-clear-btn:hover{background:var(--bt-hover);color:var(--bt-ink)}
.bt-cmap-todo-list{display:flex;flex-direction:column;gap:2px}
.bt-cmap-todo{display:flex;align-items:flex-start;gap:8px;padding:8px;border-radius:8px;transition:background-color .12s ease;min-width:0}
.bt-cmap-todo:hover{background:var(--bt-hover)}
.bt-cmap-todo.is-highlight{background:var(--bt-accent-soft)}
.bt-cmap-todo-check{position:relative;flex:none;display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;margin-top:0;cursor:pointer}
.bt-cmap-cb-in{position:absolute;opacity:0;width:1px;height:1px;margin:0;pointer-events:none}
.bt-cmap-cb{flex:none;width:16px;height:16px;border-radius:4px;border:1.5px solid var(--bt-line-2);background:transparent;color:var(--bt-accent-ink);display:inline-flex;align-items:center;justify-content:center;box-sizing:border-box;margin-top:1px;transition:background-color .12s ease,border-color .12s ease}
.bt-cmap-cb svg{width:11px;height:11px;stroke-width:2.2;animation:bt-cmap-pop ${SPRING_POP.duration}ms ${SPRING_POP.easing}}
@keyframes bt-cmap-pop{from{scale:.5;opacity:0}}
.bt-cmap-todo-check[data-checked] .bt-cmap-cb,.bt-cmap-mini-todo[data-checked] .bt-cmap-cb{border-color:var(--bt-accent);background:var(--bt-accent)}
.bt-cmap-todo-check:has(.bt-cmap-cb-in:focus-visible) .bt-cmap-cb,.bt-cmap-mini-todo:has(.bt-cmap-cb-in:focus-visible) .bt-cmap-cb{outline:2px solid var(--bt-accent);outline-offset:2px}
.bt-cmap-todo-body{flex:1;min-width:0;display:flex;flex-direction:column;gap:4px}
.bt-cmap-todo-text{font-size:13px;line-height:18px;color:var(--bt-ink);overflow-wrap:anywhere}
.bt-cmap-todo.is-done .bt-cmap-todo-text{text-decoration:line-through;color:var(--bt-ink-3)}
.bt-cmap-todo-meta{display:flex;flex-wrap:wrap;align-items:center;gap:4px}
.bt-cmap-todo-meta:empty{display:none}
.bt-cmap-todo-acts{flex:none;display:inline-flex;align-items:center;gap:1px;opacity:0;transition:opacity .12s ease}
.bt-cmap-todo:hover .bt-cmap-todo-acts,.bt-cmap-todo:focus-within .bt-cmap-todo-acts{opacity:1}
.bt-cmap-act{width:26px;height:26px;padding:0;border:0;border-radius:6px;background:none;color:var(--bt-ink-3);display:inline-flex;align-items:center;justify-content:center;cursor:pointer;transition:background-color .12s ease,color .12s ease}
.bt-cmap-act svg{width:13px;height:13px}
.bt-cmap-act:hover{background:var(--bt-active);color:var(--bt-ink)}
.bt-cmap-act-del:hover{color:var(--bt-danger)}

/* Empty & skeleton states */
.bt-cmap-empty-mark{width:44px;height:44px;border-radius:12px;background:var(--bt-hover);color:var(--bt-ink-2);display:inline-flex;align-items:center;justify-content:center;margin-bottom:4px}
.bt-cmap-empty-mark svg{width:22px;height:22px}
.bt-cmap-skel{padding:12px;display:flex;flex-direction:column;gap:12px}
.bt-cmap-skel-card{height:68px;border-radius:10px;background:var(--bt-hover);animation:bt-cmap-pulse 1.4s ease-in-out infinite}
.bt-cmap-skel-row{display:flex;align-items:center;gap:12px;padding:4px 6px}
.bt-cmap-skel-dot{width:8px;height:8px;border-radius:50%;corner-shape:round;background:var(--bt-hover);animation:bt-cmap-pulse 1.4s ease-in-out infinite}
.bt-cmap-skel-lines{flex:1;display:flex;flex-direction:column;gap:6px}
.bt-cmap-skel-bar{height:10px;border-radius:4px;background:var(--bt-hover);animation:bt-cmap-pulse 1.4s ease-in-out infinite}
.bt-cmap-skel-bar.is-sub{height:8px;opacity:.7}
@keyframes bt-cmap-pulse{0%,100%{opacity:.45}50%{opacity:.9}}

/* Header toggle active highlight */
.bt-head-map[aria-pressed=true]{background:var(--bt-accent-soft);color:var(--bt-accent)}

@media (hover:none){
  .bt-cmap-expand-btn,.bt-cmap-todo-acts{opacity:1}
  .bt-cmap-act{width:34px;height:34px}
  .bt-cmap-ai-btn,.bt-cmap-scope{height:34px}
}
@media (prefers-reduced-motion:reduce){
  .bt-cmap-spin,.bt-cmap-detail,.bt-cmap-cb svg,.bt-cmap-skel-card,.bt-cmap-skel-dot,.bt-cmap-skel-bar{animation:none}
  .bt-cmap-ai-btn,.bt-cmap-origin,.bt-cmap-row,.bt-cmap-edge,.bt-cmap-pt,.bt-cmap-jump-ico{transition:none}
}
`
