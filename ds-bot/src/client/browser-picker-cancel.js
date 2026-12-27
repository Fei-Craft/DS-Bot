// Cancel any active in-page element picker cleanly without throwing.
// Kept in a standalone tiny module so eager action guards can allow picker teardown
// while Bot-locked without pulling the full picker script into cold-start bundles.
export const ELEMENT_PICKER_CANCEL_SCRIPT = `(() => {
  try {
    if (typeof window.__dsbPickerCancel === 'function') {
      window.__dsbPickerCancel();
      return true;
    }
  } catch {}
  return false;
})()`
