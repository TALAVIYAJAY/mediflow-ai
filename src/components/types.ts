export type NavView =
  | "voice"
  | "appointments"
  | "hitl"
  | "knowledge"
  | "automations"
  | "analytics"
  | "docs";

export interface Doctor {
  id: number;
  name: string;
  specialty: string;
  available_days: string;
  slot_duration_min: number;
}

export interface Appointment {
  id: number;
  patient_name: string;
  patient_phone: string;
  doctor_id: number;
  doctor_name: string;
  specialty: string;
  appointment_date: string;
  time_slot: string;
  reason: string;
  status: string;
}

export interface CallLog {
  id: number;
  duration_sec: number;
  transcript: string;
  summary: string;
  is_emergency: boolean;
  appointment_id: number | null;
  intent?: string;
  urgency?: string;
  confidence?: number;
  needs_review?: boolean;
  review_status?: string;
  followup_message?: string;
  setup_latency_ms?: number;
  tool_calls_count?: number;
  est_cost_usd?: number;
  workflow_engine?: string;
  staff_note?: string;
  audit_notes?: string;
  agent_trace?: Array<{ agent: string; action: string }>;
  created_at: string;
}

export interface PatientMemory {
  id: number;
  patient_phone: string;
  patient_name: string;
  preferred_doctor: string;
  preferences_note: string;
  last_summary: string;
  visit_count: number;
  updated_at: string;
}

export interface KnowledgeDoc {
  id: number;
  title: string;
  category: string;
  content: string;
  similarity_score?: number;
  vector_score?: number;
  bm25_score?: number;
  rrf_score?: number;
}

export interface WebhookSettings {
  target_url: string;
  signing_secret: string;
  enabled: boolean;
}

export interface WebhookEvent {
  id: number;
  event_type: string;
  target_url: string;
  http_status: number;
  latency_ms: number;
  success: boolean;
  error_message: string;
  created_at: string;
}

export interface Analytics {
  total_calls: number;
  emergency_calls: number;
  pending_hitl: number;
  avg_setup_latency_ms: number;
  total_est_cost_usd: number;
  total_tool_calls: number;
  confirmed_appointments: number;
  cancelled_appointments: number;
  kb_docs: number;
  total_webhooks: number;
  successful_webhooks: number;
  pgvector_enabled: boolean;
  langgraph_enabled: boolean;
}

export interface HealthStatus {
  status: string;
  version?: string;
  live_model?: string;
  langgraph_enabled?: boolean;
  pgvector_enabled?: boolean;
  has_gemini_key?: boolean;
  has_database_url?: boolean;
}

export function formatDuration(sec: number): string {
  const mins = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${String(mins).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
}
