/**
 * 错误码 → 下一步动作的唯一事实来源。
 *
 * 各域原本各自设 suggestedAction，漏设时 agent 只看到一句报错，只能靠猜或换方案；
 * 这里给每个已知错误码一份默认动作，relay 转发扩展错误时兜底补全，
 * 各域自己写的更具体建议仍优先。
 */
interface ErrorAction {
  /** true 表示"等一会/检查后再试"通常有意义；false 表示重试同一命令只会得到同样结果 */
  retryable: boolean
  action: string
}

const GENERIC_ACTION: ErrorAction = {
  retryable: false,
  action:
    "Inspect 'status', 'command list' and the current page state before retrying, and keep using autobrowser rather than switching to another automation framework.",
}

/**
 * 命令级 deadline 超时的统一下一步动作：COMMAND_DEADLINE_EXCEEDED 与 legacy alias
 * COMMAND_TIMEOUT 共用同一份文案，避免两者在迁移期给出不同建议。
 */
const COMMAND_DEADLINE_ACTION =
  "The command reached its deadline while its result was still unknown. Run 'command status <id>', 'command list' and 'diagnose <id>' first, then inspect the page before deciding whether to continue; never replay side-effecting commands automatically."

export const ERROR_ACTIONS: Record<string, ErrorAction> = {
  AMBIGUOUS_FRAME: {
    retryable: false,
    action:
      'Point --frame at a frame that is unique in the tab (or read the top-level document); autobrowser will not guess between same-URL frames.',
  },
  AMBIGUOUS_TARGET: {
    retryable: false,
    action:
      "Use '--exact' for an exact text match, inspect ranked candidates with '--candidates <n>', pick one with '--position first|last|nth=N', or run 'find <strategy> <query> locate' and click the returned @eN ref. Re-running the same ambiguous query hits the same targets.",
  },
  BATCH_STEP_FAILED: {
    retryable: false,
    action:
      'Inspect the failed step in the response; the batch stopped there unless continueOnError was set.',
  },
  BATCH_SCREENSHOT_WRITE_FAILED: {
    retryable: false,
    action:
      'Check the screenshot output path, parent directory and write permissions. The browser already captured the screenshot; fix the path before running the batch again.',
  },
  BROWSER_CAPABILITY_UNSUPPORTED: {
    retryable: false,
    action:
      'Use a Chromium target or a command the current engine supports; capability rejection is not transient.',
  },
  CONTENT_SETTINGS_UNAVAILABLE: {
    retryable: false,
    action:
      'The extension does not hold the "contentSettings" permission yet or chrome.contentSettings is unavailable. Reload it from chrome://extensions and accept the new permission in the prompt (or run autobrowser extension reload), then retry the permission command.',
  },
  CONTENT_SETTINGS_OPERATION_FAILED: {
    retryable: false,
    action:
      'chrome.contentSettings rejected the rule for the target origin (unsupported pattern or permission name). Check the error details and --origin (http/https origin only); --reset restores the content type default rather than clearing all extension rules.',
  },
  PERMISSION_QUERY_FAILED: {
    retryable: false,
    action:
      'navigator.permissions.query failed for this permission name on the current page origin. Use standard web permission names (geolocation, notifications, camera, microphone, clipboard-read, persistent-storage) or use one of the contentSettings-backed permission names with --query.',
  },
  BOOKMARKS_UNAVAILABLE: {
    retryable: false,
    action:
      'The extension does not hold the "bookmarks" permission yet. Reload it from chrome://extensions and accept the new permission in the prompt, then retry the bookmark command.',
  },
  PROXY_UNAVAILABLE: {
    retryable: false,
    action:
      'The extension does not hold the "proxy" permission yet or chrome.proxy.settings is unavailable. Reload the extension from chrome://extensions, accept the new "proxy" permission in the prompt, then retry the proxy command.',
  },
  PROXY_READ_FAILED: {
    retryable: false,
    action:
      'Reading chrome.proxy.settings.get failed, so the proxy state is unknown. Confirm the "proxy" permission is granted and no browser policy blocks reading proxy settings, then retry proxy; do not automatically replay the command.',
  },
  NOTIFICATIONS_UNAVAILABLE: {
    retryable: false,
    action:
      'The extension does not hold the "notifications" permission yet or chrome.notifications is unavailable. Reload the extension from chrome://extensions, accept the new "notifications" permission in the prompt, then retry the notification command.',
  },
  NOTIFICATION_CREATE_FAILED: {
    retryable: false,
    action:
      "The notification create call failed or its result was unconfirmed, and the notification may already be showing. Run 'autobrowser notification list' to check the active notification ids before deciding whether to retry manually; never replay notification create automatically.",
  },
  NOTIFICATION_CLEAR_FAILED: {
    retryable: false,
    action:
      "A notification clear step failed or was only partially confirmed. Run 'autobrowser notification list' to check which notification ids are still active, then decide whether to retry manually; do not automatically replay notification clear.",
  },
  NOTIFICATION_LIST_FAILED: {
    retryable: false,
    action:
      'Reading the active notification list failed; no notification was changed. Check that the "notifications" permission is granted, then retry the notification list command manually.',
  },
  READING_LIST_UNAVAILABLE: {
    retryable: false,
    action:
      'The extension does not hold the "readingList" permission yet (requires Chrome 120+). Reload it from chrome://extensions and accept the new permission in the prompt, then retry the reading-list command.',
  },
  HISTORY_UNAVAILABLE: {
    retryable: false,
    action:
      'The extension does not hold the "history" permission yet. Reload it from chrome://extensions and accept the new permission in the prompt, then retry the history command.',
  },
  HISTORY_DELETE_FAILED: {
    retryable: false,
    action:
      "A history delete step failed (either the pre-delete existence check, so nothing was deleted yet, or the history.deleteUrl call with unconfirmed result). Check whether the URL is still in history with 'autobrowser history visits <url>' before deciding whether to retry; do not replay automatically.",
  },
  BROWSING_DATA_UNAVAILABLE: {
    retryable: false,
    action:
      'The extension does not hold the "browsingData" permission yet. Reload it from chrome://extensions and accept the new "browsingData" permission in the prompt, then retry the browsing-data command.',
  },
  BROWSING_DATA_REMOVE_FAILED: {
    retryable: false,
    action:
      'The removal failed, so the side effects are unknown. Reload the page or use eval to inspect the target site and check whether the data was already cleared before deciding whether to retry; do not blindly repeat the browsing-data remove command.',
  },
  SESSIONS_UNAVAILABLE: {
    retryable: false,
    action:
      'The extension does not hold the "sessions" permission yet. Reload it from chrome://extensions and accept the new "sessions" permission in the prompt, then retry the tab closed command.',
  },
  SESSION_RESTORE_FAILED: {
    retryable: false,
    action:
      "The restore did not succeed: the sessionId may be stale or was already consumed by a previous restore. Run 'tab closed list' to fetch the latest sessionId, then decide whether to retry; do not blindly repeat restore.",
  },
  TAB_GROUPS_UNAVAILABLE: {
    retryable: false,
    action:
      'The extension does not expose the tabGroups API yet. Reload the extension from chrome://extensions so the "tabGroups" permission declared in the manifest is granted, then retry the tab-group command.',
  },
  READING_LIST_WRITE_UNVERIFIED: {
    retryable: false,
    action:
      "Run 'reading-list get <url>' to check the actual stored entry before deciding whether to retry; do not blindly repeat the write.",
  },
  DOWNLOADS_UNAVAILABLE: {
    retryable: false,
    action:
      'The extension does not hold the "downloads" permission yet. Reload it from chrome://extensions and accept the new permission in the prompt, then retry the downloads command.',
  },
  DOWNLOAD_NOT_FOUND: {
    retryable: false,
    action:
      "Run 'downloads list' to confirm the Chrome download id; the id does not exist in the browser's download history.",
  },
  DOWNLOAD_INVALID_STATE: {
    retryable: false,
    action:
      "Run 'downloads list' to check the download's state, paused and canResume flags before retrying: pause needs state=in_progress with paused=false, resume needs a paused in_progress download or an interrupted download with canResume=true, cancel needs in_progress, and remove-file needs state=complete with the file still on disk (exists).",
  },
  DOWNLOAD_FILE_ERROR: {
    retryable: false,
    action:
      "Run 'downloads list' to check the download's state and exists flag: remove-file only works for state=complete downloads whose saved file still exists on disk; an already-deleted or interrupted download cannot be removed again.",
  },
  CLICK_NOT_READY: {
    retryable: true,
    action:
      'No mouse input was sent. Read details.delivery.reason (not_found, detached, disabled, not_visible, out_of_view, obstructed, unstable, page_changed), fix that condition, then retry; do not bypass readiness with a DOM click.',
  },
  CLICK_NOT_DELIVERED: {
    retryable: false,
    action:
      'The trusted pointer event landed on details.delivery.blocker instead of the target and was suppressed. Remove the covering element or target the correct element, then retry; autobrowser will not replay via DOM node.click().',
  },
  CLICK_DELIVERY_UNKNOWN: {
    retryable: false,
    action:
      "Mouse input was dispatched but no trusted pointerdown/mousedown proof was captured. Check 'status', 'command list' and the current page before deciding; never replay the click blindly.",
  },
  CLI_ERROR: {
    retryable: false,
    action:
      "Inspect 'status' and the current page state before retrying; keep using autobrowser rather than switching to another automation framework.",
  },
  CLI_INVALID_ARGUMENT: {
    retryable: false,
    action:
      "Run 'autobrowser help' to see the supported commands and global flags, then run the command again with a corrected value.",
  },
  CLI_UNKNOWN_COMMAND: {
    retryable: false,
    action:
      "Run 'autobrowser help' to list the available commands, then retry with an exact command name.",
  },
  DEBUGGER_ATTACH_BLOCKED: {
    retryable: true,
    action:
      "Chromium refused to attach the debugger because the tab's document embeds a frame from another extension. Reload the tab (or navigate it away) to leave the restricted document, then retry; or disable the extension that injects that frame. Do not replay side-effecting scripts before the debugger is attached again.",
  },
  DEBUGGER_DOMAIN_INIT_FAILED: {
    retryable: true,
    action:
      "A required CDP domain (Runtime/Console/Network/Page) failed to enable after attach; the extension rolled back the tab's ready state and issued debugger detach. Retry the command once; if it keeps failing, run 'tab detach' then 'tab attach' or reopen the tab in a clean session.",
  },
  INIT_SCRIPT_REPLAY_FAILED: {
    retryable: true,
    action:
      "An init script failed to replay on the fresh attach; the extension rolled back the tab's ready state and issued debugger detach. Retry the command once to replay on a new attach; if it keeps failing, inspect the scripts with 'script list' and remove the broken source with 'script remove <id>'.",
  },
  CDP_COMMAND_FAILED: {
    retryable: false,
    action:
      'Inspect the Playwright script and current page state; fix the failing browser operation before retrying.',
  },
  COLLECT_TASK_FAILED: {
    retryable: true,
    action:
      "Use the checkpoint in the response with 'collect resume <checkpoint.json>' instead of restarting from the first page.",
  },
  COLLECT_OUTPUT_CORRUPT: {
    retryable: false,
    action:
      "Repair or remove the malformed JSONL record in the collect output file, then run 'collect resume <checkpoint.json>' again; the checkpoint was not advanced.",
  },
  COLLECT_OUTPUT_MISSING: {
    retryable: false,
    action:
      'Restore the collect output file, or start a new collect run; resuming without it would silently restart from zero and lose the deduplication baseline.',
  },
  COLLECT_OUTPUT_TRUNCATED: {
    retryable: false,
    action:
      'The collect output file holds fewer records than the checkpoint; restore it from a backup, or start a new collect run, instead of resuming with a shorter output.',
  },
  COLLECT_FEED_SIGNATURE_UNAVAILABLE: {
    retryable: false,
    action:
      'The feed selector matched no visible card, so the pagination baseline could not be captured; fix feed.selector, then run collect resume again.',
  },
  INVALID_COLLECT_CHECKPOINT: {
    retryable: false,
    action:
      'Fix the collect checkpoint JSON (version, spec, status, nextUrl, nextPage, itemCount), or start a new collect run; do not guess the missing fields.',
  },
  COMMAND_CANCELLED: {
    retryable: false,
    action:
      "Run 'command list' to see what is still queued; the cancelled command may have partially run.",
  },
  COMMAND_DEADLINE_EXCEEDED: {
    retryable: false,
    action: COMMAND_DEADLINE_ACTION,
  },
  COMMAND_EXECUTION_UNKNOWN: {
    retryable: false,
    action:
      "The relay automatically waits for reconnection and queries error.details.commandId for a retained completed_late result. If the error persists, run 'command status <id>' and inspect the page; never replay side-effecting commands blindly.",
  },
  // legacy alias：新代码不再产出，仅为兼容保留；新码见 COMMAND_DEADLINE_EXCEEDED / PLAYWRIGHT_SCRIPT_TIMEOUT。
  // retryable 对齐第五波的安全语义："结果未知绝不自动重放"；action 与 COMMAND_DEADLINE_EXCEEDED 共用，
  // 避免旧码与新码给出相互矛盾的下一步动作。
  COMMAND_TIMEOUT: {
    retryable: false,
    action: COMMAND_DEADLINE_ACTION,
  },
  /**
   * Playwright 脚本桥自身的域内超时：等在途页面命令收尾超时 / 脚本执行超时。
   * 与命令级 deadline（COMMAND_DEADLINE_EXCEEDED）彻底分开：它只说明桥接等待或脚本预算耗尽，
   * 不代表整条命令的 relay deadline 到期。
   *
   * 中央表默认 retryable=true；playwright-runner.ts 的脚本执行超时（副作用可能已发生）
   * 继续显式覆盖为 false。action 沿用旧 COMMAND_TIMEOUT 文案：tab-run-lock 等未显式设置
   * suggestedAction 的域内超时路径依赖这里兜底，改文案会改变既有 CLI 提示。
   */
  PLAYWRIGHT_SCRIPT_TIMEOUT: {
    retryable: true,
    action:
      "Read error.details.commandId and run 'command status <id>' first: the browser operation may still be finishing. Then inspect 'status'/'command list' and the page before retrying.",
  },
  EVALUATION_TIMEOUT: {
    retryable: false,
    action:
      'The evaluation hit its timeout. Internal probes only return this error; an explicit eval may additionally have been terminated (Runtime.terminateExecution) after already producing side effects such as clicks, writes or network calls. Inspect the page and command history before deciding whether to continue, and do not replay the same script unchanged. Split complex eval into smaller steps, pass complex source with --file or --stdin, and raise --timeout-ms only for a known long-running read-only task. Do not sleep via setTimeout inside eval: background tabs throttle page timers and page reloads leave promises pending forever; use separate wait commands instead.',
  },
  ELEMENT_NOT_FOUND: {
    retryable: true,
    action:
      "Check the selector and selected frame, or use 'wait <selector> --timeout-ms <ms>' if the element has not rendered yet.",
  },
  SCREENSHOT_ELEMENT_OUT_OF_VIEW: {
    retryable: false,
    action:
      "The target element has no visible intersection with the viewport after scrollIntoView (it may be offscreen, inside an offscreen scroll container or collapsed). Scroll it into view with scrollintoview or activate/scroll the tab, then retry screenshot; for tall containers capture the visible viewport with plain 'screenshot <path>' instead of a huge --element clip.",
  },
  EVAL_RESULT_TOO_LARGE: {
    retryable: false,
    action:
      "Set '--max-result-bytes', or narrow the script so it returns less data (return only the fields you need, aggregate in the page, or paginate with --offset/--limit).",
  },
  /**
   * eval 返回值本身可 JSON 化，但结构超过了有界预检的预算（嵌套过深或访问的值/键太多）。
   * 与 EVAL_RESULT_UNSERIALIZABLE（循环引用 / BigInt）和 EVAL_RESULT_TOO_LARGE（字节预算）分开：
   * 脚本已经执行过、结果已定，原样重跑只会得到同样的图，不能自动重放。
   */
  EVAL_RESULT_TOO_COMPLEX: {
    retryable: false,
    action:
      'The eval script ran and its return value is JSON-serializable, but the value graph is too large or too deeply nested for the bounded precheck (see details.maxVisits / details.maxDepth). Return a smaller shape: pick only the fields you need, aggregate or paginate in the page with --offset/--limit, or flatten deeply nested structures; re-running the same script produces the same graph, so do not replay it unchanged.',
  },
  /**
   * eval 返回值无法 JSON 化（循环引用或 BigInt）。
   * 与 EVAL_RESULT_TOO_LARGE（字节预算）和 EVAL_RESULT_TOO_COMPLEX（结构过于复杂）分开：
   * 脚本已经执行过，原样重跑只会得到同样的不可序列化返回值，不能自动重放。
   */
  EVAL_RESULT_UNSERIALIZABLE: {
    retryable: false,
    action:
      'The eval script ran, but its return value cannot be serialized as JSON (circular reference or BigInt). Return only JSON-safe primitives (string, number, boolean, null) or build a JSON string in the page with JSON.stringify(...) and return that string; re-running the same script produces the same unserializable value, so do not replay it unchanged.',
  },
  EVAL_CONTEXT_DESTROYED: {
    retryable: false,
    action:
      "The page navigated or the tab closed. Confirm the new page with 'get url' and 'wait', then rerun eval; do not replay scripts with side effects.",
  },
  EXTENSION_DISCONNECTED: {
    retryable: true,
    action:
      "Wait for the extension to reconnect ('status'), then confirm the target with 'tab list' before retrying.",
  },
  FILE_UPLOAD_ERROR: {
    retryable: false,
    action: 'Check the file path, size limits and that the target input accepts uploads.',
  },
  HAR_CAPTURE_BUSY: {
    retryable: true,
    action:
      'Wait for the active capture owner to finish. Only if this workflow owns that capture, stop it with network har stop --capture-id <id> before starting another; never stop a capture owned by another workflow.',
  },
  INVALID_ACTION: {
    retryable: false,
    action: "See 'autobrowser help <command>' for supported actions.",
  },
  INVALID_COMMAND_ARGS: {
    retryable: false,
    action: "See 'autobrowser help <command>' for supported options and value ranges.",
  },
  INVALID_CURSOR: {
    retryable: false,
    action:
      'Restart the list query without cursor or with the original filters, then use its nextCursor.',
  },
  INVALID_DEVICE_PRESET: {
    retryable: false,
    action: "Use a documented device preset, or 'set device --reset' to clear overrides.",
  },
  INVALID_EXTRACT_SPEC: {
    retryable: false,
    action:
      'Fix the extract spec JSON: itemSelector plus fields:{name:{selector?, attr?, type?, required?}}; type must be one of text|string|number|boolean|url|html.',
  },
  RECIPE_NOT_FOUND: {
    retryable: false,
    action:
      "Run 'recipe list' to see saved recipes, or save one with 'recipe save <name> <spec.json>' before running it again.",
  },
  RECIPE_ALREADY_EXISTS: {
    retryable: false,
    action:
      'Re-run with --force to overwrite the saved recipe, or choose a different recipe name; the existing file was left untouched.',
  },
  INVALID_RECIPE_SPEC: {
    retryable: false,
    action:
      'Fix the recipe spec JSON: {name, description?, entryUrl (http/https), params:[{name,description,required?}], script (non-empty, <=256KiB), lastVerified? (ISO timestamp)}; name must be a lowercase slug matching the file name.',
  },
  RECIPE_ARGUMENTS_INVALID: {
    retryable: false,
    action:
      "Pass every required parameter (non-empty) as --arg key=value or --args-json, or update the recipe's params declaration before retrying.",
  },
  FIELD_REQUIRED_MISSING: {
    retryable: false,
    action:
      "The required field was empty on that row: relax 'required' in the spec, or fix the field selector so it matches the rendered markup.",
  },
  FIELD_TYPE_INVALID: {
    retryable: false,
    action:
      "The value did not match the field type: fix the selector/attr, or set the field type to 'text' to keep the raw value.",
  },
  MODAL_OPEN: {
    retryable: false,
    action: "Handle the dialog first: 'dialog status', 'dialog accept' or 'dialog dismiss'.",
  },
  NAVIGATION_FAILED: {
    retryable: false,
    action:
      "Re-navigate to the intended URL ('goto <url>' or 'reload'), confirm the result with 'get url', then retry; retrying on the error page repeats the same failure.",
  },
  NETWORK_DATA_NOT_FOUND: {
    retryable: false,
    action: 'Check the request chain with network requests first; do not fabricate DOM results.',
  },
  NOT_FOUND: {
    retryable: false,
    action: "Refresh 'snapshot' or 'tab list' to confirm what currently exists.",
  },
  PAGE_SCRIPT_ACTIVE: {
    retryable: true,
    action:
      'Wait for the Playwright script to finish, or target a different tab with --tab before retrying.',
  },
  PAGE_EVALUATION_EXCEPTION: {
    retryable: false,
    action:
      "Inspect the script with 'console' / 'errors' and the page state; fix the script instead of switching frameworks. If the script was passed inline via --expr or a positional argument and contains $variables (like $options), backticks or quotes, the shell may have expanded them before autobrowser saw the script; pass it with eval --stdin (heredoc) or eval --file <path> instead.",
  },
  RESPONSE_TOO_LARGE: {
    retryable: false,
    action:
      'Reduce the result size (limit, page size, or narrower output) instead of retrying unchanged.',
  },
  SCRIPT_FILE_STALE: {
    retryable: false,
    action:
      'The --file script on disk did not match --file-mtime or --file-max-age-ms (a previous write may have been rejected or the file is old). Re-write/read the script file to confirm its contents, then pass the fresh mtime or relax the age budget; do not retry unchanged.',
  },
  SESSION_DATA_LOCKED: {
    retryable: true,
    action: 'Close the browser using that profile, then retry; do not force-delete the directory.',
  },
  STALE_CURSOR: {
    retryable: false,
    action:
      'Restart the list query without cursor; the previous continuation point no longer exists.',
  },
  STALE_READ_CURSOR: {
    retryable: false,
    action:
      'Run read_page again without --cursor: the page or capture changed, and the old cursor must not be replayed against new content.',
  },
  PDF_UNAVAILABLE: {
    retryable: false,
    action:
      'Open the PDF in a top-level tab and run read_page again; autobrowser never falls back to reading the viewer chrome as if it were the PDF text.',
  },
  STALE_ELEMENT_REF: {
    retryable: false,
    action: "Run 'snapshot' again; the page moved to a new epoch.",
  },
  STALE_REQUEST_REF: {
    retryable: false,
    action: 'Run network requests again and use a ref from the current result.',
  },
  STALE_FEED_STATE: {
    retryable: false,
    action:
      'The page navigated during collection: re-run it on the current page and do not merge old cards.',
  },
  STALE_FRAME_REF: {
    retryable: false,
    action: "Run 'snapshot' again; the frame list changed with the page epoch.",
  },
  STALE_MEDIA_STATE: {
    retryable: false,
    action: "Re-run 'media list' on the current page and use the returned index/epoch.",
  },
  STALE_REFERENCE: { retryable: false, action: "Run 'snapshot' to get fresh references." },
  STALE_TAB_HANDLE: {
    retryable: false,
    action: "Run 'tab list' to see live handles; a closed tab cannot be recovered.",
  },
  TAB_BUSY: {
    retryable: true,
    action:
      "Choose an attachable tab from 'tab list', or ask the owning workspace to detach it; do not force ownership.",
  },
  TAB_NOT_ATTACHED: {
    retryable: false,
    action: "Run 'tab attach <tN>' from the current workspace before operating this tab.",
  },
  /**
   * Chromium 只在扩展被真实用户调用过的标签页上允许 tabCapture（activeTab 前置条件）。
   * 单独一个错误码而不是透传 Chromium 原文：用户要做的动作只有一个（在目标标签页点一次
   * 扩展图标），agent 需要稳定码来识别这种失败并给出该动作，而不是把
   * "Extension has not been invoked for the current page..." 原样抛给用户。
   * 该错误在录制开始前抛出（getMediaStreamId 阶段，还没有建立录制会话或开始采集），
   * 重试只需要用户先点图标，所以 retryable=true，不违反「结果未知绝不自动重放」。
   */
  VIDEO_TAB_NOT_INVOKED: {
    retryable: true,
    action:
      "Click the autobrowser toolbar icon on the target tab (the page to record) so Chromium grants the activeTab permission, then retry 'video start'. If the icon is not pinned to the toolbar, open the Extensions (puzzle) menu and click autobrowser there; script injection and chrome.action.openPopup() do not count as a user invocation.",
  },
  WORKSPACE_IDENTITY_UNAVAILABLE: {
    retryable: false,
    action:
      'Set AUTOBROWSER_CALLER_ID to a stable caller identity, or pass --workspace <id> explicitly.',
  },
  WORKSPACE_READONLY: {
    retryable: false,
    action: 'Use an observation command, or reattach the tab without readonly mode.',
  },
  WORKSPACE_REQUIRED: {
    retryable: false,
    action: 'Set AUTOBROWSER_WORKSPACE=auto or pass --workspace <id>.',
  },
  WORKSPACE_TARGET_REQUIRED: {
    retryable: false,
    action: "Run 'tab attach <tN>' to reuse a page or 'tab new [url]' to create one.",
  },
  WORKSPACE_STORAGE_UNAVAILABLE: {
    retryable: true,
    action:
      'Extension storage.local failed to read or write. Retry the workspace command once storage recovers; autobrowser refuses to overwrite saved ownership before a successful load.',
  },
  NETWORK_INTERCEPTION_REFRESH_FAILED: {
    retryable: true,
    action:
      'A Fetch.enable/Fetch.disable command failed on at least one target tab; the route change was not applied. Check debugger attachment with tab list / status, then retry network route or unroute.',
  },
  UNAUTHORIZED: {
    retryable: false,
    action: "Run 'autobrowser connect' so the CLI and relay share the current token.",
  },
  WAIT_NOT_CONFIRMED: {
    retryable: true,
    action:
      'The condition may still become true: check the page, then retry with a longer timeout only if it is genuinely slow. If this came from goto/open --wait-for, the navigation may already have completed (see error.details.navigationCommitted / observedUrl); check the page before repeating goto/reload and consider another wait condition such as text.',
  },
  WEBMCP_AMBIGUOUS_TOOL: {
    retryable: false,
    action:
      "Pick a tool by frame id from 'webmcp list' with --frame; do not guess between same-named tools.",
  },
  WEBMCP_UNSUPPORTED: {
    retryable: false,
    action:
      'Use a browser/frame that supports WebMCP; autobrowser will not fall back to arbitrary eval.',
  },
  WITHIN_SCOPE_NOT_FOUND: {
    retryable: false,
    action:
      'The --within layer matched nothing inside its parent. Check error.details.layer/selector and confirm that container is actually rendered there; do not drop the layer to widen the scope silently.',
  },
  WITHIN_SCOPE_AMBIGUOUS: {
    retryable: false,
    action:
      'The --within container matched several elements. Narrow error.details.selector (or pass an @eN ref from snapshot) so every layer resolves to exactly one container before retrying.',
  },
  WITHIN_SCOPE_ESCAPE: {
    retryable: false,
    action:
      'The layer target exists only outside the previous container. Order --within layers outermost-to-innermost and keep each target inside its parent; autobrowser will not escape the container for you.',
  },
  BROWSER_DRIVER_UNAVAILABLE: {
    retryable: true,
    action:
      "Start the WebDriver driver on the configured port (geckodriver for Firefox; safaridriver with Safari's Develop > Allow Remote Automation for Safari/WebKit), confirm it is reachable, then rerun the WebDriver command.",
  },
  CDP_DEADLINE_EXCEEDED: {
    retryable: false,
    action:
      "The CDP command may still complete after the deadline. Run 'command status <id>', 'command list' and 'diagnose <id>' and inspect the current page before deciding; do not replay clicks, navigation or other side-effecting commands blindly.",
  },
  COMMAND_FAILED: {
    retryable: false,
    action:
      "The command failed without a more specific error code, so its effects are unknown. Run 'command list' and 'status', inspect the response details and the current page before deciding whether to retry; never replay side-effecting commands automatically.",
  },
  DIAGNOSE_COMMAND_NOT_FOUND: {
    retryable: true,
    action:
      "Run 'command status <id>' and 'command list' first: the command may still be queued, or its history entry was evicted from the bounded list. Retry 'diagnose <id>' only after confirming the id; do not guess a replacement.",
  },
  DOWNLOAD_HTTP_ERROR: {
    retryable: false,
    action:
      'Check details.status and details.sourceUrl: a 404/410 signed link is expired or already consumed, so reopen the original page or /dl/ URL for a fresh link; for other HTTP errors fix the source URL or page access, then retry the download deliberately.',
  },
  DOWNLOAD_TIMEOUT: {
    retryable: false,
    action:
      'Check details.stage, receivedBytes and uploadedBytes: bytes may already have been uploaded. Retry the original download URL with a larger --timeout-ms, or obtain a fresh signed link from the original page instead of reusing an expired final URL.',
  },
  EXTENSION_COMMAND_ERROR: {
    retryable: false,
    action:
      "The extension failed without a specific error code, so its effects are unknown. Inspect 'status', 'command list', the error details and the current page before deciding whether to retry; do not replay side-effecting commands automatically.",
  },
  EXTENSION_ERROR: {
    retryable: false,
    action:
      "Check that the extension is connected and the target tab is still attached with 'status' and 'tab list'; reconnect with 'autobrowser connect' if needed, and inspect the page before retrying. Do not blindly repeat side-effecting commands.",
  },
  EXTENSION_NOT_FOUND: {
    retryable: false,
    action:
      "Run 'autobrowser extension list' to confirm installed extension ids, then use an installed id (or load the extension) before retrying.",
  },
  EXTENSION_RELOAD_FAILED: {
    retryable: false,
    action:
      "The extension was disabled and re-enabling it failed, so it may be left disabled. Open chrome://extensions (or edge://extensions), check its state, enable it with 'autobrowser extension enable <id>' or reload it manually, then confirm the extension reconnects before continuing.",
  },
  EXTENSION_RELOAD_UNSUPPORTED: {
    retryable: true,
    action:
      "Reload store-installed or policy-managed extensions manually from chrome://extensions or edge://extensions; a disabled extension must be enabled first with 'autobrowser extension enable <id>', and only development-mode unpacked extensions can be reloaded by autobrowser. After fixing that, retry.",
  },
  EXTENSION_SELF_DISABLE: {
    retryable: false,
    action:
      'autobrowser will not disable itself because that would cut the relay. Disable or remove the autobrowser extension manually from chrome://extensions or edge://extensions if you really need to.',
  },
  EXTENSION_SELF_UNINSTALL: {
    retryable: false,
    action:
      'autobrowser will not uninstall itself because that would cut the relay and the control channel. Uninstalling the autobrowser bridge is irreversible; remove it manually from chrome://extensions or edge://extensions only if you really need to.',
  },
  EXTENSION_UNINSTALL_UNSUPPORTED: {
    retryable: false,
    action:
      'This extension is protected by browser policy or marked as non-disableable, so autobrowser cannot uninstall it. Remove it through your browser policy or the extension management page (chrome://extensions or edge://extensions); autobrowser uninstall cannot bypass that restriction.',
  },
  EXTENSION_UNINSTALL_FAILED: {
    retryable: false,
    action: '未能打开卸载确认页，尚未执行卸载；请重试一次，或手动到 chrome://extensions 移除该扩展',
  },
  FRAME_NOT_FOUND: {
    retryable: false,
    action:
      "Run 'snapshot' or 'webmcp list' to get the current frame ids and selectors, then pass a valid --frame value; the requested frame does not exist in this tab.",
  },
  INVALID_COLLECT_SPEC: {
    retryable: false,
    action:
      'Fix the collect spec JSON: make the output path differ from the checkpoint path and correct the mode-specific fields, then rerun collect with the corrected spec.',
  },
  INVALID_COMMAND_RESULT: {
    retryable: false,
    action:
      "The underlying command returned an unexpected response shape. Run 'command list' and 'command status <id>' and check 'status' before retrying; do not assume the command had no effect.",
  },
  INVALID_SESSION_NAME: {
    retryable: false,
    action:
      'Pass a session name that starts with a letter or digit and contains only letters, digits, dots, underscores or hyphens (max 64 chars); the default session and an empty name cannot be used here.',
  },
  SESSION_EXISTS: {
    retryable: true,
    action:
      'A session with this name already exists. Reuse it with --session <name>, or create the new one under a different name.',
  },
  SESSION_NOT_FOUND: {
    retryable: false,
    action:
      "Run 'session list' to see existing sessions or 'session create <name>' first, then rerun the command with a valid named session.",
  },
  SESSION_PORT_UNAVAILABLE: {
    retryable: true,
    action:
      'Pick a relay port and an IPC port that are free and different from each other (or omit --relay-port/--ipc-port to let autobrowser choose free ports), then retry session create.',
  },
  TRACING_ACTIVE: {
    retryable: true,
    action:
      "Tracing is already active for this tab. Stop it with 'tracing stop' (and save the current trace) before starting a new run.",
  },
  TRACING_DETACHED: {
    retryable: false,
    action:
      "The debugger detached while tracing, so the trace is incomplete. Check 'tab list' and 'status', reattach the tab, then start a new tracing run; do not treat the previous trace as complete.",
  },
  TRACING_ERROR: {
    retryable: false,
    action:
      "Check 'tab list' and 'status' for the debugger attachment and the current page, then start a new tracing run if needed; the previous tracing result is not usable.",
  },
  TRACING_NOT_STARTED: {
    retryable: true,
    action:
      "No trace is active for this tab. Start tracing first with 'tracing start', then retry 'tracing stop'.",
  },
  TRACING_TIMEOUT: {
    retryable: false,
    action:
      "Check 'tab list' and the debugger attachment and let the page settle, then start a fresh tracing run (or reduce the captured activity) instead of assuming the timed-out trace is complete.",
  },
  VIDEO_ACTIVE: {
    retryable: true,
    action:
      "A recording is already active for this tab. Stop it with 'video stop' and save the result before starting a new recording.",
  },
  VIDEO_DETACHED: {
    retryable: false,
    action:
      "The tab detached during recording, so the captured video may be partial. Check 'video status' and 'tab list', confirm whether a result was saved, then start a new recording only after deciding; do not assume the detached recording completed.",
  },
  VIDEO_ERROR: {
    retryable: false,
    action:
      "Check 'video status', 'tab list' and the extension connection: a recording may have started or partial data may exist. Stop or discard the old session before starting a new recording, and do not replay side-effecting page actions blindly.",
  },
  VIDEO_NOT_STARTED: {
    retryable: true,
    action:
      "No recording is active for this tab. Start one first with 'video start', then retry the video stop/chapter/callout operation.",
  },
  WEBDRIVER_COMMAND_ERROR: {
    retryable: false,
    action:
      'Inspect details.error, details.status and the browser/driver state; the WebDriver command may have partially executed. Fix the cause before retrying, and do not replay side-effecting commands blindly.',
  },
  WEBDRIVER_PROTOCOL_ERROR: {
    retryable: false,
    action:
      'The WebDriver driver returned an invalid protocol response. Check that the driver is healthy and returning WebDriver JSON (details.status/body), restart the driver or session if needed, then retry.',
  },
  WEBDRIVER_SESSION_INVALID: {
    retryable: true,
    action:
      'The stored WebDriver session is no longer valid and the failed command did not run. Rerun the command to start a new session; the previous browser window and its state are gone.',
  },
  WEBMCP_EVALUATION_ERROR: {
    retryable: false,
    action:
      'Inspect the evaluation exception and the current page; a WebMCP tool call may already have had side effects. Fix the frame/tool or page state before retrying, and do not blindly replay the call.',
  },
  WEBMCP_FRAME_ERROR: {
    retryable: false,
    action:
      "Check details.errors, 'tab list' and 'snapshot': confirm the selected frame exists and the tab is attached, choose a frame that supports WebMCP, then retry 'webmcp list'.",
  },
  WEBMCP_TOOL_ERROR: {
    retryable: false,
    action:
      'Inspect details (the untrusted tool error) and the input arguments; the tool may have partially executed. Fix the input, tool or page state before retrying, and never blindly replay the tool call.',
  },
  WEBMCP_TOOL_NOT_FOUND: {
    retryable: false,
    action:
      "Run 'webmcp list' to refresh the available tools for the selected frame, then call an exact tool name from that list.",
  },
  QUALITY_GATE_FAILED: {
    retryable: false,
    action:
      'Inspect details.expect and details.actual: fix the collected/extracted data or relax the expect assertions, then rerun or resume; retrying the same command unchanged will fail the same gate.',
  },
  RESPONSE_TRANSFER_ERROR: {
    retryable: false,
    action:
      "Check 'status' and 'command list', reconnect or update both the relay and the extension, then request the result again; inspect the page before retrying side-effecting commands.",
  },
}

/** 未知错误码也要给出"先查状态再决定"的通用动作，不能让 agent 只看到一句报错 */
export function describeErrorCode(code: string | null | undefined): ErrorAction | null {
  if (typeof code !== 'string' || !code) {
    return null
  }
  return ERROR_ACTIONS[code] || GENERIC_ACTION
}

/**
 * 命令级 deadline 超时的稳定错误码（relay 与扩展共用）。
 *
 * 超时意味着命令可能已经发出、结果未知：按仓库约定绝不自动重放，
 * 因此必须保持 retryable=false，只提供"先核对现场"的下一步动作。
 */
export const COMMAND_DEADLINE_EXCEEDED = 'COMMAND_DEADLINE_EXCEEDED'

/**
 * Playwright 脚本桥自身的域内超时错误码（等在途页面命令收尾超时 / 脚本执行超时）。
 *
 * 与命令级 deadline（COMMAND_DEADLINE_EXCEEDED）彻底分开：避免把桥接等待或脚本预算
 * 误判成整条命令的 relay deadline 到期。旧码 COMMAND_TIMEOUT 仅作为 legacy alias 保留。
 */
export const PLAYWRIGHT_SCRIPT_TIMEOUT = 'PLAYWRIGHT_SCRIPT_TIMEOUT'
