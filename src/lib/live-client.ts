export type VoiceState =
  | "idle"
  | "connecting"
  | "listening"
  | "speaking"
  | "error";

export interface TranscriptEntry {
  id: string;
  role: "user" | "assistant" | "system";
  text: string;
  timestamp: string;
}

export interface ToolActivity {
  id: string;
  name: string;
  args: Record<string, unknown>;
  result: Record<string, unknown>;
  status: "running" | "done" | "error";
  timestamp: string;
}

interface LiveClientCallbacks {
  onStateChange: (state: VoiceState) => void;
  onTranscript: (entry: TranscriptEntry) => void;
  onToolActivity: (activity: ToolActivity) => void;
  onAudioLevel: (level: number) => void;
  onEmergency: (summary: string) => void;
  onAppointmentChanged: () => void;
  onAutoEndCall?: (reason: string) => void;
  onError: (message: string) => void;
}

/**
 * Normalizes Gemini Live transcript times like "9 00 AM" / "4 30 PM" -> "9:00 AM" / "4:30 PM".
 */
function formatTranscriptText(text: string): string {
  return text.replace(
    /\b([1-9]|1[0-2])\s+([0-5]\d)\s*(AM|PM|am|pm)\b/g,
    (_, hr: string, min: string, period: string) => `${hr}:${min} ${period.toUpperCase()}`
  );
}

function nowLabel(): string {
  return new Date().toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function float32ToPcm16Buffer(
  float32: Float32Array,
  inputSampleRate: number
): ArrayBuffer {
  const targetRate = 16000;
  let samples: Float32Array;

  if (inputSampleRate === targetRate) {
    samples = float32;
  } else {
    const ratio = inputSampleRate / targetRate;
    const newLength = Math.floor(float32.length / ratio);
    samples = new Float32Array(newLength);
    for (let i = 0; i < newLength; i++) {
      const start = Math.floor(i * ratio);
      const end = Math.min(Math.floor((i + 1) * ratio), float32.length);
      let sum = 0;
      let count = 0;
      for (let j = start; j < end; j++) {
        sum += float32[j];
        count++;
      }
      samples[i] = count > 0 ? sum / count : float32[start];
    }
  }

  const pcm16 = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    pcm16[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return pcm16.buffer;
}

function base64Pcm16ToFloat32(base64: string): Float32Array<ArrayBuffer> {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  const pcm16 = new Int16Array(bytes.buffer);
  const float32 = new Float32Array(new ArrayBuffer(pcm16.length * 4));
  for (let i = 0; i < pcm16.length; i++) {
    float32[i] = pcm16[i] / 0x8000;
  }
  return float32;
}

export class GeminiLiveVoiceClient {
  private ws: WebSocket | null = null;
  private micStream: MediaStream | null = null;
  private inputCtx: AudioContext | null = null;
  private outputCtx: AudioContext | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private processor: ScriptProcessorNode | null = null;
  private sourceNode: MediaStreamAudioSourceNode | null = null;
  private activeSources = new Set<AudioBufferSourceNode>();
  private nextPlayTime = 0;
  private muted = false;
  private startedAt = 0;
  private isEmergency = false;
  private lastAppointmentId: number | null = null;
  private setupLatencyMs = 0;
  private toolCallsCount = 0;
  private pendingEndCallReason: string | null = null;
  private endCallTimer: ReturnType<typeof setTimeout> | null = null;
  private fullTranscript: string[] = [];
  private assistantDraft = "";
  private userDraft = "";
  private callbacks: LiveClientCallbacks;

  constructor(callbacks: LiveClientCallbacks) {
    this.callbacks = callbacks;
  }

  setMuted(muted: boolean) {
    this.muted = muted;
  }

  getEmergencyFlag(): boolean {
    return this.isEmergency;
  }

  getLastAppointmentId(): number | null {
    return this.lastAppointmentId;
  }

  getSetupLatencyMs(): number {
    return this.setupLatencyMs;
  }

  getToolCallsCount(): number {
    return this.toolCallsCount;
  }

  getCallDurationSec(): number {
    if (!this.startedAt) return 0;
    return Math.max(1, Math.round((Date.now() - this.startedAt) / 1000));
  }

  getFormattedTranscript(): string {
    return this.fullTranscript.join("\n");
  }

  async connect(): Promise<void> {
    this.callbacks.onStateChange("connecting");
    this.isEmergency = false;
    this.lastAppointmentId = null;
    this.setupLatencyMs = 0;
    this.toolCallsCount = 0;
    this.pendingEndCallReason = null;
    if (this.endCallTimer) {
      clearTimeout(this.endCallTimer);
      this.endCallTimer = null;
    }
    this.fullTranscript = [];
    this.assistantDraft = "";
    this.userDraft = "";

    // 1. Run mic permission + ephemeral token fetch in parallel for faster call setup
    const tokenPromise = fetch("/api/py/token", { method: "POST" }).then(
      async (res) => {
        const json = await res.json();
        if (!res.ok) {
          throw new Error(
            json.detail || json.error || "Failed to initialize voice session token."
          );
        }
        return json as {
          token: string;
          model: string;
          systemInstruction: string;
          tools: unknown[];
        };
      }
    );

    const micPromise = navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        sampleRate: { ideal: 16000 },
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });

    let stream: MediaStream;
    let tokenData: {
      token: string;
      model: string;
      systemInstruction: string;
      tools: unknown[];
    };

    try {
      [stream, tokenData] = await Promise.all([micPromise, tokenPromise]);
      this.micStream = stream;
    } catch (err) {
      this.stopMedia();
      this.callbacks.onStateChange("error");
      const msg =
        err instanceof Error ? err.message : "Could not start voice call.";
      this.callbacks.onError(
        msg.toLowerCase().includes("permission") ||
          msg.toLowerCase().includes("denied")
          ? "Microphone permission denied. Please allow microphone access to start a voice call."
          : msg
      );
      return;
    }

    // 2. Prepare low-latency output AudioContext (24 kHz for Gemini native audio)
    this.outputCtx = new AudioContext({
      sampleRate: 24000,
      latencyHint: "interactive",
    });
    this.nextPlayTime = this.outputCtx.currentTime;

    // 3. Direct browser-to-Google WebSocket (zero backend proxy latency)
    const wsUrl = `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1alpha.GenerativeService.BidiGenerateContentConstrained?access_token=${encodeURIComponent(
      tokenData.token
    )}`;

    const ws = new WebSocket(wsUrl);
    ws.binaryType = "arraybuffer";
    this.ws = ws;

    const connectStart = performance.now();

    ws.onopen = () => {
      const modelName = tokenData.model.startsWith("models/")
        ? tokenData.model
        : `models/${tokenData.model}`;

      const setupMsg = {
        setup: {
          model: modelName,
          generationConfig: {
            responseModalities: ["AUDIO"],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: {
                  voiceName: "Aoede",
                },
              },
            },
          },
          systemInstruction: {
            parts: [{ text: tokenData.systemInstruction }],
          },
          tools: tokenData.tools,
          inputAudioTranscription: {},
          outputAudioTranscription: {},
        },
      };

      ws.send(JSON.stringify(setupMsg));
    };

    ws.onmessage = async (event) => {
      try {
        const raw =
          event.data instanceof ArrayBuffer
            ? new TextDecoder().decode(event.data)
            : event.data instanceof Blob
            ? await event.data.text()
            : String(event.data);
        const msg = JSON.parse(raw);

        if (msg.setupComplete) {
          const setupMs = Math.round(performance.now() - connectStart);
          this.setupLatencyMs = setupMs;
          this.startedAt = Date.now();
          this.callbacks.onStateChange("listening");
          this.callbacks.onTranscript({
            id: `sys-${Date.now()}`,
            role: "system",
            text: `Connected to Maya (${tokenData.model} • WebSocket ready in ${setupMs} ms). Speak naturally.`,
            timestamp: nowLabel(),
          });
          await this.startMicStreaming(stream);

          // Trigger a brief warm greeting immediately
          ws.send(
            JSON.stringify({
              clientContent: {
                turns: [
                  {
                    role: "user",
                    parts: [
                      {
                        text: "Caller connected. Greet them warmly in one short sentence and ask how you can help.",
                      },
                    ],
                  },
                ],
                turnComplete: true,
              },
            })
          );
          return;
        }

        if (msg.toolCall?.functionCalls) {
          await this.handleToolCalls(msg.toolCall.functionCalls);
          return;
        }

        const serverContent = msg.serverContent;
        if (!serverContent) return;

        // Instant barge-in / interruption handling
        if (serverContent.interrupted) {
          this.flushAudioQueue();
          this.assistantDraft = "";
          this.callbacks.onStateChange("listening");
        }

        if (serverContent.inputTranscription?.text) {
          this.userDraft += serverContent.inputTranscription.text;
        }

        if (serverContent.outputTranscription?.text) {
          if (this.userDraft.trim()) {
            this.commitTranscript("user", this.userDraft.trim());
            this.userDraft = "";
          }
          this.assistantDraft += serverContent.outputTranscription.text;
        }

        const parts = serverContent.modelTurn?.parts;
        if (Array.isArray(parts)) {
          for (const part of parts) {
            if (
              part?.inlineData?.data &&
              part?.inlineData?.mimeType?.startsWith("audio/pcm")
            ) {
              this.playPcm24k(part.inlineData.data);
              this.callbacks.onStateChange("speaking");
            }
          }
        }

        if (serverContent.turnComplete) {
          if (this.userDraft.trim()) {
            this.commitTranscript("user", this.userDraft.trim());
            this.userDraft = "";
          }
          if (this.assistantDraft.trim()) {
            this.commitTranscript("assistant", this.assistantDraft.trim());
            this.assistantDraft = "";
          }
          if (this.activeSources.size === 0) {
            this.callbacks.onStateChange("listening");
          }
        }
      } catch (err) {
        console.error("Error handling Gemini Live message:", err);
      }
    };

    ws.onerror = () => {
      this.callbacks.onStateChange("error");
      this.callbacks.onError(
        "WebSocket error connecting to Gemini Live API. Check your API key and live model access."
      );
    };

    ws.onclose = (ev) => {
      this.stopMedia();
      if (this.userDraft.trim()) {
        this.commitTranscript("user", this.userDraft.trim());
        this.userDraft = "";
      }
      if (this.assistantDraft.trim()) {
        this.commitTranscript("assistant", this.assistantDraft.trim());
        this.assistantDraft = "";
      }
      if (ev.code !== 1000 && ev.reason) {
        this.callbacks.onError(`Call ended (${ev.code}): ${ev.reason}`);
        this.callbacks.onStateChange("error");
      } else {
        this.callbacks.onStateChange("idle");
      }
      this.ws = null;
    };
  }

  private commitTranscript(role: "user" | "assistant", rawText: string) {
    const text = formatTranscriptText(rawText);
    this.fullTranscript.push(`${role === "user" ? "Caller" : "Maya"}: ${text}`);
    this.callbacks.onTranscript({
      id: `${role}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      role,
      text,
      timestamp: nowLabel(),
    });
  }

  private scheduleAutoEndCall(reason: string, delayMs = 700) {
    if (this.endCallTimer) return;
    this.endCallTimer = setTimeout(() => {
      this.endCallTimer = null;
      this.pendingEndCallReason = null;
      this.callbacks.onAutoEndCall?.(reason);
    }, delayMs);
  }

  private sendPcmChunk(pcmBuffer: ArrayBuffer) {
    if (this.muted || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const base64Audio = arrayBufferToBase64(pcmBuffer);
    this.ws.send(
      JSON.stringify({
        realtimeInput: {
          audio: {
            data: base64Audio,
            mimeType: "audio/pcm;rate=16000",
          },
        },
      })
    );
  }

  private async startMicStreaming(stream: MediaStream): Promise<void> {
    const inputCtx = new AudioContext({
      sampleRate: 16000,
      latencyHint: "interactive",
    });
    this.inputCtx = inputCtx;
    const source = inputCtx.createMediaStreamSource(stream);
    this.sourceNode = source;

    // Preferred path: dedicated off-thread AudioWorklet (~64 ms chunks, zero main-thread jank)
    if (inputCtx.audioWorklet) {
      try {
        await inputCtx.audioWorklet.addModule("/pcm-processor.js");
        const workletNode = new AudioWorkletNode(
          inputCtx,
          "pcm-capture-processor",
          { processorOptions: { chunkSize: 1024 } }
        );
        workletNode.port.onmessage = (event) => {
          const { pcm, rms } = event.data as { pcm: ArrayBuffer; rms: number };
          this.callbacks.onAudioLevel(this.muted ? 0 : Math.min(1, rms * 5));
          this.sendPcmChunk(pcm);
        };
        source.connect(workletNode);
        this.workletNode = workletNode;
        return;
      } catch (err) {
        console.warn("AudioWorklet unavailable, falling back to ScriptProcessor:", err);
      }
    }

    // Fallback for legacy browsers
    const processor = inputCtx.createScriptProcessor(2048, 1, 1);
    this.processor = processor;
    processor.onaudioprocess = (event) => {
      const inputData = event.inputBuffer.getChannelData(0);
      let sum = 0;
      for (let i = 0; i < inputData.length; i++) {
        sum += inputData[i] * inputData[i];
      }
      const rms = Math.sqrt(sum / inputData.length);
      this.callbacks.onAudioLevel(this.muted ? 0 : Math.min(1, rms * 5));
      if (this.muted) return;
      this.sendPcmChunk(float32ToPcm16Buffer(inputData, inputCtx.sampleRate));
    };
    source.connect(processor);
    processor.connect(inputCtx.destination);
  }

  private playPcm24k(base64: string) {
    if (!this.outputCtx) return;
    if (this.outputCtx.state === "suspended") {
      this.outputCtx.resume().catch(() => {});
    }

    const float32 = base64Pcm16ToFloat32(base64);
    const buffer = this.outputCtx.createBuffer(1, float32.length, 24000);
    buffer.copyToChannel(float32, 0);

    const src = this.outputCtx.createBufferSource();
    src.buffer = buffer;
    src.connect(this.outputCtx.destination);

    // Small 40 ms jitter buffer prevents pops/stuttering while staying real-time
    const now = this.outputCtx.currentTime;
    const startTime =
      this.nextPlayTime > now ? this.nextPlayTime : now + 0.04;
    src.start(startTime);
    this.nextPlayTime = startTime + buffer.duration;

    this.activeSources.add(src);
    src.onended = () => {
      this.activeSources.delete(src);
      if (this.activeSources.size === 0) {
        if (this.pendingEndCallReason) {
          this.scheduleAutoEndCall(this.pendingEndCallReason, 650);
          return;
        }
        if (this.ws?.readyState === WebSocket.OPEN) {
          this.callbacks.onStateChange("listening");
        }
      }
    };
  }

  private flushAudioQueue() {
    for (const src of this.activeSources) {
      try {
        src.stop();
      } catch {
        // Ignore already-stopped nodes
      }
    }
    this.activeSources.clear();
    if (this.outputCtx) {
      this.nextPlayTime = this.outputCtx.currentTime;
    }
  }

  private async handleToolCalls(
    functionCalls: Array<{
      id: string;
      name: string;
      args?: Record<string, unknown>;
    }>
  ) {
    const responses: Array<{
      id: string;
      name: string;
      response: { result: Record<string, unknown> };
    }> = [];

    for (const fc of functionCalls) {
      const args = fc.args || {};
      const activityId = `tool-${Date.now()}-${fc.name}`;
      this.toolCallsCount += 1;

      this.callbacks.onToolActivity({
        id: activityId,
        name: fc.name,
        args,
        result: {},
        status: "running",
        timestamp: nowLabel(),
      });

      try {
        const result = await this.executeTool(fc.name, args);
        this.callbacks.onToolActivity({
          id: activityId,
          name: fc.name,
          args,
          result,
          status: "done",
          timestamp: nowLabel(),
        });
        responses.push({ id: fc.id, name: fc.name, response: { result } });
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : "Tool execution failed";
        const errResult = { error: errMsg };
        this.callbacks.onToolActivity({
          id: activityId,
          name: fc.name,
          args,
          result: errResult,
          status: "error",
          timestamp: nowLabel(),
        });
        responses.push({ id: fc.id, name: fc.name, response: { result: errResult } });
      }
    }

    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ toolResponse: { functionResponses: responses } }));
    }
  }

  private async executeTool(
    name: string,
    args: Record<string, unknown>
  ): Promise<Record<string, unknown>> {
    switch (name) {
      case "search_clinic_kb": {
        const query = encodeURIComponent(String(args.query ?? ""));
        const res = await fetch(`/api/py/knowledge/search?query=${query}&top_k=3&mode=hybrid`);
        const json = await res.json();
        if (!res.ok) throw new Error(json.detail || json.error || "Failed to search clinic KB");
        return json;
      }

      case "recall_patient_memory": {
        const phone = encodeURIComponent(String(args.patient_phone ?? ""));
        const res = await fetch(`/api/py/memory/${phone}`);
        const json = await res.json();
        if (!res.ok) throw new Error(json.detail || json.error || "Failed to recall memory");
        return json;
      }

      case "save_patient_memory": {
        const res = await fetch("/api/py/memory", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(args),
        });
        const json = await res.json();
        if (!res.ok) throw new Error(json.detail || json.error || "Failed to save memory");
        return json;
      }

      case "list_doctors": {
        const res = await fetch("/api/py/doctors");
        const json = await res.json();
        if (!res.ok) throw new Error(json.detail || json.error || "Failed to load doctors");
        return json;
      }

      case "check_available_slots": {
        const doctorId = encodeURIComponent(String(args.doctor_id ?? ""));
        const date = encodeURIComponent(String(args.date ?? ""));
        const res = await fetch(`/api/py/slots?doctor_id=${doctorId}&date=${date}`);
        const json = await res.json();
        if (!res.ok) throw new Error(json.detail || json.error || "Failed to check slots");
        return json;
      }

      case "book_appointment": {
        const res = await fetch("/api/py/appointments", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(args),
        });
        const json = await res.json();
        if (!res.ok) throw new Error(json.detail || json.error || "Failed to book appointment");
        if (json.appointment?.id) {
          this.lastAppointmentId = Number(json.appointment.id);
        }
        this.callbacks.onAppointmentChanged();
        return json;
      }

      case "get_appointments": {
        const query = encodeURIComponent(String(args.query ?? ""));
        const res = await fetch(`/api/py/appointments?query=${query}`);
        const json = await res.json();
        if (!res.ok) throw new Error(json.detail || json.error || "Failed to look up appointments");
        return json;
      }

      case "cancel_appointment": {
        const id = encodeURIComponent(String(args.appointment_id ?? ""));
        const res = await fetch(`/api/py/appointments/${id}`, {
          method: "DELETE",
        });
        const json = await res.json();
        if (!res.ok) throw new Error(json.detail || json.error || "Failed to cancel appointment");
        this.callbacks.onAppointmentChanged();
        return json;
      }

      case "flag_emergency": {
        const summary = String(args.symptoms_summary || "Emergency symptoms reported");
        this.isEmergency = true;
        this.callbacks.onEmergency(summary);
        return {
          alert_logged: true,
          instruction:
            "Emergency alert recorded. Advise the caller to call 108/112/911 immediately.",
        };
      }

      case "end_call": {
        const reason = String(args.reason || "Conversation complete");
        this.pendingEndCallReason = reason;
        // If no audio is currently queued, disconnect shortly; otherwise wait for goodbye audio to finish.
        if (this.activeSources.size === 0) {
          this.scheduleAutoEndCall(reason, 2200);
        } else {
          // Safety fallback in case turn finishes unusually late
          setTimeout(() => {
            if (this.pendingEndCallReason) {
              this.scheduleAutoEndCall(this.pendingEndCallReason, 0);
            }
          }, 5000);
        }
        return {
          ending: true,
          instruction:
            "Call disconnect scheduled. Speak a brief warm goodbye if you have not already.",
        };
      }

      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  }

  disconnect(): void {
    if (this.endCallTimer) {
      clearTimeout(this.endCallTimer);
      this.endCallTimer = null;
    }
    this.pendingEndCallReason = null;
    this.flushAudioQueue();
    if (this.ws) {
      try {
        this.ws.close(1000, "Call ended by user");
      } catch {
        // Ignore close error
      }
      this.ws = null;
    }
    this.stopMedia();
    this.callbacks.onAudioLevel(0);
    this.callbacks.onStateChange("idle");
  }

  private stopMedia(): void {
    if (this.workletNode) {
      this.workletNode.disconnect();
      this.workletNode.port.onmessage = null;
      this.workletNode = null;
    }
    if (this.processor) {
      this.processor.disconnect();
      this.processor.onaudioprocess = null;
      this.processor = null;
    }
    if (this.sourceNode) {
      this.sourceNode.disconnect();
      this.sourceNode = null;
    }
    if (this.inputCtx) {
      this.inputCtx.close().catch(() => {});
      this.inputCtx = null;
    }
    if (this.outputCtx) {
      this.outputCtx.close().catch(() => {});
      this.outputCtx = null;
    }
    if (this.micStream) {
      this.micStream.getTracks().forEach((t) => t.stop());
      this.micStream = null;
    }
  }
}
