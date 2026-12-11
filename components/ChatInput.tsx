"use client";

import React, { useRef, useState, useCallback, useEffect, useImperativeHandle, forwardRef, KeyboardEvent } from "react";
import type { BuiltinSlashCommandResult, CompactResultInfo, QueuedMessages, QueuedMessageItem, SlashCommandInfo } from "@/hooks/useAgentSession";
import { clearDraft, clearDraftIfUnchanged, getDraft, prependDraftMessage, setDraft, type ChatDraftImage } from "@/lib/draft-store";
import { chatRuntimeCommand, supportsExtendedChat, type AgentEngine } from "@/lib/engine";
import { slashArgumentCompletions, type SlashArgumentCompletion } from "@/lib/slash-command-arguments";
import {
  MAX_ATTACHED_IMAGES,
  MAX_SOURCE_IMAGE_BYTES,
  isBase64ImageWithinLimits,
  nextImageByteLimit,
  totalImageBytes,
} from "@/lib/image-attachments";
import { detectImageType, prepareImage } from "@/lib/image-prepare";
import {
  buildEntriesFromFiles, buildAtInsertText, extractAtQuery, filterFileEntries,
  type AtQueryMatch, type FileIndexEntry,
} from "@/lib/file-fuzzy";
import { encodeFilePathForApi } from "@/lib/file-paths";
import { MAX_UPLOAD_FILE_BYTES, MAX_UPLOAD_TOTAL_BYTES } from "@/lib/file-upload-limits";
import { appendFileAttachments, isAttachedFile, type AttachedFile } from "@/lib/file-attachments";
import { extractMessageFiles, summarizeUserMessage } from "@/lib/user-message-content";
import { FileAttachment } from "./FileAttachment";
import { useTodoListAttachment } from "./TodoAttachment";
import {
  collapsePastedBlocks, expandPastedTokens, isCommandDraft, livePastedTexts, nextPastedTextId, normalizePastedText,
  pastedTextToken, repairPastedTokenEdit, shouldCollapsePaste, snapCaretOutOfToken, splitPastedTokens,
  type PastedText,
} from "@/lib/pasted-text";
import { moveSendTranslation, readSendTranslation, requestTranslation, writeSendTranslation } from "@/lib/translate-client";
import { convertPromptPunctuation, readPunctuationConversion, removePromptSpaces, spaceRemoval } from "@/lib/punctuation-conversion";
import { TRANSLATE_DIRECTIONS, type TranslateDirection } from "@/lib/translate-text";
import { useTranslateAvailable } from "@/hooks/useTranslate";
import { FolderIcon, getFileIcon } from "./FileIcons";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useI18n } from "@/hooks/useI18n";
import { InlineConfirmation } from "./InlineConfirmation";
import { ComposerActions } from "./ComposerActions";

export interface AttachedImage {
  data: string;   // base64, no prefix
  mimeType: string;
  previewUrl: string; // object URL for display
}

interface ModelOption {
  provider: string;
  modelId: string;
  name: string;
  resolvedModel?: string;
}

interface Props {
  engine?: AgentEngine;
  onSend: (message: string, images?: AttachedImage[]) => void | boolean | Promise<void | boolean>;
  onAbort: () => void;
  onSteer?: (message: string, images?: AttachedImage[]) => void | boolean | Promise<void | boolean>;
  onFollowUp?: (message: string, images?: AttachedImage[]) => void | boolean | Promise<void | boolean>;
  onPromptWithStreamingBehavior?: (message: string, behavior: "steer" | "followUp", images?: AttachedImage[]) => void | boolean | Promise<void | boolean>;
  isStreaming: boolean;
  model?: { provider: string; modelId: string } | null;
  isAutoModelSelection?: boolean;
  modelNames?: Record<string, string>;
  modelList?: { id: string; name: string; provider: string; resolvedModel?: string }[];
  modelError?: string | null;
  /** Diagnostics from resolving `enabledModels`, e.g. a pattern that matched nothing. */
  modelScopeWarnings?: string[];
  onModelChange?: (provider: string, modelId: string) => void;
  onCompact?: () => void;
  onAbortCompaction?: () => void;
  isCompacting?: boolean;
  compactError?: string | null;
  compactResult?: CompactResultInfo | null;
  toolPreset?: "none" | "default" | "full";
  onToolPresetChange?: (preset: "none" | "default" | "full") => void;
  thinkingLevel?: "auto" | "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
  onThinkingLevelChange?: (level: "auto" | "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max") => void;
  availableThinkingLevels?: string[] | null;
  thinkingLevelMap?: Record<string, string | null> | null;
  retryInfo?: { attempt: number; maxAttempts: number; errorMessage?: string } | null;
  queuedMessages?: QueuedMessages | null;
  inputHistory?: string[];
  onRecallQueuedMessage?: (item: QueuedMessageItem) => Promise<void>;
  recallingQueue?: boolean;
  slashCommands?: SlashCommandInfo[];
  slashCommandsLoading?: boolean;
  onLoadSlashCommands?: () => Promise<SlashCommandInfo[]> | SlashCommandInfo[];
  onBuiltinCommand?: (message: string) => Promise<BuiltinSlashCommandResult>;
  soundEnabled?: boolean;
  onSoundToggle?: () => void;
  onAudioUnlock?: () => void;
  draftKey?: string;
  /** Claude Code permission mode (default, acceptEdits, plan, auto). */
  permissionMode?: string | null;
  permissionModes?: string[];
  onPermissionModeChange?: (mode: string) => void;
  /** Session working directory — enables the @ file autocomplete menu */
  cwd?: string | null;
}

export interface ChatInputHandle {
  insertText: (text: string) => void;
  insertIfEmpty: (text: string) => void;
  editText: (text: string) => void;
  prependText: (text: string, notice?: string) => void;
  addFiles: (files: File[]) => void;
}

const TOOL_PRESETS = ["off", "default", "full"] as const;
const TOOL_PRESET_MAP: Record<"off" | "default" | "full", "none" | "default" | "full"> = { off: "none", default: "default", full: "full" };
const COMPOSITION_END_ENTER_GRACE_MS = 100;
const PROVIDER_NAMES: Record<string, string> = {
  "google-antigravity": "Google AntiGravity-login",
  "github-copilot": "GitHub Copilot",
  "openai-codex": "ChatGPT Plus/Pro",
  "codex-cli": "Codex CLI",
};

function formatProviderName(provider: string): string {
  return PROVIDER_NAMES[provider] ?? provider;
}

const MODEL_FILTER_THRESHOLD = 8;
const MODEL_OPTION_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

function compareModelOptions(a: ModelOption, b: ModelOption): number {
  return MODEL_OPTION_COLLATOR.compare(a.name || a.modelId, b.name || b.modelId)
    || MODEL_OPTION_COLLATOR.compare(a.provider, b.provider)
    || MODEL_OPTION_COLLATOR.compare(a.modelId, b.modelId);
}

export function filterModelOptions(options: ModelOption[], query: string): ModelOption[] {
  const normalizedQuery = query.trim().toLocaleLowerCase();
  if (!normalizedQuery) return options;

  return options.filter((option) => (
    `${option.name} ${option.modelId} ${option.resolvedModel ?? ""}`
      .toLocaleLowerCase()
      .includes(normalizedQuery)
  ));
}

const THINKING_LEVELS = ["auto", "off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export function thinkingLevelOptions(engine: AgentEngine | undefined, available?: string[] | null) {
  return THINKING_LEVELS.filter(level => {
    if (engine === "opencode") return level === "auto";
    if (engine === "claude") return level === "auto" || (level !== "off" && level !== "minimal" && Boolean(available?.includes(level)));
    return !available || available.length <= 1 || level === "auto" || available.includes(level);
  });
}
const THINKING_LEVEL_DESC_KEYS: Record<typeof THINKING_LEVELS[number], string> = {
  auto: "chat.thinkingUseDefault", off: "chat.thinkingOff", minimal: "chat.thinkingMinimal", low: "chat.thinkingLow",
  medium: "chat.thinkingMedium", high: "chat.thinkingHigh", xhigh: "chat.thinkingXhigh", max: "chat.thinkingMax",
};

function formatTokenCount(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}k`;
  return tokens.toLocaleString();
}

type SlashCommandPaletteItem = (SlashCommandInfo | {
  name: string;
  description: string;
  source: "builtin";
  argumentHint?: string;
}) & { completion?: SlashArgumentCompletion };

type SlashCommandSource = SlashCommandPaletteItem["source"];

const WEB_COMMAND_ALIASES: SlashCommandPaletteItem[] = [
  { name: "usage", description: "Show session message, token, and cost stats (alias for /session)", source: "builtin" },
  { name: "models", description: "Open model selector or switch model (alias for /model)", source: "builtin" },
  { name: "clear", description: "Start a new session (alias for /new)", source: "builtin" },
  { name: "help", description: "Show available slash commands and usage", source: "builtin" },
  { name: "compact", description: "chat.commandCompact", source: "builtin" },
  { name: "reload", description: "chat.commandReload", source: "builtin" },
  { name: "restart", description: "chat.commandRestart", source: "builtin" },
  { name: "name", description: "chat.commandName", source: "builtin" },
  { name: "session", description: "chat.commandSession", source: "builtin" },
  { name: "copy", description: "chat.commandCopy", source: "builtin" },
];

// Web conveniences plus the selected engine's live native command catalog.
export const BUILTIN_SLASH_COMMANDS: SlashCommandPaletteItem[] = WEB_COMMAND_ALIASES;

export function slashCommandsForEngine(engine: AgentEngine, native: SlashCommandInfo[], isStreaming = false): SlashCommandPaletteItem[] {
  const runtimeCommand = chatRuntimeCommand(engine);
  const visibleNative = native.filter(c => c.name !== runtimeCommand);
  const nativeNames = new Set(visibleNative.map((command) => command.name));
  const web = isStreaming ? [] : BUILTIN_SLASH_COMMANDS.filter((command) => {
    if (command.name === "restart") return command.name === runtimeCommand;
    if (engine === "claude" && nativeNames.has(command.name)) return false;
    if (!supportsExtendedChat(engine)) return !["compact", "reload", "session", "usage"].includes(command.name);
    return true;
  });
  return [...web, ...visibleNative];
}

const SLASH_SOURCES: SlashCommandSource[] = ["builtin", "omp", "pi", "claude", "extension", "prompt", "skill"];

const SLASH_SOURCE_GROUP_LABEL_KEYS: Record<SlashCommandSource, string> = {
  omp: "OMP",
  pi: "Pi",
  claude: "Claude Code",
  builtin: "chat.builtIn",
  extension: "chat.extensions",
  prompt: "chat.prompts",
  skill: "chat.skills",
};

const SLASH_SOURCE_ORDER: Record<SlashCommandSource, number> = {
  omp: 1,
  pi: 1,
  claude: 1,
  builtin: 0,
  extension: 1,
  prompt: 2,
  skill: 3,
};

function slashMatchRank(command: SlashCommandPaletteItem, query: string, t: (key: string) => string): number {
  const name = command.name.toLowerCase();
  const description = getSlashDescription(command, t).toLowerCase();
  if (name === query) return 0;
  if (name.startsWith(query)) return 1;
  if (name.includes(query)) return 2;
  if (description.includes(query)) return 3;
  return 4;
}

function getSlashDescription(command: SlashCommandPaletteItem, t: (key: string) => string): string {
  return command.source === "builtin" ? t(command.description) : command.description ?? "";
}

// Skill slash commands are named "skill:<skillName>"; look the skill up in the
// dormancy map fetched from /api/skills. Unknown skills are treated as active.
function isDormantSkillCommand(command: SlashCommandPaletteItem, dormancy: Record<string, boolean>): boolean {
  if (command.source !== "skill" || !command.name.startsWith("skill:")) return false;
  return dormancy[command.name.slice("skill:".length)] === true;
}

export function buildSlashCommandLayout(
  commands: SlashCommandPaletteItem[],
  dormancy: Record<string, boolean>,
) {
  let index = 0;
  const groups = SLASH_SOURCES
    .map((source) => {
      const sourceCommands = commands.filter((command) => command.source === source);
      const orderedCommands = source === "skill"
        ? [
            ...sourceCommands.filter((command) => !isDormantSkillCommand(command, dormancy)),
            ...sourceCommands.filter((command) => isDormantSkillCommand(command, dormancy)),
          ]
        : sourceCommands;
      return {
        source,
        items: orderedCommands.map((command) => ({ command, index: index++ })),
      };
    })
    .filter((group) => group.items.length > 0);

  return {
    commands: groups.flatMap((group) => group.items.map(({ command }) => command)),
    groups,
  };
}

function imageToDraftImage(image: AttachedImage): ChatDraftImage {
  return { data: image.data, mimeType: image.mimeType };
}

function draftImageToAttachedImage(image: ChatDraftImage): AttachedImage {
  return {
    ...image,
    previewUrl: `data:${image.mimeType};base64,${image.data}`,
  };
}

function draftImagesToAttachedImages(images: ChatDraftImage[] | undefined): AttachedImage[] {
  return (images ?? [])
    .filter(isBase64ImageWithinLimits)
    .slice(0, MAX_ATTACHED_IMAGES)
    .map(draftImageToAttachedImage);
}

function revokeImagePreview(image: AttachedImage): void {
  if (image.previewUrl.startsWith("blob:")) {
    URL.revokeObjectURL(image.previewUrl);
  }
}

function QueuedMessageRow({ kind, text, onEdit, disabled, state }: { kind: "steer" | "follow-up"; text: string; onEdit?: () => void; disabled?: boolean; state?: QueuedMessageItem["state"] }) {
  const { locale } = useI18n();
  // Queued text is already expanded; show the marker, not the pasted content.
  const label = summarizeUserMessage(text);
  return (
    <div
      title={label}
      style={{
        display: "flex",
        alignItems: "center",
        gap: 8,
        padding: "3px 10px",
        fontSize: 12,
        color: "var(--text-muted)",
        minWidth: 0,
      }}
    >
      <span
        style={{
          flexShrink: 0,
          fontSize: 10,
          fontFamily: "var(--font-mono)",
          padding: "1px 7px",
          borderRadius: 999,
          border: `1px solid ${kind === "steer" ? "color-mix(in srgb, var(--accent) 45%, transparent)" : "var(--border)"}`,
          color: kind === "steer" ? "var(--accent)" : "var(--text-dim)",
        }}
      >
        {kind}
      </span>
      <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", flex: 1 }}>{label}</span>
      {state === "unconfirmed" && <span>{locale === "zh-CN" ? "发送未确认" : "Delivery unconfirmed"}</span>}
      {state === "sending" && <span>{locale === "zh-CN" ? "发送中" : "Sending"}</span>}
      <button type="button" disabled={disabled || !onEdit} onClick={onEdit} style={{ flexShrink: 0, padding: "3px 6px", border: "1px solid var(--border)", borderRadius: 4, background: "var(--bg)", color: "var(--text)", opacity: disabled || !onEdit ? .5 : 1 }}>{state === "unconfirmed" ? (locale === "zh-CN" ? "取回副本" : "Recover copy") : (locale === "zh-CN" ? "取回编辑" : "Recall to edit")}</button>
    </div>
  );
}

function ModelNoticeBanner({ tone, title, body }: { tone: "error" | "warning"; title: string; body: string }) {
  const color = tone === "error" ? "239,68,68" : "234,179,8";
  return (
    <div
      role="alert"
      style={{
        display: "flex",
        alignItems: "flex-start",
        gap: 8,
        maxHeight: 120,
        marginBottom: 8,
        padding: "7px 10px",
        overflowY: "auto",
        border: `1px solid rgba(${color},0.3)`,
        borderRadius: 6,
        background: `rgba(${color},0.07)`,
        color: `rgb(${color})`,
        fontSize: 11,
        lineHeight: 1.45,
      }}
    >
      <svg
        width="13"
        height="13"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        style={{ flexShrink: 0, marginTop: 1 }}
        aria-hidden="true"
      >
        <path d="M10.3 2.9 1.8 17a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 2.9a2 2 0 0 0-3.4 0Z" />
        <line x1="12" y1="9" x2="12" y2="13" />
        <line x1="12" y1="17" x2="12.01" y2="17" />
      </svg>
      <div style={{ minWidth: 0 }}>
        <div style={{ fontWeight: 600 }}>{title}</div>
        <div style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{body}</div>
      </div>
    </div>
  );
}

export function ModelErrorBanner({ error }: { error?: string | null }) {
  if (!error) return null;
  return <ModelNoticeBanner tone="error" title="Model error" body={error} />;
}

/** Surfaces `enabledModels` patterns that matched nothing, so a typo is visible (#307). */
export function ModelScopeWarningBanner({ warnings }: { warnings?: string[] }) {
  if (!warnings || warnings.length === 0) return null;
  return (
    <ModelNoticeBanner
      tone="warning"
      title={warnings.length > 1 ? "Model scope warnings" : "Model scope warning"}
      body={warnings.join("\n")}
    />
  );
}

export const ChatInput = forwardRef<ChatInputHandle, Props>(function ChatInput({
  engine = "omp",
  onSend, onAbort, onSteer, onFollowUp, isStreaming, model, isAutoModelSelection, modelNames, modelList, modelError, modelScopeWarnings, onModelChange,
  onCompact, onAbortCompaction, isCompacting, compactError, compactResult, toolPreset, onToolPresetChange,
  thinkingLevel, onThinkingLevelChange, availableThinkingLevels, thinkingLevelMap,
  retryInfo, queuedMessages, inputHistory = [], onRecallQueuedMessage, recallingQueue,
  slashCommands, slashCommandsLoading, onLoadSlashCommands,
  onBuiltinCommand,
  soundEnabled, onSoundToggle, onAudioUnlock,
  onPromptWithStreamingBehavior,
  draftKey,
  cwd,
  permissionMode, permissionModes, onPermissionModeChange,
}: Props, ref) {
  const { t } = useI18n();
  const isMobile = useIsMobile();
  const [value, setValue] = useState(() => (draftKey ? getDraft(draftKey)?.value ?? "" : ""));
  const { chip: todoListChip, attach: attachTodoList } = useTodoListAttachment(value);
  const [draftNotice, setDraftNotice] = useState(() => draftKey ? getDraft(draftKey)?.notice : undefined);
  const [pendingEdit, setPendingEdit] = useState<{ text: string; expected: string; revision: number } | null>(null);
  const [modelDropdownOpen, setModelDropdownOpen] = useState(false);
  const [modelDropdownRect, setModelDropdownRect] = useState<{ top: number; left: number; width: number } | null>(null);
  const [modelFilter, setModelFilter] = useState("");
  const [toolDropdownOpen, setToolDropdownOpen] = useState(false);
  const [thinkingDropdownOpen, setThinkingDropdownOpen] = useState(false);
  const [permissionDropdownOpen, setPermissionDropdownOpen] = useState(false);
  const [controlsMenuOpen, setControlsMenuOpen] = useState(false);
  const [attachedImages, setAttachedImages] = useState<AttachedImage[]>(() => (
    draftKey ? draftImagesToAttachedImages(getDraft(draftKey)?.images) : []
  ));
  const [attachedFiles, setAttachedFiles] = useState<AttachedFile[]>(() => (
    draftKey ? getDraft(draftKey)?.files ?? [] : []
  ));
  // Content behind the `[paste #n …]` markers in `value`; expanded when sending.
  const [pastedTexts, setPastedTexts] = useState<PastedText[]>(() => (
    draftKey ? getDraft(draftKey)?.pastedTexts ?? [] : []
  ));
  const [attachmentBusy, setAttachmentBusy] = useState(false);
  const [queuedSendBusy, setQueuedSendBusy] = useState(false);
  const queuedSendRef = useRef(false);
  const normalSendRef = useRef(false);
  const composerMountedRef = useRef(true);
  useEffect(() => {
    composerMountedRef.current = true;
    return () => { composerMountedRef.current = false; };
  }, []);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const [attachmentNotice, setAttachmentNotice] = useState<string | null>(null);
  const trimmedValue = value.trimStart();
  const bashMode = attachedImages.length === 0 && attachedFiles.length === 0 && trimmedValue.startsWith("!");
  const bashExcluded = bashMode && trimmedValue.startsWith("!!");
  const [slashMenuOpen, setSlashMenuOpen] = useState(false);
  const [slashActiveIndex, setSlashActiveIndex] = useState(0);
  const [slashCursorAtEnd, setSlashCursorAtEnd] = useState(true);
  const [atQuery, setAtQuery] = useState<AtQueryMatch | null>(null);
  const [atMenuOpen, setAtMenuOpen] = useState(false);
  const [atActiveIndex, setAtActiveIndex] = useState(0);
  const [historyMenuOpen, setHistoryMenuOpen] = useState(false);
  const [historyActiveIndex, setHistoryActiveIndex] = useState(0);
  const [fileIndex, setFileIndex] = useState<{ cwd: string; entries: FileIndexEntry[]; truncated: boolean } | null>(null);
  const [fileIndexLoading, setFileIndexLoading] = useState(false);
  const [atServerResult, setAtServerResult] = useState<{ cwd: string; query: string; matches: FileIndexEntry[] } | null>(null);
  const [skillDormancyState, setSkillDormancyState] = useState<{
    cwd: string;
    values: Record<string, boolean>;
  } | null>(null);
  const skillDormancy = cwd && skillDormancyState?.cwd === cwd
    ? skillDormancyState.values
    : {};

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const modelDropdownPanelRef = useRef<HTMLDivElement>(null);
  const toolDropdownRef = useRef<HTMLDivElement>(null);
  const thinkingDropdownRef = useRef<HTMLDivElement>(null);
  const permissionDropdownRef = useRef<HTMLDivElement>(null);
  const controlsMenuRef = useRef<HTMLDivElement>(null);
  const historyMenuRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const isComposingRef = useRef(false);
  const lastCompositionEndAtRef = useRef(0);
  const slashCommandsRequestedRef = useRef(false);
  const pendingSlashCompletionRef = useRef<string | null>(null);
  const slashItemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const atItemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const historyItemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const fileIndexMetaRef = useRef<{ cwd: string; fetchedAt: number } | null>(null);
  const fileIndexFetchingRef = useRef<string | null>(null);
  const draftKeyRef = useRef(draftKey);
  const valueRef = useRef(value);
  const editRevisionRef = useRef(0);
  const attachedImagesRef = useRef(attachedImages);
  const attachedFilesRef = useRef(attachedFiles);
  const attachmentJobRef = useRef<AbortController | null>(null);
  const pastedTextsRef = useRef(pastedTexts);
  const pendingCaretRef = useRef<{ value: string; caret: number } | null>(null);
  const lastCaretRef = useRef<number | null>(null);
  valueRef.current = value;
  attachedImagesRef.current = attachedImages;
  attachedFilesRef.current = attachedFiles;
  pastedTextsRef.current = pastedTexts;

  const replaceAttachedFiles = useCallback((files: AttachedFile[]) => {
    attachedFilesRef.current = files;
    setAttachedFiles(files);
  }, []);

  const replacePastedTexts = useCallback((next: PastedText[]) => {
    pastedTextsRef.current = next;
    setPastedTexts(next);
  }, []);

  const replaceDraftText = useCallback((sent: string) => {
    // A sent message carries its pastes expanded; fold them back into markers.
    const restored = extractMessageFiles(sent);
    const { value: text, pastedTexts: pasted } = collapsePastedBlocks(restored.text);
    editRevisionRef.current++;
    replaceAttachedFiles(restored.files);
    valueRef.current = text;
    replacePastedTexts(pasted);
    setValue(text); setDraftNotice(undefined); setHistoryMenuOpen(false); setAtQuery(null);
    if (draftKeyRef.current) setDraft(draftKeyRef.current, { value: text, images: attachedImagesRef.current.map(imageToDraftImage), files: restored.files, pastedTexts: pasted });
    requestAnimationFrame(() => {
      const ta = textareaRef.current;
      if (ta) { ta.focus(); ta.setSelectionRange(text.length, text.length); ta.scrollIntoView({ block: "nearest" }); }
    });
  }, [replacePastedTexts, replaceAttachedFiles]);

  useImperativeHandle(ref, () => ({
    editText(text: string) {
      const current = valueRef.current;
      if (attachedFilesRef.current.length || (current.trim() && current !== text)) setPendingEdit({ text, expected: current, revision: editRevisionRef.current });
      else replaceDraftText(text);
    },
    insertIfEmpty(text: string) {
      const ta = textareaRef.current;
      const current = ta ? ta.value : value;
      if (current.trim() || attachedFilesRef.current.length) return;
      replaceDraftText(text);
      setAtQuery(null);
      requestAnimationFrame(() => {
        if (!ta) return;
        ta.focus();
        ta.style.height = "auto";
        ta.style.height = `${Math.min(ta.scrollHeight, 200)}px`;
      });
    },
    prependText(text: string, notice?: string) {
      if (notice) setDraftNotice(notice);
      if (!text.trim()) return;
      const ta = textareaRef.current;
      const current = ta ? ta.value : value;
      // Mirrors the TUI's queue restore: queued text first, then whatever
      // the user already typed, separated by a blank line.
      const restored = prependDraftMessage({ value: current, images: [], files: attachedFilesRef.current, pastedTexts: pastedTextsRef.current }, text);
      const combined = restored.value;
      replaceAttachedFiles(restored.files ?? []);
      replacePastedTexts(restored.pastedTexts ?? []);
      editRevisionRef.current++;
      valueRef.current = combined;
      setValue(combined);
      setAtQuery(null);
      requestAnimationFrame(() => {
        if (!ta) return;
        ta.focus();
        ta.setSelectionRange(combined.length, combined.length);
        ta.style.height = "auto";
        ta.style.height = `${Math.min(ta.scrollHeight, 200)}px`;
      });
    },
    insertText(text: string) {
      editRevisionRef.current++;
      const ta = textareaRef.current;
      if (!ta) {
        setValue((v) => v + (v ? " " : "") + text);
        return;
      }
      const start = ta.selectionStart ?? ta.value.length;
      const end = ta.selectionEnd ?? ta.value.length;
      const before = ta.value.slice(0, start);
      const after = ta.value.slice(end);
      const sep = before.length > 0 && !before.endsWith(" ") ? " " : "";
      const newVal = before + sep + text + after;
      setValue(newVal);
      setAtQuery(null);
      requestAnimationFrame(() => {
        if (!ta) return;
        const pos = start + sep.length + text.length;
        ta.setSelectionRange(pos, pos);
        ta.focus();
        ta.style.height = "auto";
        ta.style.height = `${Math.min(ta.scrollHeight, 200)}px`;
      });
    },
    addFiles(files: File[]) {
      void processFiles(files);
    },
  }));

  // A switched/unmounted composer must never receive another draft's uploads.
  useEffect(() => {
    setAttachmentBusy(false);
    setAttachmentError(null);
    setAttachmentNotice(null);
    return () => {
      attachmentJobRef.current?.abort();
      attachmentJobRef.current = null;
    };
  }, [draftKey, cwd]);

  // Files stay as independent cards; only the native prompt carries their disk metadata.
  // They can still be queued as text. Images are native attachments, converted and shrunk as needed;
  // one this browser cannot decode becomes a file card, and the composer says so.
  const processFiles = useCallback(async (files: File[]) => {
    if (!files.length) return;
    if (attachmentJobRef.current) {
      setAttachmentError(t("chat.uploadWait"));
      return;
    }
    const job = new AbortController();
    attachmentJobRef.current = job;
    setAttachmentBusy(true);
    setAttachmentError(null);
    setAttachmentNotice(null);
    try {
      const images: Array<{ file: File; type: string }> = [];
      const uploadFiles: File[] = [];
      const queuedImageNames = new Set<string>();
      for (const file of files) {
        const type = await detectImageType(file).catch(() => {
          throw new Error(t("chat.fileReadFailed", { name: file.name }));
        });
        // Running queues accept file references but not native image blocks.
        if (type && !(isStreaming && cwd)) images.push({ file, type });
        else {
          uploadFiles.push(file);
          if (type) queuedImageNames.add(file.name);
        }
      }
      const assertUploadable = () => {
        const oversized = uploadFiles.find((file) => file.size > MAX_UPLOAD_FILE_BYTES);
        if (oversized) throw new Error(t("chat.uploadTooLarge", { name: oversized.name }));
        if (uploadFiles.reduce((total, file) => total + file.size, 0) > MAX_UPLOAD_TOTAL_BYTES) {
          throw new Error(t("chat.uploadTotalTooLarge"));
        }
      };
      if (uploadFiles.length && !cwd) throw new Error(t("chat.uploadNeedsDirectory"));
      assertUploadable();
      if (attachedImagesRef.current.length + images.length > MAX_ATTACHED_IMAGES) {
        throw new Error(t("chat.imagesTooMany", { max: MAX_ATTACHED_IMAGES }));
      }
      const oversizedImage = images.find(({ file }) => file.size > MAX_SOURCE_IMAGE_BYTES);
      if (oversizedImage) {
        throw new Error(t("chat.imageTooLarge", { name: oversizedImage.file.name, max: MAX_SOURCE_IMAGE_BYTES / (1024 * 1024) }));
      }

      const newImages: AttachedImage[] = [];
      const undecodable: string[] = [];
      // One at a time: a decoded photo can take over 100MB of memory.
      for (const [index, { file, type }] of images.entries()) {
        const attached = [...attachedImagesRef.current, ...newImages];
        const limit = nextImageByteLimit(totalImageBytes(attached), attached.length, images.length - index);
        const prepared = await prepareImage(file, type, limit).catch(() => {
          throw new Error(t("chat.fileReadFailed", { name: file.name }));
        });
        if (job.signal.aborted) return;
        if (prepared) {
          newImages.push(draftImageToAttachedImage(prepared));
        } else {
          if (file.size > MAX_UPLOAD_FILE_BYTES) throw new Error(t("chat.imageUnsupportedTooLarge", { name: file.name }));
          undecodable.push(file.name);
          uploadFiles.push(file);
        }
      }
      if (undecodable.length) {
        if (!cwd) throw new Error(t("chat.imageUnsupported", { names: undecodable.join(", ") }));
        assertUploadable();
      }
      if (job.signal.aborted) return;
      if (newImages.length) {
        editRevisionRef.current++;
        setAttachedImages((prev) => [...prev, ...newImages]);
      }
      if (uploadFiles.length && cwd) {
        const formData = new FormData();
        uploadFiles.forEach((file) => formData.append("files", file, file.name));
        const response = await fetch(`/api/files/${encodeFilePathForApi(cwd)}?type=attachment`, {
          method: "POST",
          body: formData,
          signal: job.signal,
        });
        const result = await response.json().catch(() => ({})) as {
          attachments?: AttachedFile[];
          errors?: Array<{ name: string; error: string }>;
          error?: string;
        };
        if (job.signal.aborted) return;
        if (!response.ok) throw new Error(result.error ?? t("chat.uploadFailed", { status: response.status }));
        const files = Array.isArray(result.attachments) ? result.attachments.filter(isAttachedFile) : [];
        if (files.length) {
          window.dispatchEvent(new Event("omp-web:files-changed"));
          editRevisionRef.current++;
          replaceAttachedFiles([...attachedFilesRef.current, ...files]);
          setAtQuery(null);
          setFileIndex(null);
          fileIndexMetaRef.current = null;
          textareaRef.current?.focus();
          const asFiles = undecodable.filter((name) => files.some((file) => file.name === name));
          if (asFiles.length) setAttachmentNotice(t("chat.imageAsFile", { names: asFiles.join(", ") }));
          else if (files.some((file) => queuedImageNames.has(file.name))) setAttachmentNotice(t("chat.queuedImageAsFile"));
        }
        if (result.errors?.length) {
          setAttachmentError(result.errors.map(({ name, error }) => `${name}: ${error}`).join("\n"));
        } else if (!files.length) {
          throw new Error(t("chat.uploadFailed", { status: response.status }));
        } else {
          setAttachmentError(null);
        }
      } else {
        setAttachmentError(null);
      }
    } catch (error) {
      if (!job.signal.aborted) {
        setAttachmentError(error instanceof Error ? error.message : String(error));
      }
    } finally {
      if (attachmentJobRef.current === job) {
        attachmentJobRef.current = null;
        setAttachmentBusy(false);
      }
    }
  }, [cwd, isStreaming, t, replaceAttachedFiles]);

  const removeFile = useCallback((index: number) => {
    editRevisionRef.current++;
    replaceAttachedFiles(attachedFilesRef.current.filter((_, i) => i !== index));
    setAttachmentError(null);
    setAttachmentNotice(null);
  }, [replaceAttachedFiles]);

  const removeImage = useCallback((index: number) => {
    editRevisionRef.current++;
    setAttachedImages((prev) => {
      const next = [...prev];
      const [removed] = next.splice(index, 1);
      if (removed) revokeImagePreview(removed);
      return next;
    });
  }, []);

  const clearImages = useCallback(() => {
    setAttachedImages((prev) => {
      prev.forEach(revokeImagePreview);
      return [];
    });
  }, []);

  const clearInput = useCallback(() => {
    setValue("");
    setDraftNotice(undefined);
    setAttachmentError(null);
    setAttachmentNotice(null);
    setAtQuery(null);
    setHistoryMenuOpen(false);
    if (draftKey) clearDraft(draftKey);
    if (draftKeyRef.current && draftKeyRef.current !== draftKey) clearDraft(draftKeyRef.current);
    clearImages();
    replaceAttachedFiles([]);
    replacePastedTexts([]);
    if (textareaRef.current) {
      textareaRef.current.style.height = "auto";
    }
  }, [clearImages, draftKey, replacePastedTexts, replaceAttachedFiles]);

  useEffect(() => {
    if (!draftKey || draftKeyRef.current !== draftKey) return;
    setDraft(draftKey, {
      value,
      images: attachedImages.map(imageToDraftImage),
      files: attachedFiles,
      pastedTexts: livePastedTexts(value, pastedTexts),
      notice: draftNotice,
    });
  }, [attachedImages, attachedFiles, pastedTexts, draftKey, value, draftNotice]);

  useEffect(() => {
    const previousDraftKey = draftKeyRef.current;
    if (previousDraftKey === draftKey) return;

    if (previousDraftKey) {
      setDraft(previousDraftKey, {
        value: valueRef.current,
        images: attachedImagesRef.current.map(imageToDraftImage),
        files: attachedFilesRef.current,
        pastedTexts: livePastedTexts(valueRef.current, pastedTextsRef.current),
        notice: getDraft(previousDraftKey)?.notice,
      });
    }

    // Promotion of a new chat must carry a newer unsent edit to its real session ID.
    if (previousDraftKey?.startsWith("new:") && draftKey && !draftKey.startsWith("new:")) {
      const previous = getDraft(previousDraftKey);
      if (previous && !getDraft(draftKey)) setDraft(draftKey, previous);
      clearDraft(previousDraftKey);
    }
    const draft = draftKey ? getDraft(draftKey) : null;
    draftKeyRef.current = draftKey;
    setPendingEdit(null);
    setValue(draft?.value ?? "");
    replaceAttachedFiles(draft?.files ?? []);
    setPastedTexts(draft?.pastedTexts ?? []);
    setDraftNotice(draft?.notice);
    setAtQuery(null);
    setHistoryMenuOpen(false);
    setAttachedImages((prev) => {
      prev.forEach(revokeImagePreview);
      return draftImagesToAttachedImages(draft?.images);
    });
  }, [draftKey, replaceAttachedFiles]);

  useEffect(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    ta.style.height = "auto";
    if (value) ta.style.height = `${Math.min(ta.scrollHeight, 200)}px`;
  }, [value, isMobile]);

  useEffect(() => {
    return () => {
      attachedImagesRef.current.forEach(revokeImagePreview);
    };
  }, []);

  // Translate-before-send toggle: remembered per conversation (keyed like its
  // draft) and applied only while an API is configured. Other chats stay off.
  const translateAvailable = useTranslateAvailable();
  const [sendTranslation, setSendTranslation] = useState<TranslateDirection | null>(() => readSendTranslation(draftKey));
  const sendTranslationKeyRef = useRef(draftKey);
  useEffect(() => {
    const previousKey = sendTranslationKeyRef.current;
    if (previousKey === draftKey) return;
    sendTranslationKeyRef.current = draftKey;
    // A new chat keeps its choice when it becomes a session; the next new chat starts off.
    if (previousKey?.startsWith("new:") && draftKey && !draftKey.startsWith("new:")) moveSendTranslation(previousKey, draftKey);
    setSendTranslation(readSendTranslation(draftKey));
  }, [draftKey]);
  const activeSendTranslation = translateAvailable ? sendTranslation : null;
  const [translatingForSend, setTranslatingForSend] = useState<TranslateDirection | null>(null);
  // An error belongs to the exact draft it was produced for; any edit or draft switch retires it.
  const [translateError, setTranslateError] = useState<{ message: string; text: string; key: string | undefined } | null>(null);
  const activeTranslateError = translateError && translateError.text === value && translateError.key === draftKey ? translateError : null;
  const translateJobRef = useRef<AbortController | null>(null);

  // Off → ZH→EN → EN→ZH → off.
  const cycleSendTranslation = useCallback(() => {
    const next = sendTranslation === null ? TRANSLATE_DIRECTIONS[0] : sendTranslation === TRANSLATE_DIRECTIONS[0] ? TRANSLATE_DIRECTIONS[1] : null;
    writeSendTranslation(sendTranslationKeyRef.current, next);
    setSendTranslation(next);
    setTranslateError(null);
  }, [sendTranslation]);

  /**
   * The message as it will be sent. With the toggle on, the typed text is
   * translated (paste markers and `!`/`/` drafts stay as written), then expanded
   * and punctuation-converted according to browser settings. Null means
   * do not send: the translation failed or was cancelled, or the draft changed.
   */
  const prepareOutgoing = useCallback(async (draft: string, pasted: PastedText[], files: AttachedFile[]): Promise<string | null> => {
    const raw = expandPastedTokens(draft, pasted).trim();
    if (isCommandDraft(draft)) return appendFileAttachments(raw, files);
    // Add metadata last: translation and punctuation conversion must never rewrite a filename/path
    // or the attached todo list.
    const convert = (text: string) => {
      const converted = convertPromptPunctuation(text, readPunctuationConversion());
      return attachTodoList(appendFileAttachments(spaceRemoval.read() ? removePromptSpaces(converted) : converted, files));
    };
    const direction = activeSendTranslation;
    if (!direction) return convert(raw);
    const parts = splitPastedTokens(draft);
    const sources = parts.filter((part) => !part.token && part.text.trim()).map((part) => part.text);
    if (!sources.length) return convert(raw);
    const job = new AbortController();
    translateJobRef.current = job;
    const revision = editRevisionRef.current;
    const key = draftKeyRef.current;
    setTranslatingForSend(direction);
    setTranslateError(null);
    try {
      const translated = await requestTranslation(sources, direction, job.signal);
      if (job.signal.aborted || !composerMountedRef.current) return null;
      if (editRevisionRef.current !== revision || draftKeyRef.current !== key || valueRef.current !== draft) {
        setTranslateError({ message: t("translate.draftChanged"), text: valueRef.current, key: draftKeyRef.current });
        return null;
      }
      let index = 0;
      const next = parts.map((part) => (!part.token && part.text.trim() ? translated[index++] : part.text)).join("");
      return convert(expandPastedTokens(next, pasted).trim());
    } catch (error) {
      if (!job.signal.aborted && composerMountedRef.current) {
        setTranslateError({ message: t("translate.sendFailed", { error: error instanceof Error ? error.message : String(error) }), text: valueRef.current, key: draftKeyRef.current });
      }
      return null;
    } finally {
      if (translateJobRef.current === job) {
        translateJobRef.current = null;
        if (composerMountedRef.current) setTranslatingForSend(null);
      }
    }
  }, [activeSendTranslation, attachTodoList, t]);

  const cancelSendTranslation = useCallback(() => {
    translateJobRef.current?.abort();
    translateJobRef.current = null;
    setTranslatingForSend(null);
  }, []);

  // A switched or unmounted composer must not send another draft's translation.
  useEffect(() => () => {
    translateJobRef.current?.abort();
    translateJobRef.current = null;
    setTranslatingForSend(null);
  }, [draftKey]);

  const handleSend = useCallback(async () => {
    const text = expandPastedTokens(value, pastedTexts).trim();
    const msg = appendFileAttachments(text, attachedFiles);
    if (!msg && !attachedImages.length) return;
    const runtimeCommand = chatRuntimeCommand(engine);
    if (runtimeCommand && text.split(/\s/, 1)[0] === `/${runtimeCommand}` && (attachedImages.length || attachedFiles.length)) {
      setAttachmentError(t("chat.runtimeNoArgs", { command: runtimeCommand }));
      return;
    }
    if (isStreaming || attachmentJobRef.current || normalSendRef.current) return;
    onAudioUnlock?.();
    normalSendRef.current = true;
    const sentKey = draftKeyRef.current;
    const sentRevision = editRevisionRef.current;
    const sentDraft = { value, images: attachedImages.map(imageToDraftImage), files: attachedFiles, pastedTexts: livePastedTexts(value, pastedTexts) };
    const clearAccepted = () => {
      if (editRevisionRef.current !== sentRevision) return;
      if (sentKey) clearDraftIfUnchanged(sentKey, sentDraft);
      const currentKey = draftKeyRef.current;
      const sameComposer = currentKey === sentKey || (sentKey?.startsWith("new:") && currentKey && !currentKey.startsWith("new:"));
      const sameImages = attachedImagesRef.current.length === attachedImages.length
        && attachedImagesRef.current.every((image, i) => image.data === attachedImages[i].data && image.mimeType === attachedImages[i].mimeType);
      const sameFiles = attachedFilesRef.current.length === attachedFiles.length
        && attachedFilesRef.current.every((file, i) => file.path === attachedFiles[i].path);
      if (composerMountedRef.current && sameComposer && valueRef.current === value && sameImages && sameFiles) clearInput();
    };
    try {
      if (!attachedImages.length && msg.startsWith("/") && onBuiltinCommand) {
        const result = await onBuiltinCommand(msg);
        if (result.handled) {
          if (!result.error) clearAccepted();
          return;
        }
      }
      const outgoing = msg ? await prepareOutgoing(value, pastedTexts, attachedFiles) : msg;
      if (outgoing === null) return;
      const accepted = await onSend(outgoing, attachedImages.length ? attachedImages : undefined);
      if (accepted !== false) clearAccepted();
    } catch { /* A failed or ambiguous send retains the draft. */ }
    finally { normalSendRef.current = false; }
  }, [value, attachedImages, attachedFiles, pastedTexts, isStreaming, onBuiltinCommand, onSend, clearInput, onAudioUnlock, prepareOutgoing, engine, t]);

  const slashQuery = !attachedFiles.length && value.startsWith("/") && !/[\r\n]/.test(value)
    ? value.slice(1).toLowerCase()
    : null;
  const slashArgumentMode = slashQuery !== null && /\s/.test(slashQuery);

  const filteredSlashCommands = (() => {
    if (slashQuery === null) return [];
    const commands = slashCommandsForEngine(engine, slashCommands ?? [], isStreaming);
    if (slashArgumentMode) {
      const commandName = value.slice(1).split(/\s/, 1)[0];
      const command = commands.find((item) => item.name === commandName);
      return command ? slashArgumentCompletions(value, [command]).map((completion) => ({ ...command, completion })) : [];
    }
    return commands
      .filter((command) => {
        const name = command.name.toLowerCase();
        const description = getSlashDescription(command, t).toLowerCase();
        return name.includes(slashQuery) || description.includes(slashQuery);
      })
      .sort((a, b) => {
        const rankDelta = slashMatchRank(a, slashQuery, t) - slashMatchRank(b, slashQuery, t);
        if (rankDelta !== 0) return rankDelta;
        return SLASH_SOURCE_ORDER[a.source] - SLASH_SOURCE_ORDER[b.source]
          || MODEL_OPTION_COLLATOR.compare(a.name, b.name);
      });
  })();

  const {
    commands: displayedSlashCommands,
    groups: groupedSlashCommands,
  } = buildSlashCommandLayout(filteredSlashCommands, skillDormancy);
  const slashMenuVisible = slashMenuOpen && slashQuery !== null && slashCursorAtEnd
    && (!slashArgumentMode || filteredSlashCommands.length > 0);

  const slashCommandCountLabel = filteredSlashCommands.length === 1
    ? t(slashQuery ? "chat.match" : "chat.command")
    : t(slashQuery ? "chat.matches" : "chat.commands", { count: filteredSlashCommands.length });
  const hasInputText = Boolean(value.trim() || attachedFiles.length);
  const commandDraft = attachedFiles.length === 0 && value.trimStart().startsWith("/");
  const runtimeCommand = chatRuntimeCommand(engine);
  const runtimeCommandDraft = runtimeCommand && value.trimStart().split(/\s/, 1)[0] === `/${runtimeCommand}`;
  const canQueueStreamingMessage = !runtimeCommandDraft && hasInputText && attachedImages.length === 0 && !attachmentBusy && !queuedSendBusy
    && !(engine === "claude" && commandDraft);
  const canQueueFollowUpMessage = canQueueStreamingMessage && !commandDraft;

  // ── @ file autocomplete ──────────────────────────────────────────────────
  // Recomputed from the text before the caret on every change/caret move.
  // Disabled entirely when there is no cwd (new session without a directory).
  const updateAtQuery = useCallback((text: string, cursor: number | null) => {
    if (!cwd) {
      setAtQuery(null);
      return;
    }
    const pos = cursor ?? text.length;
    setAtQuery(extractAtQuery(text.slice(0, pos)));
  }, [cwd]);

  const atQueryText = atQuery?.query ?? null;
  const atLocalMatches: FileIndexEntry[] = React.useMemo(() => (
    atQueryText !== null && fileIndex && fileIndex.cwd === cwd
      ? filterFileEntries(fileIndex.entries, atQueryText)
      : []
  ), [atQueryText, fileIndex, cwd]);

  // When the client index is truncated (repo larger than the index cap),
  // local filtering cannot see deep files, so queries are also ranked
  // server-side against the full listing. Local matches render immediately
  // and are replaced when the (debounced) server result for the current
  // query arrives; stale responses are ignored via the query/cwd tag.
  const needsServerSearch = Boolean(atQueryText && fileIndex?.truncated && fileIndex.cwd === cwd);
  useEffect(() => {
    if (!needsServerSearch || !cwd || !atQueryText) return;
    const fetchCwd = cwd;
    const query = atQueryText;
    const timer = setTimeout(() => {
      fetch(`/api/file-index?cwd=${encodeURIComponent(fetchCwd)}&q=${encodeURIComponent(query)}`)
        .then((res) => {
          if (!res.ok) throw new Error(`file search failed: ${res.status}`);
          return res.json() as Promise<{ matches?: FileIndexEntry[] }>;
        })
        .then((data) => setAtServerResult({ cwd: fetchCwd, query, matches: data.matches ?? [] }))
        .catch(() => {
          // Keep showing local matches; the next keystroke retries.
        });
    }, 150);
    return () => clearTimeout(timer);
  }, [needsServerSearch, atQueryText, cwd]);

  const serverResultInUse = needsServerSearch
    && atServerResult !== null
    && atServerResult.cwd === cwd
    && atServerResult.query === atQueryText;
  const atMatches: FileIndexEntry[] = serverResultInUse ? atServerResult.matches : atLocalMatches;

  // Open/reset the menu whenever the @token appears or changes (mirrors the
  // slash menu: Escape closes it, the next keystroke re-opens it).
  const atTokenKey = atQuery === null ? null : `${atQuery.start}:${atQuery.quoted ? 1 : 0}:${atQuery.query}`;
  useEffect(() => {
    if (atTokenKey === null) {
      setAtMenuOpen(false);
      setAtActiveIndex(0);
      return;
    }
    setAtMenuOpen(true);
    setAtActiveIndex(0);
  }, [atTokenKey]);

  // Fetch the file index when the menu opens. The server caches per cwd for
  // ~10s, so re-opening refreshes cheaply; while typing nothing refetches.
  const atTokenActive = atQuery !== null;
  useEffect(() => {
    if (!atTokenActive || !cwd) return;
    const meta = fileIndexMetaRef.current;
    if (meta && meta.cwd === cwd && Date.now() - meta.fetchedAt < 10_000) return;
    if (fileIndexFetchingRef.current === cwd) return;
    fileIndexFetchingRef.current = cwd;
    const fetchCwd = cwd;
    setFileIndexLoading(true);
    fetch(`/api/file-index?cwd=${encodeURIComponent(fetchCwd)}`)
      .then((res) => {
        if (!res.ok) throw new Error(`file index failed: ${res.status}`);
        return res.json() as Promise<{ files?: string[]; truncated?: boolean }>;
      })
      .then((data) => {
        setFileIndex({ cwd: fetchCwd, entries: buildEntriesFromFiles(data.files ?? []), truncated: !!data.truncated });
        fileIndexMetaRef.current = { cwd: fetchCwd, fetchedAt: Date.now() };
      })
      .catch(() => {
        // Leave any previous index in place; next open retries.
        fileIndexMetaRef.current = null;
      })
      .finally(() => {
        fileIndexFetchingRef.current = null;
        setFileIndexLoading(false);
      });
  }, [atTokenActive, cwd]);

  const applyAtCompletion = useCallback((entry: FileIndexEntry) => {
    editRevisionRef.current++;
    if (!atQuery) return;
    const ta = textareaRef.current;
    const cursor = ta?.selectionStart ?? value.length;
    const before = value.slice(0, atQuery.start);
    let after = value.slice(cursor);
    // Completing inside a quoted token (@"my dir/… with the caret before the
    // closing quote): the replacement carries its own closing quote, so drop
    // the old one right after the caret (mirrors the TUI's applyCompletion).
    if (atQuery.quoted && after.startsWith('"')) {
      after = after.slice(1);
    }
    const insert = buildAtInsertText(entry.path, entry.isDir, atQuery.quoted);
    const newValue = before + insert.text + after;
    const newPos = before.length + insert.cursorOffset;
    setValue(newValue);
    // setValue alone does not fire onChange — re-derive the token here. Files
    // end with a space (token closes, menu hides); directories end with "/"
    // before the caret (token stays open for drill-down into the directory).
    setAtQuery(extractAtQuery(newValue.slice(0, newPos)));
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(newPos, newPos);
      el.style.height = "auto";
      el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
    });
  }, [atQuery, value]);

  useEffect(() => {
    if (atActiveIndex >= atMatches.length) {
      setAtActiveIndex(Math.max(0, atMatches.length - 1));
    }
  }, [atMatches.length, atActiveIndex]);

  useEffect(() => {
    atItemRefs.current.length = atMatches.length;
  }, [atMatches.length]);

  useEffect(() => {
    if (!atMenuOpen) return;
    atItemRefs.current[atActiveIndex]?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [atActiveIndex, atMenuOpen]);

  useEffect(() => {
    if (historyActiveIndex >= inputHistory.length) {
      setHistoryActiveIndex(Math.max(0, inputHistory.length - 1));
    }
  }, [inputHistory.length, historyActiveIndex]);

  useEffect(() => {
    historyItemRefs.current.length = inputHistory.length;
  }, [inputHistory.length]);

  useEffect(() => {
    if (!historyMenuOpen) return;
    historyItemRefs.current[historyActiveIndex]?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [historyActiveIndex, historyMenuOpen]);

  const applyHistoryInput = useCallback((sent: string) => {
    const restored = extractMessageFiles(sent);
    const { value: text, pastedTexts: pasted } = collapsePastedBlocks(restored.text);
    editRevisionRef.current++;
    replaceAttachedFiles(restored.files);
    replacePastedTexts(pasted);
    setValue(text);
    setHistoryMenuOpen(false);
    setHistoryActiveIndex(0);
    setAtQuery(null);
    requestAnimationFrame(() => {
      const ta = textareaRef.current;
      if (!ta) return;
      ta.focus();
      ta.setSelectionRange(text.length, text.length);
      ta.style.height = "auto";
      ta.style.height = `${Math.min(ta.scrollHeight, 200)}px`;
    });
  }, [replacePastedTexts, replaceAttachedFiles]);

  const applySlashCommand = useCallback((command: SlashCommandPaletteItem) => {
    editRevisionRef.current++;
    const nextValue = command.completion?.text ?? `/${command.name} `;
    pendingSlashCompletionRef.current = nextValue;
    setValue(nextValue);
    setSlashCursorAtEnd(true);
    setSlashMenuOpen(false);
    setSlashActiveIndex(0);
  }, []);

  React.useLayoutEffect(() => {
    const completion = pendingSlashCompletionRef.current;
    pendingSlashCompletionRef.current = null;
    const ta = textareaRef.current;
    if (completion !== value || !ta) return;
    // Move the caret as part of this render, not in a later animation frame
    // that could overwrite a new selection or a subsequent edit.
    ta.focus();
    ta.setSelectionRange(value.length, value.length);
    ta.style.height = "auto";
    ta.style.height = `${Math.min(ta.scrollHeight, 200)}px`;
  }, [value]);

  const sendQueued = useCallback(async (mode: "steer" | "followup") => {
    const msg = appendFileAttachments(expandPastedTokens(value, pastedTexts).trim(), attachedFiles);
    if (!msg || normalSendRef.current || queuedSendRef.current || attachedImages.length || attachmentJobRef.current) return;
    if (runtimeCommandDraft || (engine === "claude" || mode === "followup") && msg.startsWith("/")) return;
    onAudioUnlock?.();
    queuedSendRef.current = true; setQueuedSendBusy(true);
    const sentKey = draftKeyRef.current;
    const sentRevision = editRevisionRef.current;
    const sentDraft = { value, images: [], files: attachedFiles, pastedTexts: livePastedTexts(value, pastedTexts) };
    let accepted: void | boolean = false;
    try {
      const outgoing = await prepareOutgoing(value, pastedTexts, attachedFiles);
      if (outgoing === null) return;
      if (msg.startsWith("/") && onPromptWithStreamingBehavior) accepted = await onPromptWithStreamingBehavior(msg, mode === "steer" ? "steer" : "followUp");
      else if (mode === "steer" && onSteer) accepted = await onSteer(outgoing);
      else if (mode === "followup" && onFollowUp) accepted = await onFollowUp(outgoing);
      // A failed/ambiguous POST keeps the draft; a newer edit is never cleared.
      if (accepted !== false && editRevisionRef.current === sentRevision) {
        if (sentKey) clearDraftIfUnchanged(sentKey, sentDraft);
        const sameFiles = attachedFilesRef.current.length === attachedFiles.length
          && attachedFilesRef.current.every((file, i) => file.path === attachedFiles[i].path);
        if (composerMountedRef.current && draftKeyRef.current === sentKey && valueRef.current === value && sameFiles) clearInput();
      }
    } catch { /* Keep the draft if a caller rejects instead of returning false. */ }
    finally { queuedSendRef.current = false; setQueuedSendBusy(false); }
  }, [value, attachedImages, attachedFiles, pastedTexts, engine, runtimeCommandDraft, onPromptWithStreamingBehavior, onSteer, onFollowUp, clearInput, onAudioUnlock, prepareOutgoing]);

  const getNextSlashIndex = useCallback((direction: "up" | "down" | "left" | "right") => {
    const lastIndex = displayedSlashCommands.length - 1;
    if (lastIndex < 0) return 0;

    if (direction === "left") return Math.max(0, slashActiveIndex - 1);
    if (direction === "right") return Math.min(lastIndex, slashActiveIndex + 1);

    const currentNode = slashItemRefs.current[slashActiveIndex];
    if (!currentNode) {
      return direction === "down"
        ? Math.min(lastIndex, slashActiveIndex + 1)
        : Math.max(0, slashActiveIndex - 1);
    }

    const currentRect = currentNode.getBoundingClientRect();
    const currentX = currentRect.left + currentRect.width / 2;
    const currentY = currentRect.top + currentRect.height / 2;
    let bestIndex = -1;
    let bestScore = Number.POSITIVE_INFINITY;

    for (let index = 0; index <= lastIndex; index += 1) {
      if (index === slashActiveIndex) continue;
      const node = slashItemRefs.current[index];
      if (!node) continue;
      const rect = node.getBoundingClientRect();
      const candidateY = rect.top + rect.height / 2;
      const verticalDelta = candidateY - currentY;
      if (direction === "down" ? verticalDelta <= 4 : verticalDelta >= -4) continue;

      const candidateX = rect.left + rect.width / 2;
      const score = Math.abs(verticalDelta) * 1000 + Math.abs(candidateX - currentX);
      if (score < bestScore) {
        bestIndex = index;
        bestScore = score;
      }
    }

    if (bestIndex >= 0) return bestIndex;
    return direction === "down"
      ? Math.min(lastIndex, slashActiveIndex + 1)
      : Math.max(0, slashActiveIndex - 1);
  }, [displayedSlashCommands.length, slashActiveIndex]);

  const handleKeyDown = useCallback(
    (e: KeyboardEvent<HTMLTextAreaElement>) => {
      const nativeEvent = e.nativeEvent;
      const recentlyComposed = Date.now() - lastCompositionEndAtRef.current < COMPOSITION_END_ENTER_GRACE_MS;
      const isComposing =
        isComposingRef.current ||
        nativeEvent.isComposing ||
        nativeEvent.keyCode === 229;

      if (e.key === "Enter" && !e.shiftKey && (isComposing || recentlyComposed)) {
        if (recentlyComposed) e.preventDefault();
        return;
      }

      if (historyMenuOpen && !isComposing) {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          setHistoryActiveIndex((i) => Math.min(Math.max(0, inputHistory.length - 1), i + 1));
          return;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          setHistoryActiveIndex((i) => Math.max(0, i - 1));
          return;
        }
        if (e.key === "Escape") {
          e.preventDefault();
          setHistoryMenuOpen(false);
          return;
        }
        if ((e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) && inputHistory[historyActiveIndex]) {
          e.preventDefault();
          applyHistoryInput(inputHistory[historyActiveIndex]);
          return;
        }
      }

      if (slashMenuVisible && !isComposing) {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          setSlashActiveIndex(getNextSlashIndex("down"));
          return;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          setSlashActiveIndex(getNextSlashIndex("up"));
          return;
        }
        if (e.key === "ArrowRight") {
          e.preventDefault();
          setSlashActiveIndex(getNextSlashIndex("right"));
          return;
        }
        if (e.key === "ArrowLeft") {
          e.preventDefault();
          setSlashActiveIndex(getNextSlashIndex("left"));
          return;
        }
        if (e.key === "Escape") {
          e.preventDefault();
          setSlashMenuOpen(false);
          return;
        }
        if ((e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) && displayedSlashCommands[slashActiveIndex]) {
          e.preventDefault();
          applySlashCommand(displayedSlashCommands[slashActiveIndex]);
          return;
        }
      }

      // @ file menu — skip while composing so IME candidate navigation
      // (arrows/Enter/Tab) is never intercepted.
      if (atMenuOpen && atQuery !== null && !isComposing) {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          setAtActiveIndex((i) => Math.min(Math.max(0, atMatches.length - 1), i + 1));
          return;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          setAtActiveIndex((i) => Math.max(0, i - 1));
          return;
        }
        if (e.key === "Escape") {
          e.preventDefault();
          setAtMenuOpen(false);
          return;
        }
        if ((e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) && atMatches[atActiveIndex]) {
          e.preventDefault();
          applyAtCompletion(atMatches[atActiveIndex]);
          return;
        }
      }

      if (e.key === "ArrowUp" && !isComposing && !isStreaming && inputHistory.length > 0 && value.trim().length === 0 && attachedFiles.length === 0) {
        e.preventDefault();
        setSlashMenuOpen(false);
        setAtMenuOpen(false);
        setHistoryActiveIndex(inputHistory.length - 1);
        setHistoryMenuOpen(true);
        return;
      }

      // Esc stops the agent when no slash/@/history menu or IME composition is active.
      if (e.key === "Escape" && !isComposing && isStreaming && onAbort) {
        e.preventDefault();
        onAbort();
        return;
      }

      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        if (isStreaming && (onSteer || onFollowUp)) {
          // Default Enter sends as steer if available, else followup
          sendQueued(onSteer ? "steer" : "followup");
        } else {
          handleSend();
        }
      }
    },
    [isStreaming, onSteer, onFollowUp, onAbort, slashMenuVisible, displayedSlashCommands, slashActiveIndex, applySlashCommand, sendQueued, handleSend, getNextSlashIndex, atMenuOpen, atQuery, atMatches, atActiveIndex, applyAtCompletion, historyMenuOpen, inputHistory, historyActiveIndex, applyHistoryInput, value, attachedFiles.length]
  );

  const handleInput = useCallback(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    ta.style.height = "auto";
    ta.style.height = `${Math.min(ta.scrollHeight, 200)}px`;
  }, []);

  const handlePaste = useCallback((e: React.ClipboardEvent) => {
    const items = Array.from(e.clipboardData?.items ?? []);
    const clipboardFiles = Array.from(e.clipboardData.files ?? []);
    const files = clipboardFiles.length ? clipboardFiles : items.filter((item) => item.kind === "file")
      .map((item) => item.getAsFile()).filter((file): file is File => file !== null);
    if (files.length) {
      e.preventDefault();
      void processFiles(files);
      return;
    }
    // Long text becomes a marker instead of flooding the input. Command drafts
    // (`!shell`, `/command`) keep the native paste: their text is sent verbatim.
    const ta = textareaRef.current;
    const text = normalizePastedText(e.clipboardData?.getData("text/plain") ?? "");
    if (!ta || !shouldCollapsePaste(text) || isCommandDraft(ta.value)) return;
    e.preventDefault();
    const current = ta.value;
    const start = ta.selectionStart ?? current.length;
    const end = ta.selectionEnd ?? start;
    const live = livePastedTexts(current, pastedTextsRef.current);
    const entry: PastedText = { id: nextPastedTextId(live), text };
    const token = pastedTextToken(entry);
    const replaced = current.slice(0, start) + token + current.slice(end);
    // A selection that cut through an existing marker takes the whole marker with it.
    const repaired = repairPastedTokenEdit(current, replaced, live, start + token.length);
    const next = repaired?.value ?? replaced;
    editRevisionRef.current++;
    valueRef.current = next;
    replacePastedTexts([...live, entry]);
    pendingCaretRef.current = { value: next, caret: repaired?.caret ?? start + token.length };
    setValue(next);
    setAtQuery(null);
    setHistoryMenuOpen(false);
    setSlashCursorAtEnd(pendingCaretRef.current.caret === next.length);
  }, [processFiles, replacePastedTexts]);

  // Restore the caret after an edit that rewrote the value around a marker.
  React.useLayoutEffect(() => {
    const pending = pendingCaretRef.current;
    if (!pending) return;
    pendingCaretRef.current = null;
    const ta = textareaRef.current;
    if (!ta || pending.value !== value) return;
    ta.setSelectionRange(pending.caret, pending.caret);
    lastCaretRef.current = pending.caret;
  }, [value]);

  useEffect(() => {
    if (slashQuery === null) {
      setSlashMenuOpen(false);
      setSlashActiveIndex(0);
      slashCommandsRequestedRef.current = false;
      return;
    }
    setSlashMenuOpen(true);
    setSlashActiveIndex(0);
    if (!slashCommandsRequestedRef.current && onLoadSlashCommands) {
      slashCommandsRequestedRef.current = true;
      Promise.resolve(onLoadSlashCommands()).catch(() => {
        slashCommandsRequestedRef.current = false;
      });
    }
  }, [slashQuery, onLoadSlashCommands]);

  useEffect(() => {
    if (slashArgumentMode && !slashCommandsLoading && filteredSlashCommands.length === 0) {
      slashCommandsRequestedRef.current = false;
    }
  }, [slashArgumentMode, slashCommandsLoading, filteredSlashCommands.length]);

  // Native engines own skill discovery; do not query the legacy SDK skill loader.
  useEffect(() => {
    if (cwd) setSkillDormancyState({ cwd, values: {} });
  }, [cwd]);

  useEffect(() => {
    if (slashActiveIndex >= displayedSlashCommands.length) {
      setSlashActiveIndex(Math.max(0, displayedSlashCommands.length - 1));
    }
  }, [displayedSlashCommands.length, slashActiveIndex]);

  useEffect(() => {
    slashItemRefs.current.length = displayedSlashCommands.length;
  }, [displayedSlashCommands.length]);

  useEffect(() => {
    if (!slashMenuOpen) return;
    slashItemRefs.current[slashActiveIndex]?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [slashActiveIndex, slashMenuOpen]);

  // Build model options: prefer modelList (has provider info), fallback to modelNames
  const modelOptions: ModelOption[] = (() => {
    if (modelList && modelList.length > 0) {
      return modelList.map((m) => ({ provider: m.provider, modelId: m.id, name: m.name, resolvedModel: m.resolvedModel })).sort(compareModelOptions);
    }
    return Object.entries(modelNames ?? {}).map(([modelId, name]) => ({
      provider: model?.provider ?? "unknown",
      modelId,
      name,
    })).sort(compareModelOptions);
  })();
  const filteredModelOptions = filterModelOptions(modelOptions, modelFilter);
  const showModelFilter = modelOptions.length > MODEL_FILTER_THRESHOLD;

  // Group options by provider, preserving insertion order
  const modelsByProvider: { provider: string; options: ModelOption[] }[] = [];
  for (const opt of filteredModelOptions) {
    const group = modelsByProvider.find((g) => g.provider === opt.provider);
    if (group) group.options.push(opt);
    else modelsByProvider.push({ provider: opt.provider, options: [opt] });
  }

  const activeModelOption = model ? modelOptions.find(o => o.provider === model.provider && o.modelId === model.modelId)
    ?? modelOptions.find(o => o.provider === model.provider && o.resolvedModel === model.modelId && o.modelId !== "default")
    ?? modelOptions.find(o => o.provider === model.provider && o.resolvedModel === model.modelId) : undefined;
  const displayModelName = model
    ? (modelNames?.[`${model.provider}:${model.modelId}`] ?? activeModelOption?.name ?? model.modelId)
    : null;
  const currentName = displayModelName;

  const compactSavedTokens = compactResult
    ? Math.max(0, compactResult.tokensBefore - compactResult.estimatedTokensAfter)
    : 0;
  const compactResultText = compactResult
    ? `${compactResult.reason && compactResult.reason !== "manual" ? `${compactResult.reason[0].toUpperCase()}${compactResult.reason.slice(1)} ` : t("chat.compacted")} ${formatTokenCount(compactResult.tokensBefore)} -> ${formatTokenCount(compactResult.estimatedTokensAfter)} tokens (${t("chat.tokensSaved", { saved: formatTokenCount(compactSavedTokens) })})`
    : null;
  const thinkingDisplayLabel = (() => {
    const lvl = thinkingLevel ?? "auto";
    if (lvl === "auto" || !thinkingLevelMap) return lvl;
    return thinkingLevelMap[lvl] ?? lvl;
  })();
  const toolPresetLabel = Object.entries(TOOL_PRESET_MAP).find(([, v]) => v === (toolPreset ?? "default"))?.[0] ?? "default";

  // Close dropdowns on outside click
  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (
        dropdownRef.current && !dropdownRef.current.contains(e.target as Node) &&
        modelDropdownPanelRef.current && !modelDropdownPanelRef.current.contains(e.target as Node)
      ) {
        setModelDropdownOpen(false);
        setModelFilter("");
      }
      if (toolDropdownRef.current && !toolDropdownRef.current.contains(e.target as Node)) {
        setToolDropdownOpen(false);
      }
      if (thinkingDropdownRef.current && !thinkingDropdownRef.current.contains(e.target as Node)) {
        setThinkingDropdownOpen(false);
      }
      if (permissionDropdownRef.current && !permissionDropdownRef.current.contains(e.target as Node)) {
        setPermissionDropdownOpen(false);
      }
      if (controlsMenuRef.current && !controlsMenuRef.current.contains(e.target as Node)) {
        setControlsMenuOpen(false);
      }
      if (historyMenuRef.current && !historyMenuRef.current.contains(e.target as Node) && !textareaRef.current?.contains(e.target as Node)) {
        setHistoryMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, []);

  useEffect(() => {
    if (!isMobile) setControlsMenuOpen(false);
  }, [isMobile]);

  const composerActions = <ComposerActions
    mobile={isMobile} streaming={isStreaming}
    sendEnabled={Boolean(value.trim() || attachedImages.length || attachedFiles.length)}
    steerEnabled={canQueueStreamingMessage} followUpEnabled={canQueueFollowUpMessage}
    attachmentBusy={attachmentBusy || translatingForSend !== null}
    steerHint={engine === "claude" ? t("chat.claudeSteerHint") : attachedImages.length ? "Image attachments cannot be queued while the agent is running" : "Interrupt the current run and inject this message now"}
    followUpHint={attachedImages.length ? "Image attachments cannot be queued while the agent is running" : t("chat.followUpQueueHint")}
    onSend={handleSend} onAbort={onAbort}
    onSteer={onSteer ? () => { void sendQueued("steer"); } : undefined}
    onFollowUp={onFollowUp ? () => { void sendQueued("followup"); } : undefined}
  />;

  return (
    <div
      className="sf-chat-input-wrap"
      style={{
        flexShrink: 0,
        background: "transparent",
        padding: isMobile ? "0 12px 6px" : "0 16px 8px",
        paddingRight: isMobile ? 12 : 52,
      }}
    >
      {/* Hidden file input */}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        disabled={attachmentBusy}
        style={{ display: "none" }}
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          void processFiles(files);
          e.target.value = "";
        }}
      />
      <div style={{ maxWidth: 820, margin: "0 auto" }}>
        {pendingEdit && <InlineConfirmation key={pendingEdit.text} title={t("chat.replaceDraft")} message={t("chat.replaceDraftMessage")} confirmLabel={t("chat.replaceDraft")} cancelLabel={t("i18n.cancel")} onCancel={() => setPendingEdit(null)} onConfirm={() => {
          const edit = pendingEdit; setPendingEdit(null);
          if (valueRef.current !== edit.expected || editRevisionRef.current !== edit.revision) { setDraftNotice(t("chat.draftChanged")); return; }
          replaceDraftText(edit.text);
        }} />}
        <ModelErrorBanner error={modelError} />
        <ModelScopeWarningBanner warnings={modelScopeWarnings} />
        {attachmentBusy && (
          <div role="status" aria-live="polite" style={{ marginBottom: 8, fontSize: 12, color: "var(--text-muted)" }}>
            {t("chat.uploadingFiles")}
          </div>
        )}
        {attachmentError && (
          <ModelNoticeBanner tone="error" title={t("chat.attachmentError")} body={attachmentError} />
        )}
        {attachmentNotice && (
          <ModelNoticeBanner tone="warning" title={t("chat.attachmentNotice")} body={attachmentNotice} />
        )}
        {isStreaming && attachedImages.length > 0 && (
          <div role="status" aria-live="polite" style={{ marginBottom: 8, fontSize: 12, color: "var(--text-muted)" }}>
            {t("chat.imagesWaitForRun")}
          </div>
        )}
        {/* Queued steering / follow-up messages (delivered by pi on upcoming turns) */}
        {((queuedMessages?.steering.length ?? 0) + (queuedMessages?.followUp.length ?? 0)) > 0 && (
          <div style={{
            marginBottom: 8,
            border: "1px solid var(--border)",
            borderRadius: 6,
            background: "var(--bg-panel)",
            padding: "5px 0",
          }}>
            <div style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              padding: "2px 8px 4px 10px",
            }}>
              <span style={{
                fontSize: 10,
                fontFamily: "var(--font-mono)",
                color: "var(--text-dim)",
                textTransform: "uppercase",
                letterSpacing: 0.4,
              }}>
                {t("chat.queued", { count: (queuedMessages?.steering.length ?? 0) + (queuedMessages?.followUp.length ?? 0) })}
                {queuedMessages?.followUpPaused && <span style={{ marginLeft: 8 }} title={t("chat.followUpPausedHint")}>{t("chat.followUpPaused")}</span>}
              </span>
            </div>
            {queuedMessages?.items?.length ? queuedMessages.items.map((item, index) => <QueuedMessageRow key={item.id ?? `${item.kind}-${index}`} kind={item.kind === "steer" ? "steer" : "follow-up"} text={item.text} state={item.state} disabled={recallingQueue || item.state === "sending"} onEdit={onRecallQueuedMessage && (item.id || engine === "omp") ? () => { void onRecallQueuedMessage(item); } : undefined} />) : <>
              {queuedMessages?.steering.map((text, i) => <QueuedMessageRow key={`steer-${i}`} kind="steer" text={text} disabled={recallingQueue} onEdit={engine === "omp" && onRecallQueuedMessage ? () => { void onRecallQueuedMessage({ kind: "steer", text }); } : undefined} />)}
              {queuedMessages?.followUp.map((text, i) => <QueuedMessageRow key={`followup-${i}`} kind="follow-up" text={text} disabled={recallingQueue} onEdit={engine === "omp" && onRecallQueuedMessage ? () => { void onRecallQueuedMessage({ kind: "follow_up", text }); } : undefined} />)}
            </>}
          </div>
        )}
        {/* Retry banner */}
        {retryInfo && (
          <div style={{
            marginBottom: 8, padding: "5px 10px",
            background: "rgba(234,179,8,0.08)", border: "1px solid rgba(234,179,8,0.25)",
            borderRadius: 6, fontSize: 12, color: "rgba(180,130,0,0.9)",
            display: "flex", alignItems: "center", gap: 6,
          }}>
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
              <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
              <path d="M3 3v5h5" />
            </svg>
            Retrying upstream request ({retryInfo.attempt}/{retryInfo.maxAttempts})…{retryInfo.errorMessage && <span style={{ opacity: 0.7, marginLeft: 4 }}>— {retryInfo.errorMessage}</span>}
          </div>
        )}
        {compactResultText && (
          <div style={{
            marginBottom: 8, padding: "5px 10px",
            background: "rgba(16,185,129,0.08)", border: "1px solid rgba(16,185,129,0.24)",
            borderRadius: 6, fontSize: 12, color: "rgba(5,150,105,0.95)",
            display: "flex", alignItems: "center", gap: 6,
          }}>
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
              <polyline points="20 6 9 17 4 12" />
            </svg>
            {compactResultText}
          </div>
        )}
        {compactError && (
          <div
            role="alert"
            style={{
              marginBottom: 8,
              padding: "7px 10px",
              background: "rgba(239,68,68,0.07)",
              border: "1px solid rgba(239,68,68,0.3)",
              borderRadius: 6,
              color: "#ef4444",
              fontFamily: "var(--font-mono)",
              fontSize: 12,
              lineHeight: 1.5,
              whiteSpace: "pre-wrap",
              overflowWrap: "anywhere",
            }}
          >
            {compactError}
          </div>
        )}
        {todoListChip}
        {attachedFiles.length > 0 && (
          <div style={{ display: "flex", gap: 6, marginBottom: 6, flexWrap: "wrap" }}>
            {attachedFiles.map((file, index) => <FileAttachment key={`${file.path}:${index}`} file={file} onRemove={() => removeFile(index)} />)}
          </div>
        )}
        {/* Image previews */}
        {attachedImages.length > 0 && (
          <div style={{ display: "flex", gap: 6, marginBottom: 6, flexWrap: "wrap" }}>
            {attachedImages.map((img, i) => (
              <div key={i} style={{ position: "relative", flexShrink: 0 }}>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={img.previewUrl}
                  alt=""
                  style={{ width: 56, height: 56, objectFit: "cover", borderRadius: 6, border: "1px solid var(--border)", display: "block" }}
                />
                <button
                  onClick={() => removeImage(i)}
                  style={{
                    position: "absolute", top: -4, right: -4,
                    width: 16, height: 16, borderRadius: "50%",
                    background: "var(--bg-panel)", border: "1px solid var(--border)",
                    display: "flex", alignItems: "center", justifyContent: "center",
                    cursor: "pointer", padding: 0, color: "var(--text-muted)",
                  }}
                >
                  <svg width="8" height="8" viewBox="0 0 8 8" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
                    <line x1="1" y1="1" x2="7" y2="7" /><line x1="7" y1="1" x2="1" y2="7" />
                  </svg>
                </button>
              </div>
            ))}
          </div>
        )}

        {draftNotice && <div role="status" style={{ padding: 8, fontSize: 12, color: "var(--text-muted)" }}>{draftNotice} <button type="button" onClick={() => setDraftNotice(undefined)}>{t("i18n.close")}</button></div>}
        {/* Main input */}
        <div style={{ position: "relative", minWidth: 0 }}>
          {historyMenuOpen && inputHistory.length > 0 && (
            <div
              ref={historyMenuRef}
              style={{
                position: "absolute",
                left: 0,
                right: 0,
                bottom: "calc(100% + 8px)",
                zIndex: 120,
                background: "var(--bg)",
                border: "1px solid var(--border)",
                borderRadius: 8,
                boxShadow: "0 -6px 20px rgba(0,0,0,0.12)",
                overflow: "hidden",
                maxHeight: "min(44vh, 360px)",
              }}
            >
              <div
                title="Input history"
                style={{
                  height: 30,
                  padding: "0 10px",
                  borderBottom: "1px solid var(--border)",
                  display: "flex",
                  alignItems: "center",
                  color: "var(--text-dim)",
                }}
              >
                <svg
                  width="14"
                  height="14"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="M3 12a9 9 0 1 0 3-6.7" />
                  <path d="M3 4v5h5" />
                  <path d="M12 7v5l3 2" />
                </svg>
              </div>
              <div style={{ maxHeight: "calc(min(44vh, 360px) - 31px)", overflowY: "auto", padding: 4 }}>
                {inputHistory.map((item, index) => {
                  const active = index === historyActiveIndex;
                  return (
                    <button
                      key={`${index}:${item}`}
                      ref={(node) => {
                        historyItemRefs.current[index] = node;
                      }}
                      type="button"
                      onMouseDown={(e) => {
                        e.preventDefault();
                        applyHistoryInput(item);
                      }}
                      onMouseEnter={() => setHistoryActiveIndex(index)}
                      style={{
                        width: "100%",
                        display: "flex",
                        alignItems: "flex-start",
                        gap: 8,
                        padding: "7px 8px",
                        border: "none",
                        borderRadius: 6,
                        background: active ? "var(--bg-selected)" : "none",
                        color: "var(--text)",
                        cursor: "pointer",
                        textAlign: "left",
                        fontSize: 12.5,
                        lineHeight: 1.45,
                      }}
                    >
                      <span style={{ flexShrink: 0, fontFamily: "var(--font-mono)", fontSize: 11, color: "var(--text-dim)", paddingTop: 1 }}>
                        {index + 1}
                      </span>
                      <span style={{ minWidth: 0, display: "-webkit-box", WebkitBoxOrient: "vertical", WebkitLineClamp: 2, overflow: "hidden", overflowWrap: "anywhere" }}>
                        {summarizeUserMessage(item)}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
          {slashMenuVisible && (
            <div
              data-slash-menu={slashArgumentMode ? "arguments" : "commands"}
              style={{
                position: "absolute",
                left: 0,
                right: 0,
                bottom: "calc(100% + 8px)",
                zIndex: 120,
                background: "var(--bg)",
                border: "1px solid var(--border)",
                borderRadius: 8,
                boxShadow: "0 -6px 20px rgba(0,0,0,0.12)",
                overflow: "hidden",
                maxHeight: "min(56vh, 460px)",
              }}
            >
              <div
                style={{
                  padding: "8px 10px",
                  borderBottom: "1px solid var(--border)",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                  fontSize: 11,
                  color: "var(--text-dim)",
                }}
              >
                 <span>{slashCommandsLoading ? t("chat.loadingCommands") : slashArgumentMode ? t("chat.slashArguments", { count: filteredSlashCommands.length }) : t("chat.slashCommands", { label: slashCommandCountLabel })}</span>
                 <span style={{ fontFamily: "var(--font-mono)" }}>{t("chat.tabEnter")}</span>
              </div>
              <div style={{ maxHeight: "calc(min(56vh, 460px) - 34px)", overflowY: "auto", padding: 10 }}>
                {!slashCommandsLoading && filteredSlashCommands.length === 0 ? (
                  <div style={{ padding: "2px 2px 4px", fontSize: 12, color: "var(--text-dim)" }}>
                     {t("chat.noCommands")}
                  </div>
                ) : (
                  groupedSlashCommands.map((group) => (
                    <section key={group.source} style={{ marginBottom: 12 }}>
                      <div
                        style={{
                          position: "sticky",
                          top: -10,
                          zIndex: 1,
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 8,
                          padding: "4px 0 6px",
                          background: "var(--bg)",
                          color: "var(--text-dim)",
                          fontSize: 10,
                          fontWeight: 600,
                          textTransform: "uppercase",
                        }}
                      >
                           <span>{group.source === "omp" || group.source === "pi" ? (engine === "pi" ? "Pi" : "OMP") : t(SLASH_SOURCE_GROUP_LABEL_KEYS[group.source])}</span>
                        <span style={{ fontFamily: "var(--font-mono)", fontWeight: 500 }}>{group.items.length}</span>
                      </div>
                      <div
                        style={{
                          display: "grid",
                          gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
                          gap: 8,
                        }}
                      >
                        {group.items.map(({ command, index }) => {
                          const active = index === slashActiveIndex;
                          const dormant = isDormantSkillCommand(command, skillDormancy);
                          return (
                            <button
                              key={`${command.source}:${command.name}:${command.completion?.value ?? ""}`}
                              ref={(node) => {
                                slashItemRefs.current[index] = node;
                              }}
                              type="button"
                              onMouseDown={(e) => e.preventDefault()}
                              onClick={() => applySlashCommand(command)}
                              onMouseEnter={() => setSlashActiveIndex(index)}
                              style={{
                                width: "100%",
                                minWidth: 0,
                                minHeight: 58,
                                display: "flex",
                                flexDirection: "column",
                                gap: 4,
                                justifyContent: "center",
                                padding: "9px 10px",
                                border: `1px solid ${active ? "var(--accent)" : "var(--border)"}`,
                                borderRadius: 7,
                                background: active ? "var(--bg-selected)" : "var(--bg-panel)",
                                color: "var(--text)",
                                cursor: "pointer",
                                textAlign: "left",
                                boxShadow: active ? "0 0 0 1px color-mix(in srgb, var(--accent) 28%, transparent)" : "none",
                              }}
                            >
                              <span style={{
                                fontSize: 13,
                                fontFamily: "var(--font-mono)",
                                overflowWrap: "anywhere",
                                wordBreak: "break-word",
                                color: dormant ? "var(--text-dim)" : undefined,
                              }}>
                                {command.completion ? command.completion.text.trimEnd() : `/${command.name}`}
                                {!command.completion && command.argumentHint && <span style={{ marginLeft: 6, color: "var(--text-dim)", fontSize: 11 }}>{command.argumentHint}</span>}
                                {dormant && (
                                  <span style={{
                                    marginLeft: 6,
                                    padding: "0 4px",
                                    border: "1px solid var(--border)",
                                    borderRadius: 3,
                                    fontSize: 9,
                                    color: "var(--text-dim)",
                                    whiteSpace: "nowrap",
                                  }}>
                                    {t("chat.dormant")}
                                  </span>
                                )}
                              </span>
                               {(command.description || command.completion) && (
                                <span style={{
                                  display: "-webkit-box",
                                  WebkitBoxOrient: "vertical",
                                  WebkitLineClamp: 2,
                                  overflow: "hidden",
                                  fontSize: 11,
                                  lineHeight: 1.35,
                                  color: "var(--text-dim)",
                                }}>
                                   {command.completion ? t("chat.fillArgumentOnly") : getSlashDescription(command, t)}
                                </span>
                              )}
                            </button>
                          );
                        })}
                      </div>
                    </section>
                  ))
                )}
              </div>
            </div>
          )}
          {atMenuOpen && atQuery !== null && (() => {
            const indexLoading = fileIndexLoading && (!fileIndex || fileIndex.cwd !== cwd);
             const matchCountLabel = atMatches.length === 1 ? t("chat.match") : t("chat.matches", { count: atMatches.length });
            // With a truncated index, local results are provisional — the
            // debounced server search over the full listing replaces them.
            const truncatedHint = fileIndex?.truncated && !serverResultInUse
               ? (atQuery.query ? t("chat.searchingAll") : t("chat.indexTruncated"))
              : "";
            return (
              <div
                style={{
                  position: "absolute",
                  left: 0,
                  right: 0,
                  bottom: "calc(100% + 8px)",
                  zIndex: 120,
                  background: "var(--bg)",
                  border: "1px solid var(--border)",
                  borderRadius: 8,
                  boxShadow: "0 -6px 20px rgba(0,0,0,0.12)",
                  overflow: "hidden",
                  maxHeight: "min(48vh, 400px)",
                }}
              >
                <div
                  style={{
                    padding: "8px 10px",
                    borderBottom: "1px solid var(--border)",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                    fontSize: 11,
                    color: "var(--text-dim)",
                  }}
                >
                  <span>
                    {indexLoading
                       ? t("chat.loadingFiles")
                       : t("chat.files", { label: matchCountLabel, hint: truncatedHint })}
                  </span>
                   <span style={{ fontFamily: "var(--font-mono)" }}>{t("chat.tabEnter")}</span>
                </div>
                <div style={{ maxHeight: "calc(min(48vh, 400px) - 34px)", overflowY: "auto", padding: 4 }}>
                  {!indexLoading && atMatches.length === 0 ? (
                    <div style={{ padding: "6px 8px", fontSize: 12, color: "var(--text-dim)" }}>
                       {needsServerSearch && !serverResultInUse ? t("chat.searching") : t("chat.noMatchingFiles")}
                    </div>
                  ) : (
                    atMatches.map((entry, index) => {
                      const active = index === atActiveIndex;
                      const name = entry.path.split("/").pop() ?? entry.path;
                      const dirPrefix = entry.path.slice(0, entry.path.length - name.length);
                      return (
                        <button
                          key={`${entry.isDir ? "d" : "f"}:${entry.path}`}
                          ref={(node) => {
                            atItemRefs.current[index] = node;
                          }}
                          type="button"
                          onMouseDown={(e) => {
                            e.preventDefault();
                            applyAtCompletion(entry);
                          }}
                          onMouseEnter={() => setAtActiveIndex(index)}
                          style={{
                            width: "100%",
                            display: "flex",
                            alignItems: "center",
                            gap: 8,
                            padding: "6px 8px",
                            border: "none",
                            borderRadius: 6,
                            background: active ? "var(--bg-selected)" : "none",
                            color: "var(--text)",
                            cursor: "pointer",
                            textAlign: "left",
                            fontSize: 12.5,
                            fontFamily: "var(--font-mono)",
                          }}
                        >
                          <span style={{ flexShrink: 0, display: "flex", alignItems: "center" }}>
                            {entry.isDir ? <FolderIcon size={14} /> : getFileIcon(name, 14)}
                          </span>
                          <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                            {dirPrefix && <span style={{ color: "var(--text-dim)" }}>{dirPrefix}</span>}
                            {name}
                            {entry.isDir && <span style={{ color: "var(--text-dim)" }}>/</span>}
                          </span>
                        </button>
                      );
                    })
                  )}
                </div>
              </div>
            );
          })()}
          <div
            className="sf-chat-input-box"
            style={{
              minWidth: 0,
              display: "flex",
              gap: 8,
              alignItems: "center",
              background: "var(--bg)",
              border: `1px solid ${bashMode ? "var(--tool-bg)" : isStreaming && (onSteer || onFollowUp)
                ? "rgba(234,179,8,0.4)"
                : "color-mix(in srgb, var(--border) 70%, transparent)"}`,
              borderRadius: 14,
              padding: isMobile ? "12px 14px" : "14px 16px",
              boxShadow: "0 1px 2px rgba(15,23,42,0.04), 0 8px 24px -12px rgba(15,23,42,0.10)",
              transition: "border-color 0.15s, background 0.15s, box-shadow 0.15s",
            } as React.CSSProperties}
          >
          <textarea
            ref={textareaRef}
            value={value}
            onChange={(e) => {
              let nextValue = e.target.value;
              let caret = e.target.selectionStart;
              let atEnd = caret === nextValue.length && e.target.selectionEnd === nextValue.length;
              // Paste markers are atomic; never rewrite the value mid-composition.
              const repaired = isComposingRef.current ? null : repairPastedTokenEdit(valueRef.current, nextValue, pastedTextsRef.current, caret);
              if (repaired) {
                nextValue = repaired.value;
                caret = repaired.caret;
                atEnd = caret === nextValue.length;
                pendingCaretRef.current = { value: nextValue, caret };
              }
              editRevisionRef.current++;
              valueRef.current = nextValue;
              setValue(nextValue);
              if (draftKeyRef.current) setDraft(draftKeyRef.current, { value: nextValue, images: attachedImagesRef.current.map(imageToDraftImage), files: attachedFilesRef.current, pastedTexts: livePastedTexts(nextValue, pastedTextsRef.current), notice: draftNotice });
              setSlashCursorAtEnd(atEnd);
              setHistoryMenuOpen(false);
              updateAtQuery(nextValue, caret);
            }}
            onSelect={(e) => {
              const el = e.currentTarget;
              if (el.selectionStart === el.selectionEnd && !isComposingRef.current && pastedTextsRef.current.length) {
                const snapped = snapCaretOutOfToken(el.value, el.selectionStart, lastCaretRef.current, pastedTextsRef.current);
                if (snapped !== el.selectionStart) el.setSelectionRange(snapped, snapped);
              }
              lastCaretRef.current = el.selectionStart === el.selectionEnd ? el.selectionStart : null;
              setSlashCursorAtEnd(el.selectionStart === el.value.length && el.selectionEnd === el.value.length);
              updateAtQuery(el.value, el.selectionStart);
            }}
            onKeyDown={handleKeyDown}
            onCompositionStart={() => {
              isComposingRef.current = true;
            }}
            onCompositionEnd={(e) => {
              isComposingRef.current = false;
              lastCompositionEndAtRef.current = Date.now();
              const el = e.currentTarget;
              updateAtQuery(el.value, el.selectionStart);
            }}
            onInput={handleInput}
            onPaste={handlePaste}
            placeholder={
              isStreaming && (onSteer || onFollowUp)
                ? t("chat.steerPlaceholder")
                : isStreaming ? t("chat.agentPlaceholder")
                : t("chat.messagePlaceholder")
            }
            rows={1}
            style={{
              flex: 1,
              minWidth: 0,
              width: "100%",
              background: "none",
              border: "none",
              outline: "none",
              resize: "none",
              color: "var(--text)",
              fontSize: 16,
              lineHeight: 2.5,
              fontFamily: "inherit",
              minHeight: 40,
              maxHeight: `min(${isMobile ? 160 : 200}px, calc(var(--app-viewport-height, 100dvh) * 0.35))`,
              overflow: "auto",
            }}
          />

          {!isMobile && composerActions}
          </div>
        </div>

        {/* Bash mode status label */}
        {bashMode && (
          <div className="text-xs px-2 py-1" style={{ color: bashExcluded ? "var(--text-muted)" : "var(--accent)", marginTop: 4 }}>
             {t("chat.shell")} · {bashExcluded ? t("chat.outputLocal") : t("chat.outputModel")}
          </div>
        )}

        {/* Translate-before-send status */}
        {(translatingForSend || activeTranslateError) && (
          <div
            className="text-xs px-2 py-1"
            role={translatingForSend ? "status" : "alert"}
            style={{ marginTop: 4, display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", color: translatingForSend ? "var(--text-muted)" : "#ef4444", overflowWrap: "anywhere" }}
          >
            {translatingForSend ? <>
              <span>{t("translate.translatingForSend", { direction: t(`translate.${translatingForSend}`) })}</span>
              <button type="button" onClick={cancelSendTranslation} style={{ padding: 0, background: "none", border: "none", color: "var(--accent)", cursor: "pointer", fontSize: "inherit" }}>{t("translate.cancel")}</button>
            </> : <span>{activeTranslateError?.message}</span>}
          </div>
        )}

        {/* Bottom bar: left | center (context) | right */}
        <div data-composer-controls style={{
          position: "relative",
          marginTop: isMobile ? 4 : 8,
          display: isMobile ? "grid" : "flex",
          flexWrap: "wrap",
          gridTemplateColumns: isMobile ? "minmax(0, 1fr) auto auto" : undefined,
          alignItems: "center",
          gap: isMobile ? 4 : 6,
        }}>

          {/* LEFT: attach + model selector (idle) or steer/followup toggle (streaming) */}
          <div style={{ flex: isMobile ? "1 1 auto" : "0 0 auto", minWidth: 0, display: "flex", alignItems: "center", gap: 2 }}>
            <button
              data-composer-attach
              onClick={() => fileInputRef.current?.click()}
              disabled={attachmentBusy}
              title={t("chat.attachFiles")}
              aria-label={t("chat.attachFiles")}
              style={{
                flexShrink: 0, display: "flex", alignItems: "center", justifyContent: "center",
                width: 44, height: 44, padding: 0,
                background: "none", border: "none",
                borderRadius: 9,
                color: attachedImages.length || attachedFiles.length ? "var(--accent)" : "var(--text-muted)",
                cursor: attachmentBusy ? "not-allowed" : "pointer",
                opacity: attachmentBusy ? 0.5 : 1,
                transition: "background 0.12s, color 0.12s",
              }}
              onMouseEnter={(e) => {
                if (attachmentBusy) return;
                e.currentTarget.style.background = "var(--bg-hover)";
                e.currentTarget.style.color = attachedImages.length || attachedFiles.length ? "var(--accent)" : "var(--text)";
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.background = "none";
                e.currentTarget.style.color = attachedImages.length || attachedFiles.length ? "var(--accent)" : "var(--text-muted)";
              }}
            >
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                <path d="m21 11-8.5 8.5a6 6 0 0 1-8.5-8.5l9-9a4 4 0 0 1 5.7 5.7l-9 9a2 2 0 0 1-2.8-2.8l8.5-8.5" />
              </svg>
            </button>
            {translateAvailable && (() => {
              const active = activeSendTranslation;
              const title = t(active ? `translate.send.${active}Title` : "translate.send.offTitle");
              return (
                <button
                  type="button"
                  data-composer-translate={active ?? "off"}
                  aria-pressed={active !== null}
                  onClick={cycleSendTranslation}
                  disabled={translatingForSend !== null}
                  title={title}
                  aria-label={title}
                  style={{
                    flexShrink: 0, display: "flex", alignItems: "center", justifyContent: "center", gap: 5,
                    minWidth: 44, height: 44, padding: active || !isMobile ? "0 10px" : 0,
                    background: active ? "color-mix(in srgb, var(--accent) 12%, transparent)" : "none",
                    border: "none", borderRadius: 9,
                    color: active ? "var(--accent)" : "var(--text-muted)",
                    cursor: translatingForSend ? "not-allowed" : "pointer",
                    fontSize: 14, whiteSpace: "nowrap",
                    transition: "background 0.12s, color 0.12s",
                  }}
                  onMouseEnter={(e) => {
                    if (active || translatingForSend) return;
                    e.currentTarget.style.background = "var(--bg-hover)";
                    e.currentTarget.style.color = "var(--text)";
                  }}
                  onMouseLeave={(e) => {
                    e.currentTarget.style.background = active ? "color-mix(in srgb, var(--accent) 12%, transparent)" : "none";
                    e.currentTarget.style.color = active ? "var(--accent)" : "var(--text-muted)";
                  }}
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="m5 8 6 6" /><path d="m4 14 6-6 2-3" /><path d="M2 5h12" /><path d="M7 2h1" />
                    <path d="m22 22-5-10-5 10" /><path d="M14 18h6" />
                  </svg>
                  {active ? <span>{t(`translate.${active}`)}</span> : !isMobile && <span>{t("translate.send.off")}</span>}
                </button>
              );
            })()}
            {/* Model selector — visible always, disabled during streaming */}
            {(modelOptions.length > 0 || currentName || modelError) && onModelChange && (
                <div ref={dropdownRef} style={{ position: "relative", flex: isMobile ? "1 1 auto" : undefined, minWidth: 0 }}>
                  <button
                    onClick={(e) => {
                      const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
                      setModelDropdownRect({ top: rect.top, left: rect.left, width: rect.width });
                      setModelDropdownOpen((open) => {
                        if (open) setModelFilter("");
                        return !open;
                      });
                    }}
                    disabled={isStreaming}
                    style={{
                      display: "flex", alignItems: "center", gap: 6,
                      justifyContent: isMobile ? "flex-start" : undefined,
                      padding: isMobile ? "0 8px" : "10px 16px",
                      height: 44,
                      width: isMobile ? "100%" : undefined,
                      maxWidth: isMobile ? "100%" : 220,
                      overflow: "hidden",
                      background: modelDropdownOpen ? "var(--bg-hover)" : "none",
                      border: "none",
                      borderRadius: 9,
                      color: "var(--text-muted)",
                      cursor: isStreaming ? "not-allowed" : "pointer",
                      fontSize: 14,
                      opacity: isStreaming ? 0.5 : 1,
                      transition: "background 0.12s, color 0.12s",
                    }}
                    onMouseEnter={(e) => {
                      if (isStreaming) return;
                      e.currentTarget.style.background = "var(--bg-hover)";
                      e.currentTarget.style.color = "var(--text)";
                    }}
                    onMouseLeave={(e) => {
                      e.currentTarget.style.background = modelDropdownOpen ? "var(--bg-hover)" : "none";
                      e.currentTarget.style.color = "var(--text-muted)";
                    }}
                    title={modelOptions.length > 0 ? `Change model${engine === "claude" && model ? `: ${activeModelOption?.resolvedModel ?? model.modelId}` : ""}` : "No available models"}
                  >
                    <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ display: isMobile ? "none" : undefined, flexShrink: 0 }}>
                      <rect x="4" y="4" width="16" height="16" rx="2" />
                      <rect x="9" y="9" width="6" height="6" />
                      <line x1="9" y1="1" x2="9" y2="4" /><line x1="15" y1="1" x2="15" y2="4" />
                      <line x1="9" y1="20" x2="9" y2="23" /><line x1="15" y1="20" x2="15" y2="23" />
                      <line x1="20" y1="9" x2="23" y2="9" /><line x1="20" y1="14" x2="23" y2="14" />
                      <line x1="1" y1="9" x2="4" y2="9" /><line x1="1" y1="14" x2="4" y2="14" />
                    </svg>
                    <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0 }}>
                      {currentName ?? (modelOptions.length > 0 ? "Select model" : "No models")}
                    </span>
                  </button>
                  {modelDropdownOpen && modelDropdownRect && (() => {
                    const viewportHeight = window.visualViewport?.height ?? window.innerHeight;
                    const bottom = viewportHeight - modelDropdownRect.top + 6;
                    const maxH = Math.max(120, Math.min(modelDropdownRect.top - 8, viewportHeight * 0.6));
                    // On mobile, pin to a small left margin and cap width to the
                    // viewport so long model names never push the panel off-screen.
                    const panelPos: React.CSSProperties = isMobile
                      ? { left: 8, right: 8, maxWidth: "calc(100vw - 16px)" }
                      : { left: modelDropdownRect.left, width: "max-content", minWidth: modelDropdownRect.width };
                    return (
                      <div ref={modelDropdownPanelRef} style={{
                      position: "fixed",
                      bottom,
                      ...panelPos,
                      zIndex: 500, background: "var(--bg)", border: "1px solid var(--border)",
                      borderRadius: 8, boxShadow: "0 -4px 16px rgba(0,0,0,0.10)",
                      overflow: "hidden", maxHeight: maxH, display: "flex", flexDirection: "column",
                      }}>
                      {showModelFilter && (
                        <div style={{ padding: "6px 8px", borderBottom: "1px solid var(--border)", flexShrink: 0 }}>
                          <input
                            value={modelFilter}
                            onChange={(e) => setModelFilter(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Escape") {
                                setModelFilter("");
                                setModelDropdownOpen(false);
                              }
                            }}
                            placeholder={t("chat.filterModels")}
                            aria-label={t("chat.filterModels")}
                            autoFocus
                            autoComplete="off"
                            spellCheck={false}
                            style={{
                              width: "100%",
                              minWidth: isMobile ? 0 : 220,
                              fontSize: 11,
                              fontFamily: "var(--font-mono)",
                              padding: "5px 8px",
                              border: "1px solid var(--border)",
                              borderRadius: 5,
                              outline: "none",
                              background: "var(--bg)",
                              color: "var(--text)",
                              boxSizing: "border-box",
                            }}
                          />
                        </div>
                      )}
                      <div style={{ minHeight: 0, overflowY: "auto" }}>
                        {modelsByProvider.length === 0 ? (
                          <div style={{ padding: "8px 12px", color: "var(--text-dim)", fontSize: 12, whiteSpace: "nowrap" }}>
                            {modelFilter.trim() ? t("chat.noMatchingModels") : "No available models"}
                          </div>
                        ) : modelsByProvider.map((group, gi) => (
                          <div key={group.provider}>
                            {(modelsByProvider.length > 1) && (
                              <div style={{
                                padding: "6px 12px 4px",
                                fontSize: 10, fontWeight: 600, color: "var(--text-dim)",
                                textTransform: "uppercase", letterSpacing: "0.07em",
                                borderTop: gi > 0 ? "1px solid var(--border)" : "none",
                              }}>
                                {formatProviderName(group.provider)}
                              </div>
                            )}
                            {group.options.map((opt) => {
                              const isActive = opt === activeModelOption;
                              return (
                                <button
                                  key={`${opt.provider}:${opt.modelId}`}
                                  onClick={() => {
                                    setModelDropdownOpen(false);
                                    setModelFilter("");
                                    if (!isActive || isAutoModelSelection) onModelChange(opt.provider, opt.modelId);
                                  }}
                                  style={{
                                    display: "flex", alignItems: "center", gap: 8,
                                    width: "100%", padding: "7px 12px",
                                    background: isActive ? "var(--bg-selected)" : "none",
                                    border: "none",
                                    color: isActive ? "var(--text)" : "var(--text-muted)",
                                    cursor: "pointer", fontSize: 12, textAlign: "left",
                                    fontWeight: isActive ? 600 : 400,
                                    whiteSpace: "nowrap",
                                  }}
                                  onMouseEnter={(e) => { if (!isActive) e.currentTarget.style.background = "var(--bg-hover)"; }}
                                  onMouseLeave={(e) => { if (!isActive) e.currentTarget.style.background = "none"; }}
                                >
                                  {isActive
                                    ? <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="var(--accent)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}><polyline points="1.5 5 4 7.5 8.5 2.5" /></svg>
                                    : <span style={{ width: 10, flexShrink: 0 }} />}
                                  <span style={{ minWidth: 0 }}>
                                    {opt.name}
                                    {engine === "claude" && <span style={{ display: "block", fontSize: 10, fontFamily: "var(--font-mono)", color: "var(--text-dim)", overflow: "hidden", textOverflow: "ellipsis" }}>{opt.resolvedModel ?? opt.modelId}{opt.resolvedModel && opt.resolvedModel !== opt.modelId ? ` (${opt.modelId})` : ""}</span>}
                                  </span>
                                </button>
                              );
                            })}
                          </div>
                        ))}
                      </div>
                    </div>
                    );
                  })()}
                </div>
            )}
          </div>

          {/* spacer */}
          {!isMobile && <div style={{ flex: 1 }} />}

          {/* RIGHT: thinking + tools preset + compact + sound (idle) | Stop + sound (streaming) */}
          <div ref={controlsMenuRef} style={{
            flex: "0 0 auto",
            display: "flex",
            alignItems: "center",
            justifyContent: "flex-end",
            position: isMobile ? "static" : "relative",
            marginLeft: isMobile ? 0 : "auto",
          }}>
            {isMobile && (
              <button
                type="button"
                 title={controlsMenuOpen ? undefined : t("chat.moreControls")}
                 aria-label={t("chat.moreControls")}
                aria-expanded={controlsMenuOpen}
                aria-hidden={controlsMenuOpen || undefined}
                tabIndex={controlsMenuOpen ? -1 : undefined}
                onClick={() => {
                  setModelDropdownOpen(false);
                  setModelFilter("");
                  setControlsMenuOpen(true);
                }}
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  width: 44,
                  height: 44,
                  padding: 0,
                  background: "none",
                  border: "none",
                  borderRadius: 9,
                  color: "var(--text-muted)",
                  cursor: controlsMenuOpen ? "default" : "pointer",
                  fontSize: 12,
                  fontWeight: 500,
                  visibility: controlsMenuOpen ? "hidden" : "visible",
                  pointerEvents: controlsMenuOpen ? "none" : "auto",
                  transition: "background 0.12s, color 0.12s",
                }}
                onMouseEnter={(e) => {
                  if (controlsMenuOpen) return;
                  e.currentTarget.style.background = "var(--bg-hover)";
                  e.currentTarget.style.color = "var(--text)";
                }}
                onMouseLeave={(e) => {
                  if (controlsMenuOpen) return;
                  e.currentTarget.style.background = "none";
                  e.currentTarget.style.color = "var(--text-muted)";
                }}
              >
                <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.8" /><circle cx="12" cy="12" r="1.8" /><circle cx="19" cy="12" r="1.8" /></svg>
              </button>
            )}
            <div data-composer-menu style={{
              display: isMobile ? (controlsMenuOpen ? "flex" : "none") : "flex",
              flexWrap: "wrap",
              minWidth: 0,
              alignItems: "center",
              gap: isMobile ? 1 : 2,
              ...(isMobile ? {
                position: "absolute",
                right: 0,
                bottom: "calc(100% + 6px)",
                zIndex: 60,
                padding: 1,
                width: "max-content",
                maxWidth: "100%",
                flexWrap: "wrap",
                justifyContent: "flex-end",
                border: "1px solid color-mix(in srgb, var(--border) 72%, transparent)",
                borderRadius: 10,
                background: "color-mix(in srgb, var(--bg-panel) 92%, var(--bg))",
                boxShadow: "0 8px 24px rgba(0,0,0,0.14)",
                backdropFilter: "blur(10px)",
              } : null),
            }}>
            {onPermissionModeChange && permissionModes && permissionModes.length > 0 && (
              // Claude Code's Shift+Tab modes; switchable mid-run like the terminal.
              <div ref={permissionDropdownRef} style={{ position: "relative" }}>
                <button
                  type="button"
                  onClick={() => setPermissionDropdownOpen((v) => !v)}
                  title={t("chat.permissionModeTitle", { mode: t(`chat.permissionMode.${permissionMode ?? "default"}`) })}
                  aria-label={t("chat.permissionModeLabel")}
                  aria-expanded={permissionDropdownOpen}
                  style={{
                    display: "flex", alignItems: "center", justifyContent: "center", gap: 5,
                    padding: isMobile ? "0 10px" : "10px 14px",
                    minWidth: 44,
                    height: 44,
                    background: permissionDropdownOpen ? "var(--bg-hover)" : "none",
                    border: "none",
                    borderRadius: 9,
                    color: permissionMode === "plan" ? "#0891b2" : permissionMode === "acceptEdits" ? "#7c3aed" : permissionMode === "auto" ? "#d97706" : "var(--text-muted)",
                    cursor: "pointer",
                    fontSize: 14,
                    transition: "background 0.12s, color 0.12s",
                  }}
                  onMouseEnter={(e) => { e.currentTarget.style.background = "var(--bg-hover)"; }}
                  onMouseLeave={(e) => { e.currentTarget.style.background = permissionDropdownOpen ? "var(--bg-hover)" : "none"; }}
                >
                  <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    {permissionMode === "plan"
                      ? <><path d="M9 6h11" /><path d="M9 12h11" /><path d="M9 18h11" /><path d="M4 6h.01" /><path d="M4 12h.01" /><path d="M4 18h.01" /></>
                      : permissionMode === "acceptEdits" || permissionMode === "auto"
                        ? <><path d="m5 4 7 8-7 8" /><path d="m12 4 7 8-7 8" /></>
                        : <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z" />}
                  </svg>
                  {(!isMobile || controlsMenuOpen) && <span style={{ whiteSpace: "nowrap" }}>{t(`chat.permissionMode.${permissionMode ?? "default"}`)}</span>}
                </button>
                {permissionDropdownOpen && (
                  <div role="menu" style={{
                    position: "absolute", bottom: "calc(100% + 6px)", right: 0,
                    zIndex: 100, background: "var(--bg)", border: "1px solid var(--border)",
                    borderRadius: 8, boxShadow: "0 -4px 16px rgba(0,0,0,0.10)",
                    overflow: "hidden", minWidth: 240,
                  }}>
                    {permissionModes.map((mode) => {
                      const isActive = (permissionMode ?? "default") === mode;
                      return (
                        <button
                          key={mode}
                          type="button"
                          role="menuitemradio"
                          aria-checked={isActive}
                          onClick={() => { setPermissionDropdownOpen(false); if (!isActive) onPermissionModeChange(mode); }}
                          style={{
                            display: "flex", alignItems: "flex-start", gap: 8,
                            width: "100%", padding: "7px 12px",
                            background: isActive ? "var(--bg-selected)" : "none",
                            border: "none",
                            color: isActive ? "var(--text)" : "var(--text-muted)",
                            cursor: "pointer", fontSize: 12, textAlign: "left",
                            fontWeight: isActive ? 600 : 400,
                          }}
                          onMouseEnter={(e) => { if (!isActive) e.currentTarget.style.background = "var(--bg-hover)"; }}
                          onMouseLeave={(e) => { if (!isActive) e.currentTarget.style.background = "none"; }}
                        >
                          {isActive
                            ? <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="var(--accent)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0, marginTop: 3 }}><polyline points="1.5 5 4 7.5 8.5 2.5" /></svg>
                            : <span style={{ width: 10, flexShrink: 0 }} />}
                          <span style={{ display: "grid", gap: 1 }}>
                            <span style={{ whiteSpace: "nowrap" }}>{t(`chat.permissionMode.${mode}`)}</span>
                            <span style={{ fontSize: 11, color: "var(--text-dim)", fontWeight: 400 }}>{t(`chat.permissionModeDesc.${mode}`)}</span>
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
            {!isStreaming && onThinkingLevelChange && (
              <div ref={thinkingDropdownRef} style={{ position: "relative" }}>
                <button
                  onClick={() => !isStreaming && setThinkingDropdownOpen((v) => !v)}
                  disabled={isStreaming}
                   title={t(engine === "claude" ? "chat.changeEffort" : "chat.changeReasoning", { level: thinkingDisplayLabel })}
                   aria-label={t(engine === "claude" ? "chat.changeEffortLabel" : "chat.changeReasoningLabel")}
                  style={{
                    display: "flex", alignItems: "center", justifyContent: "center", gap: 5,
                    padding: isMobile ? "0 10px" : "10px 14px",
                    minWidth: 44,
                    height: 44,
                    background: thinkingDropdownOpen ? "var(--bg-hover)" : "none",
                    border: "none",
                    borderRadius: 9,
                    color: "var(--text-muted)",
                    cursor: isStreaming ? "not-allowed" : "pointer",
                    fontSize: 14,
                    opacity: isStreaming ? 0.5 : 1,
                    transition: "background 0.12s, color 0.12s",
                  }}
                  onMouseEnter={(e) => {
                    if (isStreaming) return;
                    e.currentTarget.style.background = "var(--bg-hover)";
                    e.currentTarget.style.color = "var(--text)";
                  }}
                  onMouseLeave={(e) => {
                    e.currentTarget.style.background = thinkingDropdownOpen ? "var(--bg-hover)" : "none";
                    e.currentTarget.style.color = "var(--text-muted)";
                  }}
                >
                  <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M9.5 2A5.5 5.5 0 0 0 4 7.5c0 1.7.78 3.21 2 4.21V14a1 1 0 0 0 1 1h5a1 1 0 0 0 1-1v-2.29c1.22-1 2-2.51 2-4.21A5.5 5.5 0 0 0 9.5 2z" />
                    <line x1="7" y1="18" x2="12" y2="18" />
                    <line x1="8" y1="21" x2="11" y2="21" />
                  </svg>
                  {(!isMobile || controlsMenuOpen) && <span style={{ whiteSpace: "nowrap" }}>{engine === "claude" ? `Effort · ${thinkingDisplayLabel}` : thinkingDisplayLabel}</span>}
                </button>
                {thinkingDropdownOpen && (
                  <div style={{
                    position: "absolute", bottom: "calc(100% + 6px)", right: 0,
                    zIndex: 100, background: "var(--bg)", border: "1px solid var(--border)",
                    borderRadius: 8, boxShadow: "0 -4px 16px rgba(0,0,0,0.10)",
                    overflow: "hidden", minWidth: 180,
                  }}>
                    {thinkingLevelOptions(engine, availableThinkingLevels).map((lvl) => {
                      const isActive = (thinkingLevel ?? "auto") === lvl;
                       const desc = t(THINKING_LEVEL_DESC_KEYS[lvl]);
                      const mappedVal = (lvl !== "auto" && thinkingLevelMap) ? thinkingLevelMap[lvl] : undefined;
                      const displayLabel = (mappedVal != null && mappedVal !== lvl) ? mappedVal : lvl;
                      const showOriginal = mappedVal != null && mappedVal !== lvl;
                      return (
                        <button
                          key={lvl}
                          onClick={() => { setThinkingDropdownOpen(false); if (!isActive) onThinkingLevelChange(lvl); }}
                          style={{
                            display: "flex", alignItems: "center", gap: 8,
                            width: "100%", padding: "7px 12px",
                            background: isActive ? "var(--bg-selected)" : "none",
                            border: "none",
                            color: isActive ? "var(--text)" : "var(--text-muted)",
                            cursor: "pointer", fontSize: 12, textAlign: "left",
                            fontWeight: isActive ? 600 : 400,
                            whiteSpace: "nowrap",
                          }}
                          onMouseEnter={(e) => { if (!isActive) e.currentTarget.style.background = "var(--bg-hover)"; }}
                          onMouseLeave={(e) => { if (!isActive) e.currentTarget.style.background = "none"; }}
                        >
                          {isActive
                            ? <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="var(--accent)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}><polyline points="1.5 5 4 7.5 8.5 2.5" /></svg>
                            : <span style={{ width: 10, flexShrink: 0 }} />}
                          <span style={{ flex: 1 }}>
                            {displayLabel}
                            {showOriginal && <span style={{ fontSize: 10, color: "var(--text-dim)", fontFamily: "var(--font-mono)", marginLeft: 5 }}>({lvl})</span>}
                          </span>
                          <span style={{ fontSize: 11, color: "var(--text-dim)", marginLeft: 8 }}>{desc}</span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
            {!isStreaming && onToolPresetChange && (
              <div ref={toolDropdownRef} style={{ position: "relative" }}>
                <button
                  onClick={() => !isStreaming && setToolDropdownOpen((v) => !v)}
                  disabled={isStreaming}
                   title={t("chat.changeToolPreset") + `: ${toolPresetLabel}`}
                   aria-label={t("chat.changeToolPreset")}
                  style={{
                    display: "flex", alignItems: "center", justifyContent: "center", gap: 5,
                    padding: isMobile ? "0 10px" : "10px 14px",
                    minWidth: 44,
                    height: 44,
                    background: toolDropdownOpen ? "var(--bg-hover)" : "none",
                    border: "none",
                    borderRadius: 9,
                    color: "var(--text-muted)",
                    cursor: isStreaming ? "not-allowed" : "pointer",
                    fontSize: 14,
                    opacity: isStreaming ? 0.5 : 1,
                    transition: "background 0.12s, color 0.12s",
                  }}
                  onMouseEnter={(e) => {
                    if (isStreaming) return;
                    e.currentTarget.style.background = "var(--bg-hover)";
                    e.currentTarget.style.color = "var(--text)";
                  }}
                  onMouseLeave={(e) => {
                    e.currentTarget.style.background = toolDropdownOpen ? "var(--bg-hover)" : "none";
                    e.currentTarget.style.color = "var(--text-muted)";
                  }}
                >
                  <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z" />
                  </svg>
                  {(!isMobile || controlsMenuOpen) && <span style={{ whiteSpace: "nowrap" }}>{toolPresetLabel}</span>}
                </button>
                {toolDropdownOpen && (
                  <div style={{
                    position: "absolute", bottom: "calc(100% + 6px)", right: 0,
                    zIndex: 100, background: "var(--bg)", border: "1px solid var(--border)",
                    borderRadius: 8, boxShadow: "0 -4px 16px rgba(0,0,0,0.10)",
                    overflow: "hidden", minWidth: 120,
                  }}>
                    {TOOL_PRESETS.map((lvl) => {
                      const preset = TOOL_PRESET_MAP[lvl];
                      const isActive = (toolPreset ?? "default") === preset;
                       const desc = lvl === "off" ? t("chat.noTools") : lvl === "default" ? t("chat.builtInTools", { count: 4 }) : t("chat.allBuiltInTools");
                      return (
                        <button
                          key={lvl}
                          onClick={() => { setToolDropdownOpen(false); if (!isActive) onToolPresetChange(preset); }}
                          style={{
                            display: "flex", alignItems: "center", gap: 8,
                            width: "100%", padding: "7px 12px",
                            background: isActive ? "var(--bg-selected)" : "none",
                            border: "none",
                            color: isActive ? "var(--text)" : "var(--text-muted)",
                            cursor: "pointer", fontSize: 12, textAlign: "left",
                            fontWeight: isActive ? 600 : 400,
                            whiteSpace: "nowrap",
                          }}
                          onMouseEnter={(e) => { if (!isActive) e.currentTarget.style.background = "var(--bg-hover)"; }}
                          onMouseLeave={(e) => { if (!isActive) e.currentTarget.style.background = "none"; }}
                        >
                          {isActive
                            ? <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="var(--accent)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}><polyline points="1.5 5 4 7.5 8.5 2.5" /></svg>
                            : <span style={{ width: 10, flexShrink: 0 }} />}
                          <span style={{ flex: 1 }}>{lvl}</span>
                          <span style={{ fontSize: 11, color: "var(--text-dim)", marginLeft: 8 }}>{desc}</span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            {!isStreaming && onCompact && (!isCompacting || onAbortCompaction) && (
              <div>
                <button
                  onClick={isCompacting ? onAbortCompaction : onCompact}
                  disabled={isStreaming && !isCompacting}
                  style={{
                    display: "flex", alignItems: "center", justifyContent: "center", gap: 5,
                    padding: isMobile ? "0 10px" : "10px 14px",
                    minWidth: 44,
                    height: 44,
                    background: isCompacting ? "rgba(239,68,68,0.08)" : "none",
                    border: "none",
                    borderRadius: 9,
                    color: isCompacting ? "#ef4444" : "var(--text-muted)",
                    cursor: (isStreaming && !isCompacting) ? "not-allowed" : "pointer",
                    fontSize: 14, opacity: (isStreaming && !isCompacting) ? 0.5 : 1,
                    transition: "background 0.12s, color 0.12s",
                  }}
                  onMouseEnter={(e) => {
                    if (isStreaming && !isCompacting) return;
                    e.currentTarget.style.background = isCompacting ? "rgba(239,68,68,0.16)" : "var(--bg-hover)";
                    e.currentTarget.style.color = isCompacting ? "#ef4444" : "var(--text)";
                  }}
                  onMouseLeave={(e) => {
                    e.currentTarget.style.background = isCompacting ? "rgba(239,68,68,0.08)" : "none";
                    e.currentTarget.style.color = isCompacting ? "#ef4444" : "var(--text-muted)";
                  }}
                   title={isCompacting ? t("chat.stopCompaction") : t("chat.compactContext")}
                   aria-label={isCompacting ? t("chat.stopCompaction") : t("chat.compactContext")}
                >
                  {isCompacting ? (
                    <><svg width="10" height="10" viewBox="0 0 10 10" fill="none"><rect x="2" y="2" width="6" height="6" rx="1" fill="currentColor" /></svg>{(!isMobile || controlsMenuOpen) && <span style={{ whiteSpace: "nowrap" }}>{t("chat.compacting")}</span>}</>
                  ) : (
                    <><svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <polyline points="4 14 10 14 10 20" /><polyline points="20 10 14 10 14 4" />
                      <line x1="10" y1="14" x2="3" y2="21" /><line x1="21" y1="3" x2="14" y2="10" />
                    </svg>{(!isMobile || controlsMenuOpen) && <span style={{ whiteSpace: "nowrap" }}>{t("chat.compact")}</span>}</>
                  )}
                </button>
              </div>
            )}

            {!isMobile && isStreaming && (
              <button
                onClick={onAbort}
                 title={t("chat.stopAgent")}
                style={{
                  display: "flex", alignItems: "center", gap: 6,
                  padding: "10px 16px",
                  height: 44,
                  background: "rgba(239,68,68,0.08)",
                  border: "1px solid rgba(239,68,68,0.3)",
                  borderRadius: 9,
                  color: "#ef4444",
                  cursor: "pointer",
                  fontSize: 16, fontWeight: 400,
                  whiteSpace: "nowrap", letterSpacing: "normal",
                  transition: "background 0.12s",
                }}
                onMouseEnter={(e) => { e.currentTarget.style.background = "rgba(239,68,68,0.16)"; }}
                onMouseLeave={(e) => { e.currentTarget.style.background = "rgba(239,68,68,0.08)"; }}
              >
                <svg width="10" height="10" viewBox="0 0 10 10" fill="none">
                  <rect x="1.5" y="1.5" width="7" height="7" rx="1.5" fill="currentColor" />
                </svg>
                 {t("chat.stop")}
              </button>
            )}

            {onSoundToggle !== undefined && (
              <button
                onClick={onSoundToggle}
                 title={soundEnabled ? t("chat.disableSound") : t("chat.enableSound")}
                 aria-label={soundEnabled ? t("chat.disableSound") : t("chat.enableSound")}
                style={{
                  display: "flex", alignItems: "center", justifyContent: "center", gap: 5,
                  width: 44,
                  height: 44,
                  padding: 0,
                  background: "none",
                  border: "none",
                  borderRadius: 9,
                  color: soundEnabled ? "var(--text-muted)" : "var(--text-dim)",
                  cursor: "pointer",
                  opacity: soundEnabled ? 1 : 0.55,
                  transition: "background 0.12s, color 0.12s, opacity 0.12s",
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.background = "var(--bg-hover)";
                  e.currentTarget.style.color = "var(--text)";
                  e.currentTarget.style.opacity = "1";
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.background = "none";
                  e.currentTarget.style.color = soundEnabled ? "var(--text-muted)" : "var(--text-dim)";
                  e.currentTarget.style.opacity = soundEnabled ? "1" : "0.55";
                }}
              >
                {soundEnabled ? (
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
                    <path d="M15.54 8.46a5 5 0 0 1 0 7.07" />
                    <path d="M19.07 4.93a10 10 0 0 1 0 14.14" />
                  </svg>
                ) : (
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
                    <line x1="23" y1="9" x2="17" y2="15" />
                    <line x1="17" y1="9" x2="23" y2="15" />
                  </svg>
                )}
              </button>
            )}
            {isMobile && controlsMenuOpen && (
              <button
                type="button"
                 title={t("chat.collapseControls")}
                 aria-label={t("chat.collapseControls")}
                aria-expanded={true}
                onClick={() => {
                  setToolDropdownOpen(false);
                  setThinkingDropdownOpen(false);
                  setControlsMenuOpen(false);
                }}
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  width: 44,
                  height: 44,
                  padding: 0,
                  marginLeft: 0,
                  background: "var(--bg-hover)",
                  border: "none",
                  borderLeft: "1px solid color-mix(in srgb, var(--border) 72%, transparent)",
                  borderRadius: "0 9px 9px 0",
                  color: "var(--text)",
                  cursor: "pointer",
                  transition: "background 0.12s, color 0.12s",
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.background = "var(--bg-selected)";
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.background = "var(--bg-hover)";
                }}
              >
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                  <line x1="18" y1="6" x2="6" y2="18" />
                  <line x1="6" y1="6" x2="18" y2="18" />
                </svg>
              </button>
            )}
            </div>
          </div>
          {isMobile && composerActions}
        </div>
      </div>
    </div>
  );
});
