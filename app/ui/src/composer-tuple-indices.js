// Zero-runtime-overhead named tuple indices for internal composer hook contracts.
// Exported as primitive numeric constants so Vite/Rolldown constant-folds every access
// into a literal index (0 bytes added to the eager JS bundle), while keeping cross-module
// reads/writes self-documenting and statically verified against each hook's return tuple.

// useComposerDrafts() return tuple (`dr`)
export const DR_TEXT = 0
export const DR_SET_TEXT = 1
export const DR_TEXT_REF = 2
export const DR_SET_CARET = 3
export const DR_QUOTES = 4
export const DR_QUOTES_REF = 5
export const DR_NOTE_TEXT_EDIT = 6
export const DR_REMOVE_QUOTE = 7
export const DR_UPDATE_QUOTE_NOTE = 8
export const DR_INPUT_ACTIONS = 9
export const DR_CARET = 10
export const DR_SET_QUOTES = 11
export const DR_EDIT_SEQ_REF = 12
export const DR_TEXT_EDIT_SEQ_REF = 13
export const DR_HYDRATED_CHAT_REF = 14
export const DR_VIEW_REF = 15
export const DR_SKIP_NEXT_SAVE_REF = 16
export const DR_SYNC_SAVED_QUOTES = 17
export const DR_PERSIST_CURRENT_QUOTES = 18

// useComposerAttachments() return tuple (`att`)
export const ATT_ITEMS = 0
export const ATT_ITEMS_REF = 1
export const ATT_ZOOMED = 2
export const ATT_SET_ZOOMED = 3
export const ATT_REMOVE = 4
export const ATT_RETRY = 5
export const ATT_PUT_BACK_PASTE = 6
export const ATT_ON_FILE_PICK = 7
export const ATT_ON_PASTE = 8
export const ATT_SET_ITEMS = 9
export const ATT_SEQ_REF = 10
export const ATT_OWNED_URLS_REF = 11
export const ATT_UPLOAD_PROMISES_REF = 12
export const ATT_UPLOAD_RESULTS_REF = 13
export const ATT_UPLOAD_TOKENS_REF = 14
export const ATT_ABORT_ALL_UPLOADS = 15
export const ATT_ABORT_UPLOAD = 16
export const ATT_START_UPLOAD = 17
export const ATT_START_UPLOAD_REF = 18
export const ATT_BUILD_ENTRIES = 19

// useComposerFailedSends() return tuple (`fs`)
export const FS_ITEMS = 0
export const FS_RETRY = 1
export const FS_RESTORE = 2
export const FS_REMOVE = 3
export const FS_SYNC_CURRENT_CHAT = 4
export const FS_PUSH = 5

// useComposerClassicControls() return tuple (`cl`)
export const CL_CONTROLS = 0
export const CL_SET_CONTROLS = 1
export const CL_RUN_COMMAND = 2
export const CL_OPEN_MODEL_REF = 3
export const CL_OPEN_PERMISSION_REF = 4
export const CL_FEEDBACK_OPEN = 5
export const CL_SET_FEEDBACK_OPEN = 6
export const CL_FEEDBACK_BUSY = 7
export const CL_FEEDBACK_ERROR = 8
export const CL_SET_FEEDBACK_ERROR = 9
export const CL_SUBMIT_FEEDBACK = 10
export const CL_COMMAND_NOTICE = 11
export const CL_SET_COMMAND_NOTICE = 12
export const CL_MENU_ITEMS = 13
export const CL_CLAMPED_MENU_INDEX = 14
export const CL_SET_MENU_INDEX = 15
export const CL_MENU_OPEN_REF = 16
export const CL_MENU_LABEL = 17
export const CL_MENU_BREADCRUMB = 18
export const CL_CLOSE_MENU = 19
export const CL_RESET_MENU_STATE = 20
export const CL_SELECT_MENU_ITEM = 21
export const CL_COMMANDS_REF = 22
export const CL_COMMANDS_LOADED_FOR_REF = 23
export const CL_RUNNING_COMMAND_FOR_REF = 24
export const CL_ENSURE_COMMANDS = 25
export const CL_OPEN_MODEL_PICKER = 26
export const CL_OPEN_PERMISSION_PICKER = 27
export const CL_OPEN_FILE_PICKER = 28
export const CL_OPEN_SESSION_FEEDBACK = 29

// submitCtx tuple (`ctx`)
export const CTX_RT = 0
export const CTX_SESSION_ID = 1
export const CTX_CHAT_ID = 2
export const CTX_DRAFT_SCOPE_ID = 3
export const CTX_CHAT_KEY = 4
export const CTX_DISABLED = 5
export const CTX_IS_AGENT_CHAT = 6
export const CTX_ACTIONS = 7
export const CTX_ON_SEND = 8
export const CTX_SET_ERROR = 9
export const CTX_DR = 10
export const CTX_ATT = 11
export const CTX_FS = 12
export const CTX_CL = 13
