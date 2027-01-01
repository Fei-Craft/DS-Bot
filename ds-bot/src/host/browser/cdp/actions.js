// Native CDP ActionDispatcher:
// Dispatches clicks, hovers, typing, Account Vault blind fills, selects, key presses,
// file uploads, scrolling, navigation, screenshots, adaptive rAF settle, and waitFor loops
// purely over CDP without Playwright or main-world Runtime.enable.
import { BROWSER_ERROR_CODES, BrowserEngineError, isTransientBrowserError } from './errors.js'

const KEY_DEFINITIONS = Object.freeze({
  Enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  Tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  Escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  Delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  Home: { key: 'Home', code: 'Home', keyCode: 36 },
  End: { key: 'End', code: 'End', keyCode: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
  Space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  ' ': { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
})

const CLEAR_AND_FOCUS_FN = `function(directText) {
  const el = this;
  if (!el || !el.isConnected) return { ok: false, reason: 'detached' };
  const tag = (el.tagName || '').toLowerCase();
  const inputType = tag === 'input' ? (el.type || 'text').toLowerCase() : '';
  const DIRECT_VALUE_TYPES = new Set(['date', 'time', 'datetime-local', 'month', 'week', 'color', 'range']);
  const isDirectValueInput = tag === 'input' && DIRECT_VALUE_TYPES.has(inputType);
  const isTextInput = tag === 'textarea' || (tag === 'input' && !isDirectValueInput && !['checkbox','radio','file','submit','button','reset','image'].includes(inputType));
  const isEditable = isTextInput || isDirectValueInput || Boolean(el.isContentEditable);
  if (!isEditable) return { ok: false, reason: 'not-editable', tag };

  const composedParent = (node) => {
    if (!node) return null;
    if (node.assignedSlot) return node.assignedSlot;
    if (node.parentElement) return node.parentElement;
    const root = node.getRootNode ? node.getRootNode() : null;
    return (root && root.host) ? root.host : null;
  };
  const NATIVE_DISABLEABLE = new Set(['BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'OPTION', 'OPTGROUP', 'FIELDSET']);
  let cur = el;
  while (cur) {
    if (cur.nodeType === 1) {
      // Skip ancestor FIELDSET because HTML exempts controls inside its first <legend>;
      // native form controls already reflect enclosing disabled fieldsets in el.matches(':disabled').
      if ((cur === el || cur.tagName !== 'FIELDSET') && NATIVE_DISABLEABLE.has(cur.tagName) && cur.matches && cur.matches(':disabled')) {
        return { ok: false, reason: 'disabled', detail: cur.tagName.toLowerCase() + ':disabled' };
      }
      if (cur.getAttribute && cur.getAttribute('aria-disabled') === 'true') {
        return { ok: false, reason: 'disabled', detail: 'aria-disabled="true"' };
      }
      if (cur.inert === true || (cur.hasAttribute && cur.hasAttribute('inert'))) {
        return { ok: false, reason: 'disabled', detail: 'inert' };
      }
    }
    cur = composedParent(cur);
  }
  if (((isTextInput || isDirectValueInput) && el.readOnly === true) || (el.getAttribute && el.getAttribute('aria-readonly') === 'true')) {
    return { ok: false, reason: 'readonly', detail: 'readonly' };
  }
  const style = window.getComputedStyle(el);
  if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') {
    return { ok: false, reason: 'hidden', detail: style.display === 'none' ? 'display:none' : 'visibility:' + style.visibility };
  }
  const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
  if (!rect || rect.width <= 0 || rect.height <= 0) {
    return { ok: false, reason: 'hidden', detail: 'zero-rect' };
  }

  const isFocused = () => {
    const root = el.getRootNode ? el.getRootNode() : document;
    if (root && root.activeElement === el) return true;
    return document.activeElement === el;
  };

  el.focus();
  if (!isFocused()) {
    return { ok: false, reason: 'focus-rejected', detail: 'target did not retain focus' };
  }
  if (isDirectValueInput) {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    const val = String(directText ?? '');
    if (setter) setter.call(el, val);
    else el.value = val;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return { ok: true, directValueApplied: true, tag };
  }
  if (isTextInput) {
    if (el.value !== '') {
      const proto = tag === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(el, '');
      else el.value = '';
      el.dispatchEvent(new Event('input', { bubbles: true }));
      if (!isFocused()) {
        el.focus();
        if (!isFocused()) return { ok: false, reason: 'focus-rejected', detail: 'focus lost while clearing input' };
      }
    }
  } else if (el.isContentEditable) {
    if ((el.textContent || '') !== '' || (el.childNodes && el.childNodes.length > 0)) {
      const sel = window.getSelection();
      if (sel) {
        const range = document.createRange();
        range.selectNodeContents(el);
        sel.removeAllRanges();
        sel.addRange(range);
      }
      try { document.execCommand('delete', false); } catch {}
      if ((el.textContent || '') !== '' || (el.childNodes && el.childNodes.length > 0)) {
        if (typeof el.replaceChildren === 'function') el.replaceChildren();
        else el.textContent = '';
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }
      if (!isFocused()) {
        el.focus();
        if (!isFocused()) return { ok: false, reason: 'focus-rejected', detail: 'focus lost while clearing contenteditable' };
      }
    }
  }
  return { ok: true, isTextInput, tag };
}`

const TRIGGER_CHANGE_FN = `function() {
  const el = this;
  if (!el || !el.isConnected) return;
  el.dispatchEvent(new Event('change', { bubbles: true }));
}`

const SELECT_OPTIONS_FN = `function(wantedValues) {
  const el = this;
  if (!el || (el.tagName || '').toLowerCase() !== 'select') {
    return { ok: false, reason: 'not-select' };
  }
  const composedParent = (node) => {
    if (!node) return null;
    if (node.assignedSlot) return node.assignedSlot;
    if (node.parentElement) return node.parentElement;
    const root = node.getRootNode ? node.getRootNode() : null;
    if (root && root.host) return root.host;
    return null;
  };
  let cur = el;
  while (cur) {
    if (cur.nodeType === 1) {
      if (cur === el && cur.matches && cur.matches(':disabled')) {
        return { ok: false, reason: 'disabled', detail: 'select:disabled' };
      }
      if (cur.getAttribute && cur.getAttribute('aria-disabled') === 'true') {
        return { ok: false, reason: 'disabled', detail: 'aria-disabled="true"' };
      }
      if (cur.inert === true || (cur.hasAttribute && cur.hasAttribute('inert'))) {
        return { ok: false, reason: 'disabled', detail: 'inert' };
      }
    }
    cur = composedParent(cur);
  }
  const wanted = new Set((Array.isArray(wantedValues) ? wantedValues : [wantedValues]).map(v => String(v)));
  const isOptDisabled = (opt) => Boolean(
    opt.disabled
    || (opt.parentElement && opt.parentElement.tagName === 'OPTGROUP' && opt.parentElement.disabled)
    || (opt.getAttribute && opt.getAttribute('aria-disabled') === 'true')
  );
  const optionPlan = [];
  let matched = 0;
  let matchedDisabled = false;
  for (const opt of Array.from(el.options || [])) {
    const hit = wanted.has(opt.value) || wanted.has((opt.textContent || '').trim());
    if (hit && isOptDisabled(opt)) {
      matchedDisabled = true;
      continue;
    }
    if (el.multiple) {
      if (hit) matched += 1;
      optionPlan.push([opt, hit]);
    } else if (hit && matched === 0) {
      matched = 1;
      optionPlan.push([opt, true]);
    }
  }
  if (matched === 0) {
    return matchedDisabled
      ? { ok: false, reason: 'option-disabled', detail: 'matched option is disabled' }
      : { ok: false, reason: 'no-matching-option' };
  }
  for (const [opt, selected] of optionPlan) {
    if (!isOptDisabled(opt)) opt.selected = selected;
  }
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return { ok: true, matched };
}`

const SCROLL_PAGE_FN = (direction) => `(() => {
  const mode = String(${JSON.stringify(direction)} || 'down').toLowerCase();
  const docEl = document.scrollingElement || document.documentElement || document.body;
  const step = Math.max(400, Math.round((window.innerHeight || 860) * 0.8));
  const applyScroll = (el, isDoc) => {
    const before = isDoc ? window.scrollY : el.scrollTop;
    if (mode === 'top') {
      if (isDoc) window.scrollTo({ top: 0, behavior: 'instant' });
      else el.scrollTop = 0;
    } else if (mode === 'bottom') {
      const max = el.scrollHeight;
      if (isDoc) window.scrollTo({ top: max, behavior: 'instant' });
      else el.scrollTop = max;
    } else {
      const delta = mode === 'up' ? -step : step;
      if (isDoc) window.scrollBy({ top: delta, behavior: 'instant' });
      else el.scrollTop += delta;
    }
    const after = isDoc ? window.scrollY : el.scrollTop;
    return after !== before;
  };
  if (!(docEl && applyScroll(docEl, true))) {
    let best = null;
    let bestRange = 0;
    for (const el of document.querySelectorAll('*')) {
      const range = el.scrollHeight - el.clientHeight;
      if (range <= 20) continue;
      const style = getComputedStyle(el);
      if (!/(auto|scroll|overlay)/.test(style.overflowY)) continue;
      if (range > bestRange) { best = el; bestRange = range; }
    }
    if (best) applyScroll(best, false);
  }
  return { y: Math.round(window.scrollY || 0), max: Math.max(0, Math.round((document.documentElement?.scrollHeight || 0) - (window.innerHeight || 0))) };
})()`

const ADAPTIVE_RAF_SETTLE_EXPR = `new Promise(resolve => {
  let done = false;
  const finish = () => { if (!done) { done = true; resolve(true); } };
  const timer = setTimeout(finish, 220);
  requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(timer); finish(); }));
})`

function sleep(ms) {
  return new Promise(resolve => {
    const t = setTimeout(resolve, ms)
    t.unref?.()
  })
}

export class ActionDispatcher {
  #gateway
  #resolver

  /**
   * @param {import('./gateway.js').CdpGateway} gateway
   * @param {import('./resolver.js').ElementResolver} resolver
   */
  constructor(gateway, resolver) {
    this.#gateway = gateway
    this.#resolver = resolver
  }

  /**
   * Adaptive settle using two animation frames (bounded to 250ms so hidden/throttled pages never hang).
   */
  async settle(targetId, { timeoutMs = 350 } = {}) {
    if (this.#gateway.getOpenDialog(targetId)) return
    await this.#gateway.evaluateInIsolatedWorld(targetId, ADAPTIVE_RAF_SETTLE_EXPR, {
      awaitPromise: true,
      timeoutMs,
    }).catch(() => {})
  }

  /**
   * Race an action RPC thunk against synchronous JS dialogs (`Page.javascriptDialogOpening`)
   * triggered WHILE the action RPC is in flight, so clicking/pressing/filling a control with
   * synchronous `alert()`/`confirm()`/`prompt()` returns control immediately instead of blocking.
   * Pre-existing open dialogs are NEVER swallowed here — `assertNoOpenDialog()` rejects up front
   * and `dialogOpening` is subscribed BEFORE `startPromise()` invokes the CDP RPC.
   */
  #raceWithDialog(targetId, startPromise) {
    this.#gateway.assertNoOpenDialog(targetId, 'running browser action')
    return new Promise((resolve, reject) => {
      let done = false
      const finish = (fn, val) => {
        if (done) return
        done = true
        this.#gateway.off('dialogOpening', onDialog)
        fn(val)
      }
      const onDialog = (evt) => {
        if (evt?.targetId === targetId) finish(resolve, { interruptedByDialog: true, result: undefined })
      }
      this.#gateway.on('dialogOpening', onDialog)
      let promise
      try {
        promise = Promise.resolve(startPromise())
      } catch (err) {
        finish(reject, err)
        return
      }
      promise.catch(() => {})
      promise.then(
        res => finish(resolve, { interruptedByDialog: false, result: res }),
        err => finish(reject, err),
      )
    })
  }

  async hover(targetId, resolved) {
    this.#gateway.assertNoOpenDialog(targetId, 'hovering')
    const { x, y } = await this.#resolver.computeActionPoint(resolved, { checkClickability: false })
    await this.#raceWithDialog(targetId, () => this.#gateway.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x,
      y,
      button: 'none',
    }, { targetId }))
  }

  async click(targetId, resolved) {
    this.#gateway.assertNoOpenDialog(targetId, 'clicking')
    const { x, y } = await this.#resolver.computeActionPoint(resolved, { checkClickability: true })
    const moved = await this.#raceWithDialog(targetId, () => this.#gateway.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x,
      y,
      button: 'none',
    }, { targetId }))
    if (moved.interruptedByDialog) return
    const pressed = await this.#raceWithDialog(targetId, () => this.#gateway.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x,
      y,
      button: 'left',
      clickCount: 1,
    }, { targetId }))
    if (pressed.interruptedByDialog) return
    await this.#raceWithDialog(targetId, () => this.#gateway.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x,
      y,
      button: 'left',
      clickCount: 1,
    }, { targetId }))
  }

  /**
   * Fill a native input / textarea / contenteditable element via CDP `Input.insertText`
   * (supports CJK, IME, emoji cleanly). Returns `{ ok, reason }` if element is not directly editable.
   */
  async fill(targetId, resolved, text) {
    this.#gateway.assertNoOpenDialog(targetId, 'filling')
    await this.#resolver.scrollTargetIntoView(resolved)

    const str = String(text ?? '')
    const prepOutcome = await this.#raceWithDialog(targetId, () => this.#gateway.callFunctionOnNode(
      targetId,
      resolved.backendNodeId,
      CLEAR_AND_FOCUS_FN,
      [str],
      { sessionId: resolved.sessionId, frameId: resolved.frameId },
    ))
    if (prepOutcome.interruptedByDialog) return { ok: true, interruptedByDialog: true, delivered: false }
    const prep = prepOutcome.result
    if (!prep?.ok) return prep ?? { ok: false, reason: 'not-editable' }
    if (prep.directValueApplied) return { ok: true, delivered: true }

    const liveSessionId = this.#gateway.resolveLiveSessionId(targetId, resolved.sessionId)
    if (str.length > 0) {
      const inserted = await this.#raceWithDialog(
        targetId,
        () => this.#gateway.send('Input.insertText', { text: str }, { targetId, sessionId: liveSessionId }),
      )
      if (inserted.interruptedByDialog) return { ok: true, interruptedByDialog: true, delivered: true }
    }
    if (this.#gateway.getOpenDialog(targetId)) return { ok: true, interruptedByDialog: true, delivered: true }
    await this.#raceWithDialog(targetId, () => this.#gateway.callFunctionOnNode(
      targetId,
      resolved.backendNodeId,
      TRIGGER_CHANGE_FN,
      [],
      { sessionId: liveSessionId, frameId: resolved.frameId },
    )).catch(() => {})
    return { ok: true, delivered: true }
  }

  /**
   * Blind fill for Account Vault secrets: fail-closed on disabled/readonly/hidden/focus-hijacked
   * targets so secrets can never be typed into an unrelated previously-focused element.
   */
  async blindFill(targetId, resolved, secretText) {
    this.#gateway.assertNoOpenDialog(targetId, 'filling credentials')
    const res = await this.fill(targetId, resolved, secretText)
    if (res?.interruptedByDialog && res?.delivered === false) {
      this.#gateway.assertNoOpenDialog(targetId, 'filling credentials')
      throw new BrowserEngineError(
        BROWSER_ERROR_CODES.DIALOG_OPEN,
        'A JavaScript dialog interrupted credential fill before input was delivered.',
        { retryability: 'permanent' },
      )
    }
    if (!res?.ok) {
      if (res?.reason === 'disabled') {
        throw new BrowserEngineError(
          BROWSER_ERROR_CODES.ELEMENT_DISABLED,
          `Target ${resolved.ref ?? ''} is disabled (${res.detail ?? 'disabled'}).`,
          { retryability: 'permanent', details: res },
        )
      }
      throw new BrowserEngineError(
        BROWSER_ERROR_CODES.INVALID_ARGUMENT,
        `Target ${resolved.ref ?? ''} cannot receive credentials (${res?.reason ?? 'not-editable'}).`,
        { retryability: 'permanent', details: res },
      )
    }
    return { ok: true }
  }

  async select(targetId, resolved, values) {
    this.#gateway.assertNoOpenDialog(targetId, 'selecting an option')
    const outcome = await this.#raceWithDialog(targetId, () => this.#gateway.callFunctionOnNode(
      targetId,
      resolved.backendNodeId,
      SELECT_OPTIONS_FN,
      [Array.isArray(values) ? values : [values]],
      { sessionId: resolved.sessionId, frameId: resolved.frameId },
    ))
    if (outcome.interruptedByDialog) return { ok: true, interruptedByDialog: true }
    const res = outcome.result
    if (!res?.ok) {
      if (res?.reason === 'disabled' || res?.reason === 'option-disabled') {
        throw new BrowserEngineError(
          BROWSER_ERROR_CODES.ELEMENT_DISABLED,
          `Element ${resolved.ref ?? ''} is disabled (${res.detail ?? res.reason}).`,
          { retryability: 'permanent', details: res },
        )
      }
      throw new BrowserEngineError(
        BROWSER_ERROR_CODES.INVALID_ARGUMENT,
        res?.reason === 'not-select'
          ? `Element ${resolved.ref ?? ''} is not a <select> element.`
          : `No matching option found in ${resolved.ref ?? ''}.`,
        { retryability: 'permanent' },
      )
    }
    return res
  }

  async upload(targetId, resolved, files) {
    this.#gateway.assertNoOpenDialog(targetId, 'uploading files')
    const list = Array.isArray(files) ? files : [files]
    const rec = this.#gateway.getPageRecord(targetId)
    const isChildSession = Boolean(resolved.sessionId && rec?.sessionId && resolved.sessionId !== rec.sessionId)
    const world = await this.#gateway.ensureIsolatedWorld(targetId, {
      sessionId: resolved.sessionId,
      frameId: resolved.frameId,
    })
    const targetSessionId = world.sessionId
    const sendOpts = {
      targetId,
      sessionId: targetSessionId,
      ...(isChildSession ? { isRootSession: false } : {}),
    }
    let nodeObjId = null
    let inputObjId = null
    try {
      const res = await this.#gateway.send('DOM.resolveNode', {
        backendNodeId: resolved.backendNodeId,
        executionContextId: world.executionContextId,
      }, sendOpts)
      nodeObjId = res?.object?.objectId ?? null
      if (!nodeObjId) {
        throw new BrowserEngineError(
          BROWSER_ERROR_CODES.STALE_REF,
          `Element ${resolved.ref ?? ''} is detached from the DOM. Take a new snapshot.`,
          { retryability: 'permanent' },
        )
      }
      const callRes = await this.#gateway.send('Runtime.callFunctionOn', {
        objectId: nodeObjId,
        functionDeclaration: `function() {
          const el = this && this.nodeType === 1 ? this : this?.parentElement;
          if (!el) return null;
          const isFile = n => n && n.tagName && n.tagName.toLowerCase() === 'input'
            && String(n.type ?? n.getAttribute?.('type') ?? '').toLowerCase() === 'file';
          if (isFile(el)) return el;
          if (!el.matches?.('a, input, textarea, button, select, [role="link"], [role="button"], [role="checkbox"], [role="radio"]') && !el.isContentEditable) {
            const label = el.closest?.('label');
            if (label && isFile(label.control)) return label.control;
          }
          return null;
        }`,
        returnByValue: false,
      }, sendOpts)
      inputObjId = callRes?.result?.objectId ?? null
      if (!inputObjId) {
        throw new Error('Node is not an HTMLInputElement')
      }
      if (list.length > 1) {
        const multiRes = await this.#gateway.send('Runtime.callFunctionOn', {
          objectId: inputObjId,
          functionDeclaration: 'function() { return Boolean(this.multiple); }',
          returnByValue: true,
        }, sendOpts)
        if (!multiRes?.result?.value) {
          throw new Error('Non-multiple file input can only accept single file')
        }
      }
      const desc = await this.#gateway.send('DOM.describeNode', { objectId: inputObjId, depth: 0 }, sendOpts)
      const targetBackendNodeId = desc?.node?.backendNodeId
      if (!Number.isInteger(targetBackendNodeId) || targetBackendNodeId <= 0) {
        throw new Error('Node is not an HTMLInputElement')
      }
      await this.#gateway.send('DOM.setFileInputFiles', {
        backendNodeId: targetBackendNodeId,
        files: list,
      }, sendOpts)
    } finally {
      if (inputObjId && inputObjId !== nodeObjId) {
        void this.#gateway.transport.send('Runtime.releaseObject', { objectId: inputObjId }, { sessionId: targetSessionId }).catch(() => {})
      }
      if (nodeObjId) {
        void this.#gateway.transport.send('Runtime.releaseObject', { objectId: nodeObjId }, { sessionId: targetSessionId }).catch(() => {})
      }
    }
  }

  async pressKey(targetId, keyName, { sessionId } = {}) {
    this.#gateway.assertNoOpenDialog(targetId, `pressing ${keyName}`)
    const raw = String(keyName ?? '')
    const parts = raw.split('+').map(s => s.trim()).filter(Boolean)
    let modifiers = 0
    let mainKey = raw
    if (parts.length > 1) {
      mainKey = parts[parts.length - 1]
      for (let i = 0; i < parts.length - 1; i += 1) {
        const mod = parts[i].toLowerCase()
        if (mod === 'alt' || mod === 'option') modifiers |= 1
        else if (mod === 'control' || mod === 'ctrl') modifiers |= 2
        else if (mod === 'meta' || mod === 'cmd' || mod === 'command') modifiers |= 4
        else if (mod === 'shift') modifiers |= 8
      }
    }
    const isAsciiDigit = mainKey.length === 1 && mainKey >= '0' && mainKey <= '9'
    const isAsciiLetter = mainKey.length === 1 && ((mainKey >= 'a' && mainKey <= 'z') || (mainKey >= 'A' && mainKey <= 'Z'))
    const shiftedKey = (modifiers & 8) && isAsciiLetter ? mainKey.toUpperCase() : mainKey
    const def = KEY_DEFINITIONS[mainKey] ?? (mainKey.length === 1
      ? {
          key: shiftedKey,
          code: isAsciiDigit ? `Digit${mainKey}` : (isAsciiLetter ? `Key${mainKey.toUpperCase()}` : ''),
          keyCode: mainKey.toUpperCase().charCodeAt(0),
          text: shiftedKey,
          unmodifiedText: mainKey,
        }
      : { key: mainKey, code: mainKey, keyCode: 0 })
    const sendsText = Boolean(def.text) && (modifiers & ~8) === 0

    const targetOpts = { targetId, ...(sessionId ? { sessionId } : {}) }
    const down = await this.#raceWithDialog(targetId, () => this.#gateway.send('Input.dispatchKeyEvent', {
      type: sendsText ? 'keyDown' : 'rawKeyDown',
      key: def.key,
      code: def.code,
      windowsVirtualKeyCode: def.keyCode,
      nativeVirtualKeyCode: def.keyCode,
      modifiers,
      ...(sendsText ? { text: def.text, unmodifiedText: def.unmodifiedText ?? def.text } : {}),
    }, targetOpts))
    if (down.interruptedByDialog) return
    await this.#raceWithDialog(targetId, () => this.#gateway.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: def.key,
      code: def.code,
      windowsVirtualKeyCode: def.keyCode,
      nativeVirtualKeyCode: def.keyCode,
      modifiers,
    }, targetOpts))
  }

  async pressKeyOnNode(targetId, resolved, keyName) {
    this.#gateway.assertNoOpenDialog(targetId, `pressing ${keyName}`)
    const initialSessionId = this.#gateway.resolveLiveSessionId(targetId, resolved.sessionId)
    try {
      await this.#gateway.send('DOM.focus', {
        backendNodeId: resolved.backendNodeId,
      }, { targetId, sessionId: initialSessionId })
    } catch (error) {
      if (error?.code === BROWSER_ERROR_CODES.DIALOG_OPEN) throw error
      await this.#gateway.callFunctionOnNode(
        targetId,
        resolved.backendNodeId,
        'function() { if (this && typeof this.focus === "function") this.focus(); }',
        [],
        { sessionId: initialSessionId, frameId: resolved.frameId },
      ).catch((fallbackErr) => {
        if (fallbackErr?.code === BROWSER_ERROR_CODES.DIALOG_OPEN) throw fallbackErr
      })
    }
    const liveSessionId = this.#gateway.resolveLiveSessionId(targetId, resolved.sessionId)
    await this.pressKey(targetId, keyName, { sessionId: liveSessionId })
  }

  async scroll(targetId, direction = 'down') {
    this.#gateway.assertNoOpenDialog(targetId, 'scrolling')
    return this.#gateway.evaluateInIsolatedWorld(targetId, SCROLL_PAGE_FN(direction), { awaitPromise: false })
  }

  async navigate(targetId, url, { timeoutMs = 30_000, waitUntil = 'domcontentloaded' } = {}) {
    this.#gateway.assertNoOpenDialog(targetId, 'navigating')
    if (!this.#gateway.getPageRecord(targetId)) await this.#gateway.attachPage(targetId)
    const targetEvent = waitUntil === 'load' ? 'Page.loadEventFired' : 'Page.domContentEventFired'
    const startedAt = Date.now()
    const totalTimeoutMs = Math.max(500, timeoutMs)

    let settleResolve
    let settleReject
    let settled = false
    const loadedPromise = new Promise((resolve, reject) => {
      settleResolve = (val) => { if (!settled) { settled = true; resolve(val) } }
      settleReject = (err) => { if (!settled) { settled = true; reject(err) } }
    })
    // Prevent unhandledRejection if the target closes/disconnects while Page.navigate itself rejects.
    loadedPromise.catch(() => {})
    // Bind lifecycle settlement to this navigation's loaderId so stale domContentEventFired,
    // navigatedWithinDocument, or 204/205 events from the prior document never resolve early.
    let expectedLoaderId = null
    let lastCommittedLoaderId = null
    let sawTargetCommit = false
    let sawDownload = false
    let eventSeq = 0
    let navResolvedSeq = 0
    const committedLoaders = new Set()
    const commitSeqByLoader = new Map()
    const loadedLoaders = new Set()
    const errorPageLoaders = new Set()
    const noContentLoaders = new Set()
    const abortedLoaders = new Map()
    const failedLoaders = new Map()
    let abortGraceTimer = null
    const canAdoptCandidate = (candidateLid, abortedLid) => {
      if (!candidateLid || candidateLid === abortedLid) return false
      const commitSeq = commitSeqByLoader.get(candidateLid) ?? 0
      const abortSeq = abortedLoaders.get(abortedLid)?.seq ?? Infinity
      return (navResolvedSeq > 0 && commitSeq > navResolvedSeq) || commitSeq > abortSeq
    }
    const clearAbortGrace = () => {
      if (abortGraceTimer !== null) {
        clearTimeout(abortGraceTimer)
        abortGraceTimer = null
      }
    }
    const scheduleAbortReject = (lid, errText) => {
      if (settled || sawDownload || abortGraceTimer !== null) return
      abortGraceTimer = setTimeout(() => {
        abortGraceTimer = null
        if (settled || sawDownload) return
        if (expectedLoaderId !== lid || sawTargetCommit) return
        const navErr = new Error(`Navigation to ${url} failed: ${errText}`)
        navErr.errorText = errText
        settleReject(navErr)
      }, 500)
      abortGraceTimer.unref?.()
    }

    const settleForLoader = (lid) => {
      if (!lid) return
      if (loadedLoaders.has(lid)) { clearAbortGrace(); settleResolve('loaded') }
      else if (errorPageLoaders.has(lid)) { clearAbortGrace(); settleResolve('error-page') }
      else if (noContentLoaders.has(lid)) { clearAbortGrace(); settleResolve('no-content') }
      else if (!sawDownload && failedLoaders.has(lid)) {
        clearAbortGrace()
        const errText = failedLoaders.get(lid)
        const navErr = new Error(`Navigation to ${url} failed: ${errText}`)
        navErr.errorText = errText
        settleReject(navErr)
      }
    }

    const currentSessionId = () => this.#gateway.getPageRecord(targetId)?.sessionId
    const onLoaded = evt => {
      const sid = currentSessionId()
      if (evt.targetId !== targetId || !sid || evt.sessionId !== sid) return
      if (expectedLoaderId !== null) {
        if (sawTargetCommit) settleResolve('loaded')
      } else if (lastCommittedLoaderId) {
        loadedLoaders.add(lastCommittedLoaderId)
      }
    }
    const onNavigated = evt => {
      if (evt.targetId !== targetId || !evt.isMain) return
      const lid = evt.frame?.loaderId || null
      if (lid) {
        lastCommittedLoaderId = lid
        committedLoaders.add(lid)
        commitSeqByLoader.set(lid, ++eventSeq)
        if (expectedLoaderId !== null && lid !== expectedLoaderId && abortedLoaders.has(expectedLoaderId)) {
          // Competing main-frame navigation superseded our pre-commit aborted navigation;
          // adopt its loaderId so navigate() settles when the redirected document loads.
          clearAbortGrace()
          expectedLoaderId = lid
        }
        if (expectedLoaderId !== null && lid === expectedLoaderId) {
          clearAbortGrace()
          sawTargetCommit = true
        }
      }
      if (evt.frame?.url?.startsWith('chrome-error://')) {
        if (lid) errorPageLoaders.add(lid)
        if (expectedLoaderId !== null && (!lid || lid === expectedLoaderId)) {
          settleResolve('error-page')
        }
      }
    }
    const onDialog = evt => {
      if (evt.targetId === targetId) settleResolve('dialog')
    }
    const onDownload = evt => {
      const dlTarget = evt?.targetId ?? this.#gateway.targetIdForFrame?.(evt?.frameId) ?? null
      if (dlTarget === targetId) {
        sawDownload = true
        clearAbortGrace()
        settleResolve('download')
      }
    }
    const onResponse = evt => {
      const sid = currentSessionId()
      if (evt.targetId !== targetId || !sid || evt.sessionId !== sid) return
      if (evt.type !== 'Document') return
      const status = evt.response?.status
      if (status === 204 || status === 205) {
        const lid = evt.loaderId || null
        if (lid) noContentLoaders.add(lid)
        if (expectedLoaderId !== null && (!lid || lid === expectedLoaderId)) {
          settleResolve('no-content')
        }
      }
    }
    const onLoadingFailed = evt => {
      const sid = currentSessionId()
      if (evt.targetId !== targetId || !sid || evt.sessionId !== sid) return
      if (evt.type !== 'Document' || sawDownload) return
      const lid = evt.loaderId || evt.requestId || null
      if (!lid) return
      const errText = evt.errorText || (evt.canceled === true ? 'net::ERR_ABORTED' : 'net::ERR_FAILED')
      if (errText === 'net::ERR_ABORTED' || evt.canceled === true) {
        abortedLoaders.set(lid, { errText, seq: ++eventSeq })
        if (expectedLoaderId !== null && lid === expectedLoaderId) {
          if (canAdoptCandidate(lastCommittedLoaderId, expectedLoaderId)) {
            clearAbortGrace()
            expectedLoaderId = lastCommittedLoaderId
            sawTargetCommit = true
            settleForLoader(expectedLoaderId)
          } else {
            // Brief grace window for Chromium's Browser.downloadWillBegin or a superseding
            // main-frame commit before failing fast instead of stalling for timeoutMs.
            scheduleAbortReject(lid, errText)
          }
        }
        return
      }
      failedLoaders.set(lid, errText)
      if (expectedLoaderId !== null && lid === expectedLoaderId) {
        clearAbortGrace()
        const navErr = new Error(`Navigation to ${url} failed: ${errText}`)
        navErr.errorText = errText
        settleReject(navErr)
      }
    }
    const onClosed = evt => {
      if (!evt || evt.targetId === targetId) {
        settleReject(new BrowserEngineError(
          BROWSER_ERROR_CODES.TARGET_CLOSED,
          `Target ${targetId} closed during navigation to ${url}.`,
          { retryability: 'transient' },
        ))
      }
    }
    const onDisconnected = () => {
      settleReject(new BrowserEngineError(
        BROWSER_ERROR_CODES.TARGET_CLOSED,
        `CDP disconnected during navigation to ${url}.`,
        { retryability: 'transient' },
      ))
    }

    this.#gateway.on(targetEvent, onLoaded)
    this.#gateway.on('frameNavigated', onNavigated)
    this.#gateway.on('dialogOpening', onDialog)
    this.#gateway.on('Browser.downloadWillBegin', onDownload)
    this.#gateway.on('Network.responseReceived', onResponse)
    this.#gateway.on('Network.loadingFailed', onLoadingFailed)
    this.#gateway.on('targetDestroyed', onClosed)
    this.#gateway.on('targetCrashed', onClosed)
    this.#gateway.on('disconnected', onDisconnected)
    let timer = null
    try {
      // Race Page.navigate against loadedPromise so beforeunload JS dialogs (dialogOpening)
      // or direct download handoffs (Browser.downloadWillBegin) settle immediately instead of
      // stalling until totalTimeoutMs while Chromium holds the Page.navigate response open.
      const navPromise = this.#gateway.send('Page.navigate', { url }, { targetId, timeoutMs: totalTimeoutMs })
      navPromise.catch(() => {})
      const navRace = await Promise.race([
        navPromise.then(nav => ({ kind: 'nav', nav })),
        loadedPromise.then(reason => ({ kind: 'settled', reason })),
      ])
      if (navRace.kind === 'settled') {
        if (navRace.reason !== 'dialog') {
          await this.#gateway.refreshFrameTree(targetId).catch(() => {})
        }
        return { interruptedByDialog: navRace.reason === 'dialog', settledEarly: navRace.reason }
      }
      const nav = navRace.nav
      if (nav?.errorText) {
        if (nav.errorText === 'net::ERR_ABORTED') {
          if (sawDownload) {
            await this.#gateway.refreshFrameTree(targetId).catch(() => {})
            return nav
          }
          // Brief grace in case Browser.downloadWillBegin arrives right after Page.navigate's ERR_ABORTED.
          let dlGraceTimer = null
          const dlSettled = await Promise.race([
            loadedPromise.then(reason => ({ kind: 'settled', reason })).catch(() => ({ kind: 'timeout' })),
            new Promise(resolve => {
              dlGraceTimer = setTimeout(() => resolve({ kind: 'timeout' }), 150)
              dlGraceTimer.unref?.()
            }),
          ])
          if (dlGraceTimer !== null) clearTimeout(dlGraceTimer)
          if (sawDownload || dlSettled.kind === 'settled') {
            if (dlSettled.reason !== 'dialog') {
              await this.#gateway.refreshFrameTree(targetId).catch(() => {})
            }
            return nav
          }
        }
        const navErr = new Error(`Navigation to ${url} failed: ${nav.errorText}`)
        navErr.errorText = nav.errorText
        throw navErr
      }
      // Same-document fragment navigation omits loaderId in CDP and never fires domContentEventFired.
      if (!nav?.loaderId) {
        await this.#gateway.refreshFrameTree(targetId).catch(() => {})
        return nav
      }
      navResolvedSeq = ++eventSeq
      expectedLoaderId = nav.loaderId
      if (abortedLoaders.has(expectedLoaderId)) {
        if (canAdoptCandidate(lastCommittedLoaderId, expectedLoaderId)) {
          expectedLoaderId = lastCommittedLoaderId
        } else if (!sawDownload && !committedLoaders.has(expectedLoaderId)) {
          scheduleAbortReject(expectedLoaderId, abortedLoaders.get(expectedLoaderId).errText)
        }
      }
      if (committedLoaders.has(expectedLoaderId)) sawTargetCommit = true
      settleForLoader(expectedLoaderId)
      const remainingMs = Math.max(500, totalTimeoutMs - (Date.now() - startedAt))
      await new Promise((resolve, reject) => {
        timer = setTimeout(() => {
          reject(new BrowserEngineError(
            BROWSER_ERROR_CODES.CDP_TIMEOUT,
            `Navigation to ${url} timed out after ${totalTimeoutMs}ms.`,
            { retryability: 'transient' },
          ))
        }, remainingMs)
        timer.unref?.()
        loadedPromise.then(resolve, reject)
      })
      if (!this.#gateway.getOpenDialog(targetId)) {
        await this.#gateway.refreshFrameTree(targetId).catch(() => {})
      }
      return nav
    } finally {
      clearAbortGrace()
      if (timer !== null) clearTimeout(timer)
      this.#gateway.off(targetEvent, onLoaded)
      this.#gateway.off('frameNavigated', onNavigated)
      this.#gateway.off('dialogOpening', onDialog)
      this.#gateway.off('Browser.downloadWillBegin', onDownload)
      this.#gateway.off('Network.responseReceived', onResponse)
      this.#gateway.off('Network.loadingFailed', onLoadingFailed)
      this.#gateway.off('targetDestroyed', onClosed)
      this.#gateway.off('targetCrashed', onClosed)
      this.#gateway.off('disconnected', onDisconnected)
    }
  }

  async back(targetId) {
    this.#gateway.assertNoOpenDialog(targetId, 'navigating back')
    const history = await this.#gateway.send('Page.getNavigationHistory', {}, { targetId })
    const idx = history?.currentIndex ?? 0
    if (idx > 0 && Array.isArray(history?.entries) && history.entries[idx - 1]) {
      const outcome = await this.#raceWithDialog(targetId, () => this.#gateway.send(
        'Page.navigateToHistoryEntry',
        { entryId: history.entries[idx - 1].id },
        { targetId },
      ))
      if (outcome.interruptedByDialog) return true
      await sleep(120)
      if (!this.#gateway.getOpenDialog(targetId)) {
        await this.#gateway.refreshFrameTree(targetId).catch(() => {})
      }
      return true
    }
    return false
  }

  async screenshot(targetId, { format = 'jpeg', quality = 32, skipOwnershipCheck = false } = {}) {
    const res = await this.#gateway.send(
      'Page.captureScreenshot',
      { format, quality },
      { targetId, skipOwnershipCheck: skipOwnershipCheck === true },
    )
    return Buffer.from(res?.data ?? '', 'base64')
  }

  /**
   * Retry an action or element resolution while errors are classified as `transient`;
   * immediately abort on any `permanent` error (`StaleRef`, `AmbiguousTarget`, `Disabled`, `DialogOpen`, `UserInControl`).
   */
  async waitFor(targetId, targetOrFn, { timeoutMs = 5_000, intervalMs = 120, signal } = {}) {
    const deadline = Date.now() + Math.max(100, Math.min(timeoutMs, 30_000))
    let lastError = null
    while (Date.now() <= deadline) {
      if (signal?.aborted) {
        throw signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason || 'Aborted'))
      }
      try {
        if (typeof targetOrFn === 'function') {
          const val = await targetOrFn()
          if (val) return val
        } else {
          const resolved = await this.#resolver.resolve(targetId, targetOrFn)
          await this.#resolver.computeActionPoint(resolved, { checkClickability: false })
          return resolved
        }
      } catch (error) {
        if (!isTransientBrowserError(error)) throw error
        lastError = error
      }
      if (Date.now() + intervalMs > deadline) break
      await sleep(intervalMs)
    }
    throw lastError ?? new BrowserEngineError(
      BROWSER_ERROR_CODES.ELEMENT_NOT_FOUND,
      `Timed out waiting ${timeoutMs}ms for target.`,
      { retryability: 'transient' },
    )
  }
}
