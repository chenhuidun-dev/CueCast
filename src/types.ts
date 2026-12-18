export type CaptureBounds = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export type MonitorInfo = {
  index: number;
  name: string;
  width: number;
  height: number;
  refresh_rate: number;
  bounds: CaptureBounds;
};

export type WindowInfo = {
  hwnd: number;
  title: string;
  process_name: string;
  bounds: CaptureBounds;
  is_minimized: boolean;
};

export type AudioDeviceInfo = {
  id: string;
  name: string;
  is_default: boolean;
};

export type AudioDeviceLists = {
  mic_devices: AudioDeviceInfo[];
  system_devices: AudioDeviceInfo[];
};

export type AudioLevelsPayload = {
  mic_level: number;
  system_level: number;
};

export type HotkeyConfig = {
  toggle_recording: string;
  toggle_prompter: string;
  toggle_scroll: string;
  toggle_click_through: string;
};

export type CloseBehavior = "ask" | "minimize" | "exit";

export type PrompterAiProvider = "deepseek" | "openai" | "ollama" | "custom";

export type AiProviderProfile = {
  base_url: string;
  api_key: string;
  model: string;
};

export type PrompterConfig = {
  font_size: number;
  line_height: number;
  opacity: number;
  scroll_speed: number;
  text_align: "center" | "left";
  mirror_horizontal: boolean;
  show_guide_line: boolean;
  auto_show_on_record: boolean;
  auto_scroll_on_record: boolean;
  auto_hide_on_stop: boolean;
  ai_provider: PrompterAiProvider;
  ai_base_url: string;
  ai_api_key: string;
  ai_model: string;
  ai_profiles?: Partial<Record<PrompterAiProvider, AiProviderProfile>>;
};

export type AiConnectionTestResult = {
  ok: boolean;
  latency_ms: number;
  model_used: string;
  message: string;
};

export type AppSettings = {
  projects_dir: string | null;
  models_dir: string | null;
  hotkeys: HotkeyConfig;
  close_behavior?: CloseBehavior;
  auto_segment_minutes?: number;
  prompter?: PrompterConfig;
};

export type WavMetadata = {
  sample_rate: number;
  channels: number;
  bits_per_sample: number;
  is_float: boolean;
  is_rf64: boolean;
  data_offset: number;
  data_bytes: number;
  total_frames: number;
  duration_sec: number;
  file_size_bytes: number;
};

export type ResolvedSettingsView = {
  settings: AppSettings;
  effective_projects_dir: string;
  effective_models_dir: string;
  model_ready: boolean;
  sensevoice_ready: boolean;
  model_migrated: boolean;
};

export type AsrModelStatus = {
  ready: boolean;
  downloading: boolean;
  active: boolean;
  model_dir: string;
  model_name: string;
  sensevoice_ready: boolean;
  sensevoice_downloading: boolean;
  sensevoice_dir: string;
};

export type AsrDownloadProgress = {
  percent: number;
  downloaded_mb: number;
  total_mb: number;
  stage: string;
  model_kind?: string;
};

export type PrompterStatus = {
  visible: boolean;
  content_protected: boolean;
  display_affinity_raw: number;
  opacity: number;
  click_through: boolean;
};

export type ActiveRecordingInfo = {
  project_id: string;
  project_dir: string;
  started_at_unix_ms: number;
  bounds: CaptureBounds;
  target_name: string;
};

export type PausedRange = {
  start_ms: number;
  end_ms: number;
};

export type KeystrokeEvent = {
  t_ms: number;
  label: string;
  keys: string[];
};

export type AspectRatioPreset = "16:9" | "9:16" | "1:1";

export type ProjectManifest = {
  id: string;
  name: string;
  created_at: string;
  target_kind: string; // "monitor" | "window" | "region" | "import"
  target_name: string;
  bounds: CaptureBounds;
  crop_rect?: CaptureBounds | null;
  duration_ms: number;
  screen_frames: number;
  mouse_event_count: number;
  project_dir: string;
  screen_path: string;
  camera_path: string | null;
  mic_path: string | null;
  system_audio_path: string | null;
  mouse_events_path: string;
  export_path: string | null;
  camera_offset_ms: number;
  raw_size_bytes?: number;
  total_size_bytes?: number;
  raw_cleaned?: boolean;
  external_source?: boolean;
  paused_ranges?: PausedRange[];
  session_group_id?: string | null;
  segment_index?: number | null;
  thumbnail_path?: string | null;
};

export type MouseEventItem = {
  t_ms: number;
  x: number;
  y: number;
  inside: boolean;
  kind: "move" | "down" | "up" | "wheel";
  button?: "left" | "right" | "middle";
};

export type TranscribeSrtResult = {
  srt_path: string;
  txt_path: string;
  segment_count: number;
  preview_text: string;
  engine_used?: string;
};
