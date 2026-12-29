/**
 * Nexus IPC contract — shared type definitions for the frontend/backend boundary.
 *
 * These are TYPE-ONLY declarations imported via `import type { ... } from "@shared/ipc-contract"`
 * from both `renderer/` and `main/`. They document every channel's request/response shape.
 *
 * Channels are grouped below. invoke = ipcMain.handle (request/response via
 * window.nexusAPI.ipc.invoke). event↓ = backend→renderer via webContents.send
 * (subscribe with ipc.on). event↑ = renderer→backend via ipc.send (ipcMain.on).
 */
import type { DesktopProblem, DisplayResolution } from "./display-resolution";
import type { PreferencesPatch } from "./preferences";
import type { MacroStep } from "./macros";

// ── Domain models ────────────────────────────────────────────────────────

/**
 * sftp/ftp/ftps/ssh are file-transfer protocols (browse + optional terminal);
 * rdp is a display protocol (renders a remote desktop, no file browsing);
 * mosh, telnet and serial are terminal-only (no file browsing) — see
 * SessionInfo.kind. A serial profile keeps its device path in `host` and its
 * speed in baud in `port`.
 */
export type Protocol = "sftp" | "ftp" | "ftps" | "ssh" | "rdp" | "vnc" | "mosh" | "telnet" | "serial";
/**
 * "agent" signs in with the running SSH agent: $SSH_AUTH_SOCK, or the 1Password agent socket
 * (~/Library/Group Containers/2BUA8C4S2C.com.1password/t/agent.sock) when that exists. For every
 * type, a keyboard-interactive challenge from the server (MFA/OTP codes) is answered by asking the
 * user through auth:prompt; for "password" the saved password answers a lone "Password:" prompt.
 */
export type AuthType = "password" | "key" | "agent";

/**
 * A bastion/jump host a connection tunnels through (ProxyJump-style): SshSession
 * connects to this host first, then opens the real target connection through a
 * `forwardOut` channel over it. Reuses the same auth/secret shape as
 * ConnectionProfile rather than a separate model.
 */
export interface JumpHost {
  host: string;
  port: number;
  username: string;
  authType: AuthType;
  /** Absolute path to a private key file when authType === "key". */
  privateKeyPath?: string | null;
  /** safeStorage-encrypted base64 (password OR key passphrase). NEVER sent to renderer. */
  secret?: string | null;
}

export type JumpHostDTO = Omit<JumpHost, "secret"> & { hasSecret: boolean };

export type JumpHostInput = Omit<JumpHost, "secret"> & {
  /** Plaintext secret to encrypt & store; omit to leave an existing secret unchanged. */
  secret?: string | null;
};

/** A saved connection profile, as persisted on disk (backend-only — includes secret). */
export interface ConnectionProfile {
  id: string;
  name: string;
  protocol: Protocol;
  host: string;
  port: number;
  username: string;
  authType: AuthType;
  /** Absolute path to a private key file when authType === "key". */
  privateKeyPath?: string | null;
  folderId?: string | null;
  tags: string[];
  defaultRemotePath?: string | null;
  color?: string | null;
  /** epoch ms of the last successful session:connect against this profile; null/undefined if never connected. */
  lastConnectedAt?: number | null;
  /** epoch ms this profile was last created/edited. Optional so profiles saved before cross-device sync existed still parse; treated as 0 (oldest possible) when absent. Stamped by connection-store.ts on every create/update — see connection-sync-service.ts for how it drives last-write-wins conflict resolution. */
  updatedAt?: number;
  /** safeStorage-encrypted base64 (password OR key passphrase). NEVER sent to renderer. */
  secret?: string | null;
  /** Only meaningful for sftp/ssh — SshSession tunnels the connection through this host when set. */
  jumpHost?: JumpHost | null;
  /** sftp/ssh only — forward SSH_AUTH_SOCK so remote commands (git pull, sudo chains) can use local agent keys. */
  agentForward?: boolean;
  /** sftp/ssh only — forward X11 so remote GUI apps open in XQuartz (see main/services/x11.ts). */
  x11Forward?: boolean;
  /** sftp/ssh only — command(s) auto-typed into the terminal once a shell opens on this connection, one per line. */
  onConnectCommand?: string | null;
}

/** Renderer-facing profile: secret stripped, replaced by a boolean flag. */
export type ConnectionProfileDTO = Omit<ConnectionProfile, "secret" | "jumpHost"> & {
  hasSecret: boolean;
  jumpHost?: JumpHostDTO | null;
};

/** Fields the renderer sends when creating/updating a profile. */
export type ConnectionInput = Omit<ConnectionProfile, "id" | "secret" | "jumpHost"> & {
  /** Plaintext secret to encrypt & store; omit to leave an existing secret unchanged. */
  secret?: string | null;
  jumpHost?: JumpHostInput | null;
};

export interface Folder {
  id: string;
  name: string;
  parentId?: string | null;
  /** epoch ms this folder was last created/renamed. Optional for the same reason as ConnectionProfile.updatedAt; see connection-sync-service.ts. */
  updatedAt?: number;
}

/** A file/directory entry in either the local or remote pane. */
export interface FsEntry {
  name: string;
  path: string;
  isDir: boolean;
  size: number;
  /** epoch ms */
  mtime: number;
  /** e.g. "rwxr-xr-x" when known */
  permissions?: string;
  /** true when the entry is a symbolic link */
  symlink?: boolean;
}

export interface DirListing {
  path: string;
  entries: FsEntry[];
}

export interface LocalRoots {
  home: string;
  volumes: FsEntry[];
}

export type TransferDirection = "upload" | "download";
/**
 * "paused": interrupted before it finished (connection closed, app quit). "conflict": a retry found the
 * source or destination isn't as it was, and waits for the user. Neither is running; both can be retried.
 */
export type TransferStatus = "queued" | "active" | "paused" | "conflict" | "done" | "error" | "canceled";

// ── Connections (invoke) ──────────────────────────────────────────────────

export interface ConnectionsListResult {
  profiles: ConnectionProfileDTO[];
  folders: Folder[];
}

// connections:list                    → ConnectionsListResult
// connections:get      { id }         → ConnectionProfileDTO | null
// connections:create   { input }      → ConnectionProfileDTO
// connections:update   { id, patch }  → ConnectionProfileDTO
// connections:delete   { id }         → { ok: true }
// connections:moveToFolder { id, folderId } → ConnectionProfileDTO
// folders:create       { name, parentId? } → Folder
// folders:rename       { id, name }   → Folder
// folders:delete       { id }         → { ok: true }

export interface ConnectionsGetRequest {
  id: string;
}
export interface ConnectionsCreateRequest {
  input: ConnectionInput;
}
export interface ConnectionsUpdateRequest {
  id: string;
  patch: Partial<ConnectionInput>;
}
export interface ConnectionsDeleteRequest {
  id: string;
}
export interface ConnectionsMoveRequest {
  id: string;
  folderId: string | null;
}
export interface FoldersCreateRequest {
  name: string;
  parentId?: string | null;
}
export interface FoldersRenameRequest {
  id: string;
  name: string;
}
export interface FoldersDeleteRequest {
  id: string;
}
export interface OkResult {
  ok: true;
}

/**
 * connections:checkReachability — a plain TCP connect to host:port with a
 * short timeout, used to show a per-profile health dot. Never sends
 * credentials or performs a protocol handshake.
 */
export interface ConnectionsCheckReachabilityRequest {
  host: string;
  port: number;
}
export interface ConnectionsCheckReachabilityResult {
  reachable: boolean;
}

/**
 * connections:export / connections:import — portable backup of profiles +
 * folders to/from a single JSON file, written/read at a path the renderer
 * already picked via the dialog.showSaveDialog/showOpenDialog native bridge.
 *
 * Secrets are OMITTED by default — the safer choice, since the export file
 * may end up backed up or shared somewhere less trusted than this machine's
 * Keychain. Including them is an explicit opt-in that requires an export
 * password: each secret is decrypted from the vault and re-encrypted with a
 * key derived from that password (scrypt, see connection-export-crypto.ts) —
 * never exported as its safeStorage ciphertext, which is bound to this
 * machine/user's OS keychain and would be undecryptable anywhere else.
 */
export interface ConnectionsExportRequest {
  filePath: string;
  /** Omit to export every saved profile. */
  profileIds?: string[];
  includeSecrets: boolean;
  /** Required iff includeSecrets is true. */
  password?: string;
}
export interface ConnectionsExportResult {
  profileCount: number;
  folderCount: number;
}

export interface ConnectionsImportRequest {
  filePath: string;
  /** Required iff the file was exported with includeSecrets. */
  password?: string;
}
export interface ConnectionsImportResult {
  profileCount: number;
  folderCount: number;
}

/**
 * connectionSync:* — cross-device sync of saved connections via a
 * user-chosen folder (iCloud Drive, Dropbox, or anywhere else already synced
 * by some other means — Nexus only reads/writes a single file there and
 * never talks to a sync backend itself). See
 * main/services/connection-sync-service.ts for the full design.
 *
 * The whole snapshot is encrypted with a key derived (scrypt, via
 * connection-export-crypto.ts — the same module connections:export/import
 * already use) from a passphrase entered once per device. This is NOT the
 * safeStorage key: safeStorage is bound to one machine's Keychain and a
 * blob encrypted with it is undecryptable on any other machine, which is
 * exactly why a portable, password-derived key is needed here instead.
 *
 * Conflicts — a profile edited or deleted on two devices before either had
 * synced the other's change — are resolved last-write-wins by `updatedAt`
 * and reported by name via `lastConflictNames` rather than silently
 * dropped; see connection-sync-merge.ts for the resolution logic.
 */
export interface ConnectionSyncStatus {
  enabled: boolean;
  folderPath: string | null;
  hasPassphrase: boolean;
  syncing: boolean;
  /** epoch ms of the last successful sync cycle (push+pull+merge), or null if it's never completed one. */
  lastSyncedAt: number | null;
  /** Profile/folder names resolved by last-write-wins in the most recent sync cycle; empty when nothing conflicted. */
  lastConflictNames: string[];
  /** Human-readable message from the most recent failed cycle (e.g. wrong passphrase, unreadable folder); null when the last attempt succeeded or none has run yet. */
  lastError: string | null;
}

export interface ConnectionSyncConfigInput {
  folderPath: string;
  enabled: boolean;
  /** Plaintext; omit to keep the passphrase already stored on this device (e.g. just re-enabling, or pointing at a different folder). Required the first time sync is enabled on a device. */
  passphrase?: string;
}

// connectionSync:getStatus                  → ConnectionSyncStatus
// connectionSync:configure { config }       → ConnectionSyncStatus
// connectionSync:disable                    → ConnectionSyncStatus
// connectionSync:syncNow                    → ConnectionSyncStatus
// connectionSync:statusChanged (event↓)     → ConnectionSyncStatus
export interface ConnectionSyncConfigureRequest {
  config: ConnectionSyncConfigInput;
}

// ── Sessions (invoke) ──────────────────────────────────────────────────────

/**
 * session:connect — connect using either a saved profile (profileId) or an
 * inline/ad-hoc profile. `secret` supplies a plaintext password/passphrase when
 * the profile has none stored (e.g. quick-connect or first-time prompt).
 */
export interface SessionConnectRequest {
  profileId?: string;
  inlineProfile?: ConnectionInput;
  secret?: string | null;
}

export interface SessionInfo {
  sessionId: string;
  profileId?: string | null;
  name: string;
  /** A profile's protocol, or "local" for a shell on this Mac (session:openLocal), which has no profile. */
  protocol: Protocol | "local";
  host: string;
  username: string;
  /** File sessions: the server's port and "host:port" of the SSH jump host, so a retry can tell it's the same server. */
  port?: number;
  jumpHost?: string | null;
  /** Account used on the SSH jump host, when the session records it. */
  jumpHostUsername?: string | null;
  /** Empty string for display (rdp) and terminal (mosh) sessions — neither has a filesystem. */
  homeDir: string;
  /** true when this protocol supports an interactive shell (sftp/ssh/mosh). */
  supportsTerminal: boolean;
  /**
   * "file" (sftp/ftp/ftps/ssh — browse + optional terminal), "display" (rdp
   * or vnc — remote-desktop tab, no file/terminal tabs), or "terminal" (mosh
   * or local — the terminal fills the whole tab, no file browsing).
   */
  kind: "file" | "display" | "terminal";
}

// session:connect    SessionConnectRequest → SessionInfo
// session:openLocal  (none)                → SessionInfo   (a shell on this Mac; protocol "local")
// session:disconnect { sessionId }         → OkResult
// session:list                             → SessionInfo[]
// session:x11Status                        → X11Status  (can X11 forwarding reach a local X server?)
// session:serialPorts                      → string[]   (/dev/cu.* devices for a serial profile, USB adapters first)
// event session:disconnected (SessionDisconnectedEvent): a connection dropped on its own (not via session:disconnect).
export interface SessionDisconnectedEvent {
  sessionId: string;
  reason: string;
}

export interface X11Status {
  xquartzInstalled: boolean;
  /** The local display X11 channels would go to; null when none is found. */
  display: string | null;
}

export interface SessionDisconnectRequest {
  sessionId: string;
}

// ── Saved workspaces ─────────────────────────────────────────────────────────

/** Live-only panel layout saved alongside an open session. Paths and credentials are never stored here. */
export interface SavedPanelLayout {
  columns: ("local" | "files" | "editor")[];
  terminal: "unopened" | "open" | "collapsed";
  filesSeen: boolean;
}

export interface SavedTerminalLayout {
  panes: string[];
  direction: "horizontal" | "vertical";
  active: string;
}

export interface SavedTerminalTab {
  id: string;
  label: string;
  layout: SavedTerminalLayout;
}

export interface SavedWorkspaceEntry {
  id: string;
  name: string;
  profileId: string | null;
  local: boolean;
  panel: SavedPanelLayout | null;
  terminalTabs: SavedTerminalTab[] | null;
  activeTerminalTabId: string | null;
}

export interface SavedWorkspace {
  id: string;
  name: string;
  entries: SavedWorkspaceEntry[];
  activeEntryId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface SavedWorkspacesResult {
  workspaces: SavedWorkspace[];
}

export interface SavedWorkspaceSaveRequest {
  id?: string;
  name: string;
  entries: SavedWorkspaceEntry[];
  activeEntryId: string | null;
}

export interface SavedWorkspaceDeleteRequest {
  id: string;
}

// ── Remote Desktop (rdp — invoke + events) ──────────────────────────────
//
// Unlike file sessions, a display session's actual pixels are rendered by a
// native macOS view composited directly into the BrowserWindow by the main
// process (native/nexus-display-host addon) — NOT drawn by the renderer.
// These channels only tell main where to position/size that native view and
// when to tear it down; there is no frame data crossing IPC.

/** Bounds (in the renderer's device-independent CSS pixels) of the placeholder the native view should be positioned/sized to cover. */
export interface DisplayBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

// display:connect  { sessionId, bounds, resolution?, restart? } → OkResult   (creates + attaches the native child view, starts the RDP session)
// display:resize   { sessionId, bounds } → OkResult   (repositions/resizes the native child view — called on every ResizeObserver
//   tick; the remote desktop follows, debounced, when the resolution is one of the "fit" ones)
// display:setResolution { sessionId, resolution } → OkResult   (changes the remote desktop size; see display:desktop for what came of it)
// display:desktop↓ { sessionId, resolution, width, height, problem }  (backend→renderer: the session's resolution choice, the
//   size the server is really showing, and why that isn't the one asked for)
// display:disconnect { sessionId }       → OkResult   (tears down the native view + session)
// display:status↓ { sessionId, state, message? }  (backend→renderer: "connecting" | "connected" | "error" | "closed")
// display:trustPrompt↓ { sessionId, promptId, fingerprint, changed, previousFingerprint }  (backend→renderer: the RDP server's
//   TLS certificate needs a trust decision — first time seen, or changed since a previously trusted connection —
//   and the native connect handshake is blocked waiting on display:trustDecision. See main/services/known-hosts-store.ts,
//   the same trust-on-first-use model as SSH host keys.)
// display:trustDecision { sessionId, promptId, trusted } → OkResult   (renderer→backend: the user's answer to the
//   display:trustPrompt with that promptId; ignored if that prompt is no longer the one waiting, e.g. after a reconnect)

export interface DisplayConnectRequest {
  sessionId: string;
  bounds: DisplayBounds;
  /** Used the first time a session connects; after that it keeps its own (display:setResolution), across reconnects and windows. */
  resolution?: DisplayResolution;
  /** Reconnect: ends any connection this session has and starts a new one, instead of taking over the running one. */
  restart?: boolean;
}
export interface DisplaySetResolutionRequest {
  sessionId: string;
  resolution: DisplayResolution;
}
export interface DisplayDesktopEvent {
  sessionId: string;
  resolution: DisplayResolution;
  /** Null until connected. */
  width: number | null;
  height: number | null;
  /** Null while the size is as asked for, or a change is still under way. */
  problem: DesktopProblem | null;
}
export interface DisplayResizeRequest {
  sessionId: string;
  bounds: DisplayBounds;
}
export interface DisplayDisconnectRequest {
  sessionId: string;
}
export type DisplaySessionState = "connecting" | "connected" | "error" | "closed";
export interface DisplayStatusEvent {
  sessionId: string;
  state: DisplaySessionState;
  message?: string;
}
export interface DisplayTrustPromptEvent {
  sessionId: string;
  /** Names this prompt of this connection attempt; send it back with the answer. */
  promptId: string;
  fingerprint: string;
  /** True if a different fingerprint was previously trusted for this host:port — the MITM-warning case. */
  changed: boolean;
  previousFingerprint: string | null;
}
export interface DisplayTrustDecisionRequest {
  sessionId: string;
  promptId: string;
  trusted: boolean;
}
// display:setVisible { sessionId, visible, focus? } → OkResult   (shows/hides the native view without touching the connection —
//   hidden while a DOM overlay is open, the tab is out of view, or the pane shows its own status panel; ignored from a
//   window that doesn't currently hold the view)
// display:detach { sessionId } → OkResult   (the pane unmounted: takes the view out of the asking window, keeps the
//   connection; ignored if another window holds the view. display:connect from any window re-attaches it there)
// display:sendCtrlAltDel { sessionId } → OkResult   (sends Ctrl+Alt+Del to the remote desktop; ignored unless connected)
// Note: display:disconnect ends the RDP connection but keeps the session (state "closed"), so display:connect can
// reconnect it; session:disconnect still closes the whole session.
export interface DisplaySetVisibleRequest {
  sessionId: string;
  visible: boolean;
  /** Give the shown view the keyboard. */
  focus?: boolean;
}
export interface DisplayDetachRequest {
  sessionId: string;
}
export interface DisplaySendCtrlAltDelRequest {
  sessionId: string;
}

// ── Remote FS (invoke — all carry sessionId) ────────────────────────────────

// remote:list     { sessionId, path }            → DirListing
// remote:mkdir    { sessionId, path }            → OkResult
// remote:rename   { sessionId, from, to }        → OkResult
// remote:delete   { sessionId, path, isDir }     → OkResult
// remote:readFile { sessionId, path }            → ReadFileResult
export interface RemoteListRequest {
  sessionId: string;
  path: string;
}
export interface RemoteMkdirRequest {
  sessionId: string;
  path: string;
}
export interface RemoteRenameRequest {
  sessionId: string;
  from: string;
  to: string;
}
export interface RemoteDeleteRequest {
  sessionId: string;
  path: string;
  isDir: boolean;
}
export interface RemoteReadFileRequest {
  sessionId: string;
  path: string;
}

/** Text preview of a file, size-capped. Binary files return isBinary=true. */
export interface ReadFileResult {
  text: string;
  size: number;
  /** true when the file exceeded the preview cap and text is partial */
  truncated: boolean;
  /** true when the content looks binary (not shown as text) */
  isBinary: boolean;
  /** Local/remote metadata captured with the preview, used to guard a later write. */
  stamp?: TransferFileStamp | null;
  /** Content version of a complete preview, for guarded edits. */
  version?: string;
}

// ── Local FS (invoke) ────────────────────────────────────────────────────────

// local:list     { path? }            → DirListing  (path omitted → home)
// local:roots                         → LocalRoots
// local:mkdir    { path }             → OkResult
// local:rename   { from, to }         → OkResult
// local:delete   { path, isDir }      → OkResult
// local:readFile { path }             → ReadFileResult
export interface LocalListRequest {
  path?: string;
}
export interface LocalMkdirRequest {
  path: string;
}
export interface LocalRenameRequest {
  from: string;
  to: string;
}
export interface LocalDeleteRequest {
  path: string;
  isDir: boolean;
}
export interface LocalReadFileRequest {
  path: string;
}

export interface LocalWriteFileRequest {
  path: string;
  content: string;
  expectedVersion: string;
}
export type LocalWriteFileResult =
  | { status: "saved"; stamp: TransferFileStamp; version: string }
  | { status: "conflict"; reason: "changed" | "missing" | "unverified"; currentVersion: string | null };

// ── Remote edit round-trip (invoke + events) ────────────────────────────────

// edit:open { sessionId, path } → OkResult
//   Downloads the remote file to a temp path, opens it in the OS default editor,
//   watches for saves, and re-uploads to the server on each save.
export interface EditOpenRequest {
  sessionId: string;
  path: string;
}
// event↓ edit:saved { path, name }
export interface EditSavedEvent {
  path: string;
  name: string;
}
// event↓ edit:error { path, message }
export interface EditErrorEvent {
  path: string;
  message: string;
}

// edit:quickOpen { sessionId, path } → EditQuickOpenResult
//   Reads a small text file for the in-app editor, with the version a later
//   save is checked against (see main/services/remote-version.ts).
export interface EditQuickOpenRequest {
  sessionId: string;
  path: string;
}
export type EditUnsupportedReason = "binary" | "too-large" | "encoding";
export type EditQuickOpenResult =
  | { status: "ok"; text: string; version: string }
  /** Can't be edited in the app without damaging it; the external editor can. */
  | { status: "unsupported"; reason: EditUnsupportedReason };

export interface EditConflict {
  /** "unverified": the server's copy couldn't be read, so nothing is known about it. */
  reason: "changed" | "missing" | "unverified";
  /** What's on the server now, or null when that couldn't be pinned down. */
  currentVersion: string | null;
  /** The server's error, for "unverified". */
  detail?: string;
}

// edit:quickSave { sessionId, path, content, expectedVersion, overwriteUnverified? } → EditQuickSaveResult
//   Uploads `content` only if the remote file is still `expectedVersion`. To
//   overwrite after a conflict the user confirmed, send the conflict's
//   currentVersion (a further change then conflicts again), or
//   overwriteUnverified when it had none.
export interface EditQuickSaveRequest {
  sessionId: string;
  path: string;
  content: string;
  expectedVersion: string;
  overwriteUnverified?: boolean;
}
export type EditQuickSaveResult = { status: "saved"; version: string } | { status: "conflict"; conflict: EditConflict };

// edit:unsavedCount { count } → OkResult
//   How many of this window's editor documents have unsaved changes, for the quit warning. Also sent once
//   as the window loads, so main knows it has an editor.
export interface EditUnsavedCountRequest {
  count: number;
}

// edit:hold (event) { id, held } — quitting: while held, the window's editor takes no changes, so nothing can be
//   typed that the quit question didn't cover. The window answers a hold with edit:held { id, count } → OkResult,
//   `count` being its unsaved documents now that they can't change. { held: false } means the quit was cancelled.
export interface EditHoldEvent {
  id: number;
  held: boolean;
}
export interface EditHeldRequest {
  id: number;
  count: number;
}

// ── Remote search / grep (invoke — sftp/ssh sessions only) ─────────────────
//
// FTP/FTPS sessions have no remote exec capability, so remote:search only
// works against sftp/ssh sessions (sessionManager.getSsh throws otherwise) —
// the renderer hides the search UI for ftp/ftps sessions rather than calling it.

export interface SearchMatch {
  /** Absolute remote path of the matching file. */
  path: string;
  /** 1-based line number within that file. */
  line: number;
  /** The matching line's text, trimmed and length-capped. */
  snippet: string;
}

export interface NameSearchMatch {
  /** Absolute remote path of the matching file or directory. */
  path: string;
  isDir: boolean;
}

// remote:search { sessionId, path, query, kind?, maxResults?, searchId? } → RemoteSearchResult
export interface RemoteSearchRequest {
  sessionId: string;
  path: string;
  query: string;
  kind?: "names" | "contents";
  maxResults?: number;
  searchId?: string;
}
export interface RemoteSearchResult {
  matches: SearchMatch[];
  nameMatches?: NameSearchMatch[];
  /** true when more matches existed than `matches` — narrow the query for a complete picture. */
  truncated: boolean;
}
export interface RemoteSearchCancelRequest {
  sessionId: string;
  searchId: string;
}

// ── Remote places: bookmarks + recent locations (invoke) ───────────────────
//
// Keyed by connection profile id — ad-hoc (profile-less) sessions have no
// stable identity to persist against, so the renderer only offers these for
// sessions opened from a saved profile (SessionInfo.profileId set).

export interface RemotePlace {
  path: string;
  label?: string | null;
  /** epoch ms */
  addedAt: number;
}

// remotePlaces:listBookmarks { profileId }              → RemotePlacesBookmarksResult
// remotePlaces:addBookmark    { profileId, path, label? } → RemotePlacesBookmarksResult
// remotePlaces:removeBookmark { profileId, path }        → RemotePlacesBookmarksResult
// remotePlaces:listRecents    { profileId }              → RemotePlacesRecentsResult
// remotePlaces:recordVisit    { profileId, path }        → OkResult
export interface RemotePlacesListRequest {
  profileId: string;
}
export interface RemotePlacesAddBookmarkRequest {
  profileId: string;
  path: string;
  label?: string;
}
export interface RemotePlacesRemoveBookmarkRequest {
  profileId: string;
  path: string;
}
export interface RemotePlacesRecordVisitRequest {
  profileId: string;
  path: string;
}
export interface RemotePlacesBookmarksResult {
  bookmarks: RemotePlace[];
}
export interface RemotePlacesRecentsResult {
  recents: string[];
}

// ── Transfers (invoke + events) ──────────────────────────────────────────────

// transfer:upload   { sessionId, localPath, remotePath } → { transferId }
// transfer:download { sessionId, remotePath, localPath } → { transferId }
// transfer:cancel   { transferId }                        → OkResult
/** What a file looked like when it was last checked. mtime is epoch ms, 0 when the server doesn't say. */
export interface TransferFileStamp {
  size: number;
  mtime: number;
  isDir: boolean;
}
export interface TransferUploadRequest {
  sessionId: string;
  localPath: string;
  remotePath: string;
  /**
   * The destination as the user last saw it (from transfer:checkConflicts), null if nothing was there. The
   * transfer stops with a conflict if it finds something else. Omit when it wasn't checked.
   */
  expectedDestination?: TransferFileStamp | null;
}
export interface TransferDownloadRequest {
  sessionId: string;
  remotePath: string;
  localPath: string;
  /** As for uploads. */
  expectedDestination?: TransferFileStamp | null;
}
export interface TransferCancelRequest {
  transferId: string;
}
export interface TransferStartResult {
  transferId: string;
}

/** Snapshot of a transfer, mirrored to the renderer via events. */
export interface TransferItem {
  transferId: string;
  sessionId: string;
  direction: TransferDirection;
  name: string;
  localPath: string;
  remotePath: string;
  status: TransferStatus;
  transferred: number;
  total: number;
  bytesPerSec: number;
  error?: string;
  /** Folder transfers: the files of one folder share a groupId. */
  groupId?: string;
  groupName?: string;
  /** The server it runs against, kept so it can be retried once its session has gone. */
  origin?: TransferOrigin;
  /** Set while status is "conflict". */
  conflict?: TransferRetryConflict;
}

/** Which server a transfer belongs to. No credentials: retrying reconnects through the saved profile. */
export interface TransferOrigin {
  profileId: string | null;
  name: string;
  protocol: Protocol;
  host: string;
  port: number | null;
  username: string;
  jumpHost: string | null;
}

export type TransferConflictReason =
  /** Something is at the destination, and it was never checked before (e.g. the transfer hadn't started). */
  | "destination-exists"
  | "destination-changed"
  /** The server wouldn't say what's there. */
  | "destination-unverified"
  | "source-changed";

export interface TransferRetryConflict {
  reason: TransferConflictReason;
  /** As found just now; null when unknown or absent. */
  source: TransferFileStamp | null;
  destination: TransferFileStamp | null;
}

// transfer:list    ()                                     → TransferItem[]
//   Everything main still knows about: queued, running, paused, failed and cancelled transfers of every session,
//   including those restored (as "paused") from the last run. Finished ones aren't kept.
// transfer:retry   { transferIds, sessionId, resolution? } → TransferRetryResult
//   Queues failed, paused, cancelled or conflicting transfers again on an open session to the same server. Verified
//   partials resume by byte offset; otherwise copying starts in a fresh staging file. Source and destination are
//   checked against what they were first; a difference stops the transfer as "conflict". `resolution` answers the
//   conflict last reported, and covers only that state of the files.
// transfer:dismiss { transferIds }                        → OkResult
//   Forgets transfers that aren't queued or running.
// transfer:reveal  { localPath }                          → OkResult
//   Shows a downloaded file in Finder (its folder, if the file has gone).
export type TransferResolution = "replace" | "keepBoth";
export interface TransferRetryRequest {
  transferIds: string[];
  sessionId: string;
  resolution?: TransferResolution;
}
export interface TransferRetryResult {
  failed: { transferId: string; message: string }[];
}
export interface TransferDismissRequest {
  transferIds: string[];
}
export interface TransferRevealRequest {
  localPath: string;
}

export type TransferScheduleStatus = "scheduled" | "running" | "done" | "missed" | "failed" | "conflict" | "canceled";

/** A one-time transfer. Stores a profile id and paths, never credentials. */
export interface TransferSchedule {
  id: string;
  profileId: string;
  direction: TransferDirection;
  localPath: string;
  remotePath: string;
  /** Address/account/route snapshot used to refuse running after a saved profile is redirected. */
  origin: TransferOrigin;
  /** Jump-host account, kept separately because session origins record only the address and port. */
  jumpUsername?: string | null;
  /** Epoch milliseconds; interpreted in the local machine's time zone only when entered in the UI. */
  runAt: number;
  createdAt: number;
  status: TransferScheduleStatus;
  /** Upload source as it looked when scheduled. Downloads capture their remote source when the run begins. */
  expectedSource?: TransferFileStamp;
  transferId?: string;
  message?: string;
}

export interface TransferScheduleCreateRequest {
  profileId: string;
  direction: TransferDirection;
  localPath: string;
  remotePath: string;
  runAt: number;
}

export interface TransferScheduleCancelRequest {
  scheduleId: string;
}

export interface TransferScheduleDismissRequest {
  scheduleIds: string[];
}

// event↓ transfer:progress { transferId, transferred, total, bytesPerSec }
// event↓ transfer:done     { transferId }
// event↓ transfer:error    { transferId, message, status?, conflict? }
//   The transfer stopped without finishing: failed, or as `status` says.
// event↓ transfer:queued   TransferItem
//   A new transfer, whoever started it, so every window can list it.
// event↓ transfer:updated  TransferItem
//   A transfer was queued again (retry): replaces what the window knew, possibly under another sessionId.
// event↓ transfer:removed  { transferIds }
// event↓ transfer:active   { transferId }
//   Main queues transfers (bounded concurrency per session), so upload/download
//   resolve while the transfer may still be waiting. This fires when it leaves
//   the queue and actually starts; status "queued" → "active".
export interface TransferActiveEvent {
  transferId: string;
}
export interface TransferProgressEvent {
  transferId: string;
  transferred: number;
  total: number;
  bytesPerSec: number;
}
export interface TransferDoneEvent {
  transferId: string;
}
export interface TransferErrorEvent {
  transferId: string;
  message: string;
  /** Defaults to "error". */
  status?: "error" | "canceled" | "paused" | "conflict";
  conflict?: TransferRetryConflict;
}
export interface TransferRemovedEvent {
  transferIds: string[];
}

// transfer:checkConflicts { sessionId, direction, items: { source, target }[] } → TransferCheckConflictsResult
//   Stats each target on the destination side (remote for "upload", local for
//   "download") so the renderer can ask before overwriting. Only targets that
//   already exist are returned. Read-only; nothing is transferred.
export interface TransferConflictCheckItem {
  source: string;
  target: string;
}
export interface TransferCheckConflictsRequest {
  sessionId: string;
  direction: TransferDirection;
  items: TransferConflictCheckItem[];
}
export interface TransferConflict {
  target: string;
  size: number;
  /** epoch ms (0 when the server doesn't report it) */
  mtime: number;
  isDir: boolean;
}
export interface TransferCheckConflictsResult {
  conflicts: TransferConflict[];
}

// transfer:uploadFolder   { sessionId, localPath, remotePath } → TransferFolderResult
// transfer:downloadFolder { sessionId, remotePath, localPath } → TransferFolderResult
//   Copies a whole folder: localPath/remotePath are the source folder and the
//   destination folder itself (not its parent). Main walks the tree, creates
//   the folders, and queues every file as a normal transfer, emitting
//   transfer:queued (TransferItem) for each so the queue panel shows them, then
//   the usual active/progress/done/error events. Resolves once everything is
//   queued (not when it finishes). Entries that can't be copied (unsafe names,
//   symlinks leading outside the folder, unreadable folders) are listed in
//   `skipped` instead of failing the whole operation.
export interface TransferFolderRequest {
  sessionId: string;
  localPath: string;
  remotePath: string;
  /**
   * The user agreed to replace what's in the destination folder. Covers the files there when it's queued; any other
   * file found at a destination, then or later, stops that transfer as a conflict.
   */
  replaceExisting: boolean;
}
export interface TransferFolderSkipped {
  path: string;
  reason: string;
}
export interface TransferFolderResult {
  groupId: string;
  transferIds: string[];
  skipped: TransferFolderSkipped[];
}

// ── Directory sync (invoke + events) ────────────────────────────────────────
//
// A sync always runs between one local directory and one remote directory on
// an open session. sync:plan computes what WOULD happen (no filesystem/network
// mutation); sync:execute runs a plan the user has already seen and confirmed;
// sync:diff fetches both sides' full text for one entry on demand, for the
// plan-preview's "view diff" option.
// Upload/download actions execute through the same TransferManager used by
// manual transfers (see transfer:queued above); deletions are immediate,
// one-shot operations with no meaningful progress of their own.

export type SyncMode = "upload" | "download" | "two-way";

/**
 * "conflict" only ever appears in two-way mode: without a stored "last
 * synced" baseline there's no reliable way to tell whether just one side
 * changed or both did, so any both-sides-differ case is surfaced for the
 * user to resolve (SyncResolution) rather than silently picking a winner.
 */
export type SyncActionType = "upload" | "download" | "delete-local" | "delete-remote" | "conflict";

/** What to do about a "conflict": keep the local copy (upload it), keep the remote copy (download it), or neither. */
export type SyncResolution = "local" | "remote" | "skip";

export interface SyncPlanEntry {
  /** posix-relative path from the sync root, e.g. "sub/dir/file.txt" */
  relPath: string;
  action: SyncActionType;
  /** size (bytes) of the copy that would become authoritative, or of the side being deleted */
  size: number;
  /** short human-readable reason, e.g. "only on local", "remote is newer" */
  detail: string;
  /**
   * Whether sync:diff can show a line-level diff for this entry: only true
   * when a copy exists on both sides (excludes "only on local/remote" and
   * delete entries) and the file looks like text and is under the same size
   * cap as the quick editor — see isDiffEligible in sync-manager.ts.
   */
  canDiff: boolean;
  /**
   * Each side as it was when compared; null when nothing was there. sync:execute runs the entry only while both
   * sides still look like this. mtime 0 means the server gave no usable time.
   */
  local: TransferFileStamp | null;
  remote: TransferFileStamp | null;
}

/** A reviewed entry. `resolution` only means something on a "conflict"; without one the conflict is skipped. */
export interface SyncReviewedEntry extends SyncPlanEntry {
  resolution?: SyncResolution;
}

// sync:plan    { sessionId, localRoot, remoteRoot, mode, deleteOrphans }        → SyncPlanResult
// sync:execute { sessionId, localRoot, remoteRoot, entries }                    → SyncExecuteResult
// sync:diff    { sessionId, localRoot, remoteRoot, relPath }                    → SyncDiffResult
export interface SyncPlanRequest {
  sessionId: string;
  localRoot: string;
  remoteRoot: string;
  mode: SyncMode;
  /** Whether to delete files present on only one side to mirror completely. Off by default — explicit opt-in. */
  deleteOrphans: boolean;
}
export interface SyncPlanResult {
  entries: SyncPlanEntry[];
  /** Local-only files a mirroring download left out of the plan: over FTP, not being listed doesn't mean not there. */
  keptLocal?: number;
}

export interface SyncExecuteRequest {
  sessionId: string;
  localRoot: string;
  remoteRoot: string;
  /** The whole reviewed plan, skipped conflicts included, so the result accounts for every entry. */
  entries: SyncReviewedEntry[];
  /** Chosen by the renderer so it can stop this run with sync:cancel. Optional. */
  syncId?: string;
}
export interface SyncExecuteResult {
  /** Entries that were attempted, including the failed ones. */
  completed: number;
  /** Entries that were to be attempted: all but the conflicts the user skipped. */
  total: number;
  /** `stale`: a side no longer matched what was reviewed, or that couldn't be checked, so it wasn't replaced. */
  failed: Array<{ relPath: string; message: string; stale?: boolean }>;
  /** Not carried out: conflicts left alone, and entries a stopped run didn't get to. */
  skipped: Array<{ relPath: string; reason: "chosen" | "stopped" }>;
  /** True when sync:cancel stopped the run. */
  canceled?: boolean;
}

// sync:cancel { syncId } → OkResult
//   Stops scheduling further entries of that sync:execute run and cancels its
//   in-flight transfers. Unknown or finished ids are ignored.
export interface SyncCancelRequest {
  syncId: string;
}

// event↓ sync:progress { completed, total, relPath }
export interface SyncProgressEvent {
  completed: number;
  total: number;
  relPath: string;
  /** The run's syncId, when sync:execute was given one. */
  syncId?: string;
}

export interface SyncDiffRequest {
  sessionId: string;
  localRoot: string;
  remoteRoot: string;
  relPath: string;
}
export interface SyncDiffResult {
  local: ReadFileResult;
  remote: ReadFileResult;
}
// ── Activity log (invoke) ───────────────────────────────────────────────────
//
// Append-only record of notable cross-session events (connect, disconnect,
// transfer completed/failed, sync run), persisted across app restarts and
// capped at a fixed size — see main/services/activity-log.ts.

export type ActivityLogEventType = "connect" | "disconnect" | "transfer-done" | "transfer-error" | "sync-done";

export interface ActivityLogEntry {
  id: string;
  /** epoch ms */
  timestamp: number;
  type: ActivityLogEventType;
  message: string;
  detail?: string;
}

// activityLog:list → ActivityLogListResult (most recent first)
export interface ActivityLogListResult {
  entries: ActivityLogEntry[];
}

// ── AI terminal suggestions (invoke) ────────────────────────────────────────
//
// Per-user, off-by-default setting: the user supplies their own API key for an
// OpenAI-compatible completions endpoint. Never bundled, never sent anywhere
// unless enabled and a key is present. The key itself never crosses the IPC
// boundary to the renderer — only a `hasApiKey` flag does (same pattern as
// ConnectionProfileDTO's `hasSecret`).

export interface AiSuggestConfig {
  enabled: boolean;
  /** Base URL of an OpenAI-compatible chat completions endpoint. */
  endpoint: string;
  model: string;
  hasApiKey: boolean;
}

export interface AiSuggestConfigInput {
  enabled: boolean;
  endpoint: string;
  model: string;
  /** Plaintext API key to encrypt & store; omit to leave an existing key unchanged. */
  apiKey?: string | null;
}

// settings:getAiSuggestConfig                    → AiSuggestConfig
// settings:setAiSuggestConfig { config }          → AiSuggestConfig
export interface SettingsSetAiSuggestConfigRequest {
  config: AiSuggestConfigInput;
}

// settings:getNotificationsEnabled                → boolean
// settings:setNotificationsEnabled { enabled }     → boolean
export interface SettingsSetNotificationsEnabledRequest {
  enabled: boolean;
}

/**
 * ai:suggest — the actual completion call, gated server-side on
 * AiSuggestConfig.enabled + a stored key (see main/services/ai-completion-service.ts).
 * Not yet called from anywhere in the renderer — the terminal-side trigger
 * (keybinding + inline suggestion rendering) is deferred, see report notes.
 */
export interface AiSuggestRequest {
  partialCommand: string;
  /** Recent shell history lines, most recent last, for extra context. */
  recentHistory?: string[];
}
export interface AiSuggestResult {
  /** null when suggestions are disabled, unconfigured, or the request failed. */
  suggestion: string | null;
}

// ── Port forwards (invoke + events, per SSH session) ───────────────────────

/**
 * "local" (-L): listen on srcHost:srcPort, forward each connection through the
 * session to dstHost:dstPort. "remote" (-R): ask the remote server to listen
 * on srcHost:srcPort and forward connections back to dstHost:dstPort. "dynamic"
 * (-D): a local SOCKS5 proxy on srcHost:srcPort (127.0.0.1 by default; no auth,
 * CONNECT only) that opens each requested destination through the session.
 */
export type PortForwardType = "local" | "remote" | "dynamic";
export type PortForwardState = "starting" | "listening" | "error" | "stopped";

export interface PortForwardRule {
  id: string;
  sessionId: string;
  type: PortForwardType;
  /** Bind/listen address for local forwards (remote forwards bind on the server side). */
  srcHost: string;
  srcPort: number;
  /** Forward destination — required for local/remote; absent for dynamic. */
  dstHost?: string | null;
  dstPort?: number | null;
  state: PortForwardState;
  error?: string | null;
  connectionCount: number;
  bytesIn: number;
  bytesOut: number;
}

// portForward:start { sessionId, type, srcHost?, srcPort, dstHost?, dstPort? } → PortForwardRule
// portForward:stop  { id }                                                    → OkResult
// portForward:list  { sessionId }                                             → PortForwardRule[]
export interface PortForwardStartRequest {
  sessionId: string;
  type: PortForwardType;
  srcHost?: string;
  srcPort: number;
  dstHost?: string;
  dstPort?: number;
}
export interface PortForwardStopRequest {
  id: string;
}
export interface PortForwardListRequest {
  sessionId: string;
}

// event↓ portForward:update { rule }  (connection count/bytes/state changed)
export interface PortForwardUpdateEvent {
  rule: PortForwardRule;
}

// ── SSH config import (invoke) ──────────────────────────────────────────────
//
// Read-only: parses ~/.ssh/config into candidate hosts for the connection
// manager's import picker. Creating profiles from the ones the user selects
// goes through the existing connections:create channel — there is no
// separate "create from ssh config" channel.

/** One Host block parsed from ~/.ssh/config (see main/services/ssh-config-parser.ts). */
export interface SshConfigHost {
  alias: string;
  hostName?: string;
  port?: number;
  user?: string;
  /** Absolute path, tilde-expanded. */
  identityFile?: string;
  proxyJump?: string;
  /** Sign-in to preselect: "agent" when IdentityAgent is set (or no IdentityFile and an agent is running), "key" with an IdentityFile, else "password". */
  suggestedAuthType?: AuthType;
}

// sshConfig:list → SshConfigListResult
export interface SshConfigListResult {
  hosts: SshConfigHost[];
}

// ── Command snippets (invoke) ───────────────────────────────────────────────

export interface CommandSnippet {
  id: string;
  name: string;
  command: string;
  tags: string[];
  /**
   * Set for a recorded macro (shared/macros.ts): played back keystroke by
   * keystroke instead of typing `command`, which then holds a readable
   * summary for the list.
   */
  macro?: MacroStep[] | null;
  /** epoch ms */
  createdAt: number;
}

export type SnippetInput = Omit<CommandSnippet, "id" | "createdAt">;

// snippet:list                   → SnippetsListResult
// snippet:create { input }       → CommandSnippet
// snippet:update { id, patch }   → CommandSnippet
// snippet:delete { id }          → OkResult
export interface SnippetsListResult {
  snippets: CommandSnippet[];
}
export interface SnippetCreateRequest {
  input: SnippetInput;
}
export interface SnippetUpdateRequest {
  id: string;
  patch: Partial<SnippetInput>;
}
export interface SnippetDeleteRequest {
  id: string;
}

// ── Terminal (invoke + events) ────────────────────────────────────────────────

// terminal:open   { sessionId, cols, rows } → { terminalId }
// terminal:resize { terminalId, cols, rows } → OkResult
// terminal:close  { terminalId }             → OkResult
export interface TerminalOpenRequest {
  sessionId: string;
  cols: number;
  rows: number;
}
export interface TerminalOpenResult {
  terminalId: string;
}
export interface TerminalResizeRequest {
  terminalId: string;
  cols: number;
  rows: number;
}
export interface TerminalCloseRequest {
  terminalId: string;
}

// event↑ terminal:input { terminalId, data }
export interface TerminalInputEvent {
  terminalId: string;
  data: string;
}
// event↓ terminal:data  { terminalId, chunk }   (chunk is a utf-8 string)
export interface TerminalDataEvent {
  terminalId: string;
  chunk: string;
}
// event↓ terminal:exit  { terminalId, code }
export interface TerminalExitEvent {
  terminalId: string;
  code: number | null;
}
// event↑ terminal:ack  { terminalId, bytes }
//   Flow control: the renderer reports how many chunk characters xterm has
//   finished parsing. Main pauses the channel above a high watermark of
//   unacknowledged output and resumes once the renderer catches up.
export interface TerminalAckEvent {
  terminalId: string;
  bytes: number;
}

// ── Tools: port scan, network scan, folder compare (invoke + events) ──────────

// tools:portScan:start     PortScanStartRequest    → ScanStartResult
// tools:networkScan:start  NetworkScanStartRequest → ScanStartResult
// tools:scan:cancel        { scanId }              → OkResult
// tools:localNetworks                              → LocalNetwork[]
// tools:folderCompare      FolderCompareRequest    → FolderCompareResult
// tools:folderCompareDiff  FolderCompareDiffRequest → FolderCompareDiffResult
// tools:folderCompareApply FolderCompareApplyRequest → FolderCompareApplyResult
// events: tools:portScan:progress (PortScanProgressEvent),
//         tools:networkScan:progress (NetworkScanProgressEvent),
//         tools:scan:done (ScanDoneEvent) — exactly one per scan, including after cancel.
export interface PortScanStartRequest {
  host: string;
  /** "22,80,443", "1-1024", or a mix like "22,8000-8100". */
  ports: string;
  /** Per-port connect timeout; defaults to 800 ms. */
  timeoutMs?: number;
}

export interface NetworkScanStartRequest {
  /** IPv4 CIDR, e.g. "192.168.1.0/24" — at most /22 (1022 hosts). */
  cidr: string;
}

export interface ScanStartResult {
  scanId: string;
  /** Ports (port scan) or addresses (network scan) that will be probed. */
  total: number;
}

export interface PortScanHit {
  port: number;
  /** Well-known service name for the port, when there is one. */
  service: string | null;
  latencyMs: number;
}

/** Batched; `open` holds only hits found since the previous event. */
export interface PortScanProgressEvent {
  scanId: string;
  done: number;
  total: number;
  open: PortScanHit[];
}

export interface NetworkHost {
  address: string;
  /** Reverse-DNS name, when the lookup answers quickly. */
  hostname: string | null;
  /** Ping round trip; null when the host only answered on TCP (ICMP blocked). */
  latencyMs: number | null;
  /** Common ports that accepted a connection. */
  openPorts: number[];
}

/** Batched; `hosts` holds only live hosts found since the previous event. */
export interface NetworkScanProgressEvent {
  scanId: string;
  done: number;
  total: number;
  hosts: NetworkHost[];
}

export interface ScanDoneEvent {
  scanId: string;
  canceled: boolean;
  error?: string;
}

export interface ScanCancelRequest {
  scanId: string;
}

/** A local IPv4 interface, offered as the network scanner's default range. */
export interface LocalNetwork {
  interfaceName: string;
  address: string;
  /** Network address with prefix, e.g. "192.168.1.0/24". */
  cidr: string;
}

export interface FolderCompareRequest {
  left: string;
  right: string;
}

export type FolderCompareStatus = "left-only" | "right-only" | "different" | "same";

export interface FolderCompareSide {
  size: number;
  /** epoch ms */
  mtime: number;
}

export interface FolderCompareEntry {
  /** posix-relative path from both roots; always a file. */
  relPath: string;
  status: FolderCompareStatus;
  left?: FolderCompareSide;
  right?: FolderCompareSide;
}

export interface FolderCompareResult {
  entries: FolderCompareEntry[];
  /** true when either side hit the file cap and the comparison is partial. */
  truncated: boolean;
}

export type FolderCompareCopyDirection = "left-to-right" | "right-to-left";

export interface FolderCompareDiffRequest {
  leftRoot: string;
  rightRoot: string;
  relPath: string;
}

export interface FolderCompareDiffResult {
  left: ReadFileResult;
  right: ReadFileResult;
}

export interface FolderCompareApplyRequest {
  leftRoot: string;
  rightRoot: string;
  relPath: string;
  direction: FolderCompareCopyDirection;
  expectedSource: TransferFileStamp | null;
  expectedDestination: TransferFileStamp | null;
  expectedSourceVersion: string;
  expectedDestinationVersion: string;
}

export type FolderCompareApplyResult =
  | { status: "copied"; stamp: TransferFileStamp }
  | {
      status: "conflict";
      reason: "source-changed" | "source-missing" | "destination-changed" | "destination-exists" | "unverified";
      currentSource: TransferFileStamp | null;
      currentDestination: TransferFileStamp | null;
      currentDestinationVersion?: string;
    };

// ── Tools: Homebrew (invoke + events) ─────────────────────────────────────────

// tools:brew:status                     → BrewStatus
// tools:brew:installed                  → BrewPackage[]   (brew info --json=v2 --installed)
// tools:brew:search  { query }          → BrewPackage[]   (formulae and casks, up to 30 with details)
// tools:brew:start   BrewStartRequest   → { jobId }       (install / upgrade / uninstall)
// tools:brew:cancel  { jobId }          → OkResult
// events: tools:brew:output (BrewOutputEvent), then exactly one tools:brew:done (BrewDoneEvent) per job.
export type BrewKind = "formula" | "cask";
export type BrewAction = "install" | "upgrade" | "uninstall";

export interface BrewStatus {
  installed: boolean;
  path: string | null;
  version: string | null;
}

export interface BrewPackage {
  name: string;
  kind: BrewKind;
  description: string;
  /** null when not installed. */
  installedVersion: string | null;
  latestVersion: string | null;
  outdated: boolean;
  /** Installed only as another formula's dependency. */
  dependency: boolean;
  pinned: boolean;
}

export interface BrewStartRequest {
  action: BrewAction;
  kind: BrewKind;
  /** Empty with action "upgrade" upgrades everything outdated. */
  names: string[];
}

export interface BrewOutputEvent {
  jobId: string;
  chunk: string;
}

export interface BrewDoneEvent {
  jobId: string;
  /** brew's exit code; null when it couldn't start or was stopped. */
  code: number | null;
  error?: string;
}

// ── Tools: Cron (invoke) ──────────────────────────────────────────────────────

// tools:cron:read  { target }                    → CronTabResult
// tools:cron:write { target, text, expected }    → CronTabResult  (refuses if the crontab no longer equals `expected`)
export type CronTarget = { kind: "local" } | { kind: "session"; sessionId: string };

export interface CronTabResult {
  /** The crontab exactly as `crontab -l` printed it; "" when the user has none. */
  text: string;
  /** The machine's clock from `date '+%Y-%m-%d %H:%M %Z'`, for next-run times; null if unavailable. */
  clock: string | null;
  user: string;
  /** "this Mac" or the session's host. */
  where: string;
}

export interface CronWriteRequest {
  target: CronTarget;
  text: string;
  expected: string;
}

// ── Tools: SSH key manager (invoke) ───────────────────────────────────────────

// sshKeys:list                       → SshKey[]
// sshKeys:generate SshKeyGenerateRequest → SshKey
// sshKeys:import   SshKeyImportRequest   → SshKey
// sshKeys:update   SshKeyUpdateRequest   → SshKey
// sshKeys:delete   { id }                → OkResult
//
// Private key bytes and stored passphrases are never returned to the renderer;
// generate/import requests carry the passphrase entered by the user.
// privateKeyPath and publicKeyPath are local file locations only.
export type SshKeyType = "ed25519" | "rsa";

export interface SshKey {
  id: string;
  name: string;
  type: SshKeyType;
  bits: number | null;
  comment: string;
  fingerprint: string;
  privateKeyPath: string;
  publicKeyPath: string;
  tags: string[];
  hasPassphrase: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface SshKeyGenerateRequest {
  name: string;
  type: SshKeyType;
  bits?: number;
  comment?: string;
  passphrase?: string;
  tags?: string[];
}

export interface SshKeyImportRequest {
  sourcePath: string;
  name: string;
  passphrase?: string;
  tags?: string[];
}

export interface SshKeyUpdateRequest {
  id: string;
  name?: string;
  tags?: string[];
}

// ── Tools: Remote log (invoke/events) ─────────────────────────────────────

// Follows a log on this Mac or on an open SSH/SFTP session. FTP, RDP, VNC,
// Mosh, Telnet and serial sessions deliberately do not expose this operation.
export type LogTarget = { kind: "local" } | { kind: "session"; sessionId: string };

export interface LogStartRequest {
  target: LogTarget;
  path: string;
  /** Chosen before invoking start, so early output and cancellation are attributable. */
  followId: string;
}

export interface LogStartResult {
  followId: string;
  where: string;
  path: string;
}

export interface LogCancelRequest {
  followId: string;
}

export interface LogPauseRequest {
  followId: string;
  paused: boolean;
}

export interface LogDataEvent {
  followId: string;
  chunk: string;
}

export interface LogDoneEvent {
  followId: string;
  canceled: boolean;
  error?: string;
}

// ── Session import (invoke) ─────────────────────────────────────────────────

// sessionImport:parseIni { path } → SessionIniParseResult
//   Read-only: lists sessions from a session .ini or .mxtsessions file; the
//   renderer creates the chosen ones through folders:create / connections:create.
export interface SessionIniParseRequest {
  path: string;
}

export interface IniSession {
  name: string;
  /** Folder path from SubRep, outermost first; empty for top-level sessions. */
  folderPath: string[];
  /** The Nexus protocol this maps to, or null for a session type Nexus can't open. */
  protocol: "ssh" | "sftp" | "rdp" | "vnc" | null;
  /** The numeric session type in the file (SSH 0, RDP 4, VNC 5, SFTP 7, …). */
  typeCode: number;
  host: string;
  port: number | null;
  username: string;
  /** First SSH gateway, for SSH sessions that use one. */
  jumpHost: { host: string; port: number | null; username: string } | null;
}

export interface SessionIniParseResult {
  sessions: IniSession[];
}

// ── Local servers (invoke + events) ───────────────────────────────────────────

// servers:list                     → LocalServerStatus[]
// servers:start LocalServerConfig  → LocalServerStatus
// servers:stop  { kind }           → LocalServerStatus
// event servers:status (LocalServerStatus) on every start, stop, failure and log line.
export type LocalServerKind = "http" | "tftp" | "sftp" | "iperf3";

export interface LocalServerConfig {
  kind: LocalServerKind;
  port: number;
  /** Shared folder; null for iperf3, which serves no files. */
  rootDir: string | null;
  /** true: reachable from the local network (0.0.0.0). false: this Mac only (127.0.0.1). */
  lan: boolean;
  /** TFTP and SFTP: accept uploads and changes. HTTP is always read-only. */
  allowWrites: boolean;
  /** SFTP only. */
  username?: string;
  password?: string;
}

export interface LocalServerStatus {
  kind: LocalServerKind;
  running: boolean;
  /** The running config, with any password removed. */
  config: LocalServerConfig | null;
  /** Addresses clients can use, e.g. "192.168.1.20:8000". */
  addresses: string[];
  startedAt: number | null;
  /** Why the last start failed or the server stopped on its own. */
  error: string | null;
  /** Most recent activity, newest last. */
  log: string[];
}

export interface LocalServerStopRequest {
  kind: LocalServerKind;
}

// ── Preferences (invoke + event) ───────────────────────────────────────────────
// preferences:get                       → AppPreferences   (see shared/preferences.ts)
// preferences:update { patch }          → AppPreferences   (merged, validated, saved)
// event preferences:changed (AppPreferences) to every window after each update.
export interface PreferencesUpdateRequest {
  patch: PreferencesPatch;
}

// ── VNC byte channel (invoke + send + events) ─────────────────────────────────
// noVNC runs in the renderer; the TCP connection (direct, or through the
// profile's SSH jump host) lives in main. Bytes cross IPC both ways.
//
// vnc:open        { sessionId }          → { channelId }   (resolves once connected)
// vnc:send        { channelId, data }    (ipcRenderer.send, fire-and-forget)
// vnc:close       { channelId }          → OkResult
// vnc:credentials { sessionId }          → VncCredentials  (only when the server asks for them)
// events, to the opening window only: vnc:data (VncDataEvent), vnc:closed (VncClosedEvent)
export interface VncOpenRequest {
  sessionId: string;
}
export interface VncOpenResult {
  channelId: string;
}
export interface VncSendMessage {
  channelId: string;
  data: Uint8Array;
}
export interface VncCloseRequest {
  channelId: string;
}
export interface VncDataEvent {
  channelId: string;
  data: Uint8Array;
}
export interface VncClosedEvent {
  channelId: string;
  /** Set when the connection failed rather than being closed by either side. */
  error?: string;
}
// vnc:ack         { channelId, bytes }   (ipcRenderer.send, fire-and-forget)
//   Backpressure: bytes noVNC has consumed. Main pauses the server socket above
//   a high watermark of unacknowledged vnc:data and resumes as acks arrive.
export interface VncAckMessage {
  channelId: string;
  bytes: number;
}
/**
 * The saved login for a VNC session. The one place a stored secret reaches the
 * renderer: noVNC authenticates client-side (VNC DES or Apple Remote Desktop),
 * so main can't do it for it. Released per session, on noVNC's request.
 */
export interface VncCredentials {
  username: string;
  password: string | null;
}

// ── Interactive sign-in prompts (event + invoke) ─────────────────────────────
//
// event↓ auth:prompt   AuthPromptEvent   — sent to the window that started the connect
// auth:respond         AuthRespondRequest → OkResult
// Main asks when a server sends a keyboard-interactive challenge it can't answer from the saved
// secret (MFA/OTP codes, "Verification code:"), or when a password is needed and none is saved.
// The connect call stays pending until the user answers or cancels (answers: null = cancel, which
// fails the connect with "Sign-in cancelled"). Prompts time out after 120 s.
export interface AuthPromptEvent {
  promptId: string;
  sessionLabel: string; // e.g. "deploy@web-1"
  /** From the server; may be empty. */
  title: string;
  instructions: string;
  prompts: { prompt: string; echo: boolean }[];
}
export interface AuthRespondRequest {
  promptId: string;
  answers: string[] | null;
  /** Save the single answer as the profile's password (only offered for a lone password prompt). */
  remember?: boolean;
}

// ── Saved port-forward rules (invoke) ────────────────────────────────────────
//
// Per-profile tunnels that start automatically when a session for that profile connects.
// portForward:listSaved { profileId }                   → SavedForwardRule[]
// portForward:saveRule  SavedForwardRule (id "" = new)  → SavedForwardRule
// portForward:deleteRule { id }                         → OkResult
export interface SavedForwardRule {
  id: string;
  profileId: string;
  type: PortForwardType;
  srcHost: string;
  srcPort: number;
  dstHost?: string | null;
  dstPort?: number | null;
  autoStart: boolean;
  label?: string | null;
}

// ── Channel name constants (single source of truth for both layers) ───────────

export const IPC = {
  connections: {
    list: "connections:list",
    get: "connections:get",
    create: "connections:create",
    update: "connections:update",
    delete: "connections:delete",
    moveToFolder: "connections:moveToFolder",
    checkReachability: "connections:checkReachability",
    export: "connections:export",
    import: "connections:import",
  },
  connectionSync: {
    getStatus: "connectionSync:getStatus",
    configure: "connectionSync:configure",
    disable: "connectionSync:disable",
    syncNow: "connectionSync:syncNow",
    statusChanged: "connectionSync:statusChanged",
  },
  tools: {
    portScanStart: "tools:portScan:start",
    networkScanStart: "tools:networkScan:start",
    cancelScan: "tools:scan:cancel",
    localNetworks: "tools:localNetworks",
    folderCompare: "tools:folderCompare",
    folderCompareDiff: "tools:folderCompareDiff",
    folderCompareApply: "tools:folderCompareApply",
    sshKeysList: "sshKeys:list",
    sshKeysGenerate: "sshKeys:generate",
    sshKeysImport: "sshKeys:import",
    sshKeysUpdate: "sshKeys:update",
    sshKeysDelete: "sshKeys:delete",
    portScanProgress: "tools:portScan:progress",
    networkScanProgress: "tools:networkScan:progress",
    scanDone: "tools:scan:done",
    cronRead: "tools:cron:read",
    cronWrite: "tools:cron:write",
    logStart: "tools:log:start",
    logPause: "tools:log:pause",
    logCancel: "tools:log:cancel",
    logData: "tools:log:data",
    logDone: "tools:log:done",
    brewStatus: "tools:brew:status",
    brewInstalled: "tools:brew:installed",
    brewSearch: "tools:brew:search",
    brewStart: "tools:brew:start",
    brewCancel: "tools:brew:cancel",
    brewOutput: "tools:brew:output",
    brewDone: "tools:brew:done",
  },
  folders: {
    create: "folders:create",
    rename: "folders:rename",
    delete: "folders:delete",
  },
  session: {
    connect: "session:connect",
    openLocal: "session:openLocal",
    x11Status: "session:x11Status",
    serialPorts: "session:serialPorts",
    disconnected: "session:disconnected",
    disconnect: "session:disconnect",
    list: "session:list",
  },
  workspaces: {
    list: "workspaces:list",
    save: "workspaces:save",
    delete: "workspaces:delete",
  },
  remote: {
    list: "remote:list",
    mkdir: "remote:mkdir",
    rename: "remote:rename",
    delete: "remote:delete",
    readFile: "remote:readFile",
    search: "remote:search",
    cancelSearch: "remote:cancelSearch",
  },
  local: {
    list: "local:list",
    roots: "local:roots",
    mkdir: "local:mkdir",
    rename: "local:rename",
    delete: "local:delete",
    readFile: "local:readFile",
    writeFile: "local:writeFile",
  },
  edit: {
    open: "edit:open",
    saved: "edit:saved",
    error: "edit:error",
    quickOpen: "edit:quickOpen",
    quickSave: "edit:quickSave",
    unsavedCount: "edit:unsavedCount",
    hold: "edit:hold",
    held: "edit:held",
  },
  remotePlaces: {
    listBookmarks: "remotePlaces:listBookmarks",
    addBookmark: "remotePlaces:addBookmark",
    removeBookmark: "remotePlaces:removeBookmark",
    listRecents: "remotePlaces:listRecents",
    recordVisit: "remotePlaces:recordVisit",
  },
  transfer: {
    upload: "transfer:upload",
    download: "transfer:download",
    cancel: "transfer:cancel",
    progress: "transfer:progress",
    done: "transfer:done",
    error: "transfer:error",
    queued: "transfer:queued",
    active: "transfer:active",
    checkConflicts: "transfer:checkConflicts",
    uploadFolder: "transfer:uploadFolder",
    downloadFolder: "transfer:downloadFolder",
    list: "transfer:list",
    retry: "transfer:retry",
    dismiss: "transfer:dismiss",
    reveal: "transfer:reveal",
    updated: "transfer:updated",
    removed: "transfer:removed",
  },
  transferSchedule: {
    list: "transferSchedule:list",
    create: "transferSchedule:create",
    cancel: "transferSchedule:cancel",
    dismiss: "transferSchedule:dismiss",
    updated: "transferSchedule:updated",
    removed: "transferSchedule:removed",
  },
  sync: {
    plan: "sync:plan",
    execute: "sync:execute",
    progress: "sync:progress",
    diff: "sync:diff",
    cancel: "sync:cancel",
  },
  terminal: {
    open: "terminal:open",
    resize: "terminal:resize",
    close: "terminal:close",
    input: "terminal:input",
    data: "terminal:data",
    exit: "terminal:exit",
    ack: "terminal:ack",
  },
  portForward: {
    start: "portForward:start",
    stop: "portForward:stop",
    list: "portForward:list",
    update: "portForward:update",
  },
  display: {
    connect: "display:connect",
    resize: "display:resize",
    disconnect: "display:disconnect",
    status: "display:status",
    trustPrompt: "display:trustPrompt",
    trustDecision: "display:trustDecision",
    setVisible: "display:setVisible",
    detach: "display:detach",
    sendCtrlAltDel: "display:sendCtrlAltDel",
    setResolution: "display:setResolution",
    desktop: "display:desktop",
  },
  sessionImport: {
    parseIni: "sessionImport:parseIni",
  },
  vnc: {
    open: "vnc:open",
    send: "vnc:send",
    close: "vnc:close",
    credentials: "vnc:credentials",
    data: "vnc:data",
    closed: "vnc:closed",
    ack: "vnc:ack",
  },
  preferences: {
    get: "preferences:get",
    update: "preferences:update",
    changed: "preferences:changed",
  },
  servers: {
    list: "servers:list",
    start: "servers:start",
    stop: "servers:stop",
    status: "servers:status",
  },
  sshConfig: {
    list: "sshConfig:list",
  },
  snippet: {
    list: "snippet:list",
    create: "snippet:create",
    update: "snippet:update",
    delete: "snippet:delete",
  },
  activityLog: {
    list: "activityLog:list",
  },
  settings: {
    getAiSuggestConfig: "settings:getAiSuggestConfig",
    setAiSuggestConfig: "settings:setAiSuggestConfig",
    getNotificationsEnabled: "settings:getNotificationsEnabled",
    setNotificationsEnabled: "settings:setNotificationsEnabled",
  },
  ai: {
    suggest: "ai:suggest",
  },
  // window:openSettings                      → void
  // window:closeSettings                     → void
  // window:openSessionWindow { sessionId }   → void   (the new window takes over the session; see session-ownership.ts)
  window: {
    openSettings: "window:openSettings",
    closeSettings: "window:closeSettings",
    openSessionWindow: "window:openSessionWindow",
  },
  // event↓ menu:action  (action: MenuAction, see shared/menu-actions.ts) — sent to the focused window
  menu: {
    action: "menu:action",
  },
  auth: {
    prompt: "auth:prompt",
    respond: "auth:respond",
  },
  portForwardRules: {
    listSaved: "portForward:listSaved",
    saveRule: "portForward:saveRule",
    deleteRule: "portForward:deleteRule",
  },
} as const;
