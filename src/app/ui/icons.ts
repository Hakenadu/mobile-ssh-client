import {
  ArrowDown, ArrowLeft, ArrowRight, ArrowUp, ArrowUpToLine, Check, ChevronDown, ChevronLeft, ChevronRight, ClipboardPaste,
  Copy, CornerDownLeft, Download, Eye, EyeOff, File, FileArchive, FileCode, FileImage, FileJson, FileText, Folder,
  FolderOpen, FolderPlus, FilePlus, House, Key, KeyRound, Link, Link2Off, LoaderCircle, LogOut, Minus, Pencil, Play,
  Plus, Redo2, RefreshCw, Save, Search, Server, Settings, Shield, ShieldAlert, SquareSplitVertical, SquareTerminal,
  Terminal, Trash2, Undo2, Upload, WrapText, X, Ellipsis, Scissors, ListChecks, Lock, Type, Zap, Columns2, FileTerminal,
  Keyboard, History, Info,
} from 'lucide';

type IconNode = [tag: string, attrs: Record<string, string | number | undefined>][];

export const ICONS: Record<string, IconNode> = {
  'arrow-down': ArrowDown, 'arrow-left': ArrowLeft, 'arrow-right': ArrowRight, 'arrow-up': ArrowUp,
  'arrow-up-line': ArrowUpToLine, check: Check, 'chevron-down': ChevronDown, 'chevron-left': ChevronLeft,
  'chevron-right': ChevronRight, paste: ClipboardPaste, copy: Copy, enter: CornerDownLeft, download: Download, eye: Eye,
  'eye-off': EyeOff, file: File, 'file-archive': FileArchive, 'file-code': FileCode, 'file-image': FileImage,
  'file-json': FileJson, 'file-text': FileText, folder: Folder, 'folder-open': FolderOpen, 'folder-plus': FolderPlus,
  'file-plus': FilePlus, home: House, key: Key, 'key-round': KeyRound, link: Link, unlink: Link2Off,
  loader: LoaderCircle, logout: LogOut, minus: Minus, pencil: Pencil, play: Play, plus: Plus, redo: Redo2,
  refresh: RefreshCw, save: Save, search: Search, server: Server, settings: Settings, shield: Shield,
  'shield-alert': ShieldAlert, split: SquareSplitVertical, 'square-terminal': SquareTerminal, terminal: Terminal,
  trash: Trash2, undo: Undo2, upload: Upload, wrap: WrapText, x: X, more: Ellipsis, cut: Scissors, select: ListChecks,
  lock: Lock, type: Type, zap: Zap, columns: Columns2, 'file-terminal': FileTerminal, keyboard: Keyboard,
  history: History, info: Info,
} as unknown as Record<string, IconNode>;
