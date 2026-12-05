import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import { Readable } from "node:stream";

export interface GatewayPacket { t?: string | null; d?: unknown }
export interface GatewayClient {
  user: { id: string } | null;
  token?: string | null;
  ws: { broadcast(packet: { op: number; d: unknown }): void };
  on(event: "raw", listener: (packet: GatewayPacket) => void): unknown;
  removeListener(event: "raw", listener: (packet: GatewayPacket) => void): unknown;
}
export interface CallChannel { id: string; type?: "DM" | "GROUP_DM" | 1 | 3; guildId?: string | null }
export type MediaInput = string | Readable;
export type StreamTarget = "screen" | "camera";
export type VideoCodec = "H264" | "H265" | "VP8" | "VP9" | "AV1";
export interface MediaOptions {
  target?: StreamTarget; width?: number; height?: number; fps?: number;
  videoCodec?: VideoCodec; bitrateVideo?: number; bitrateVideoMax?: number;
  bitrateAudio?: number; includeAudio?: boolean; isImage?: boolean; signal?: AbortSignal;
}
export interface NormalizedMediaOptions {
  width: number; height: number; fps: number; videoCodec: VideoCodec;
  bitrateVideo: number; bitrateVideoMax: number; bitrateAudio: number;
  includeAudio: boolean; isImage: boolean; target: StreamTarget;
}
export interface ConnectionHandle { readonly ready: boolean }
export interface PreparedMedia { output: Readable; promise: Promise<unknown>; stop(): void }
export interface CallEngine {
  readonly voiceConnection: { webRtcConn: ConnectionHandle; streamConnection?: { webRtcConn: ConnectionHandle } } | undefined;
  joinVoice(guild: null, channel: string): Promise<ConnectionHandle>;
  createStream(): Promise<ConnectionHandle>;
  stopStream(): void; leaveVoice(): void; signalVideo(enabled: boolean): void;
  play(output: Readable, target: StreamTarget, signal: AbortSignal): Promise<void>;
}
export type EngineFactory = (client: GatewayClient) => Promise<CallEngine>;
export type MediaFactory = (input: MediaInput, options: NormalizedMediaOptions, signal: AbortSignal) => PreparedMedia;
export interface DMStreamerOptions { timeoutMs?: number; engineFactory?: EngineFactory; mediaFactory?: MediaFactory }
export interface StreamState { channelId: string | null; playing: boolean; target: StreamTarget | null }

function numberInRange(value: number, min: number, max: number, name: string): number {
  if (!Number.isFinite(value) || value < min || value > max) throw new RangeError(`${name} must be between ${min} and ${max}`);
  return value;
}
export function resolveChannelId(channel: string | CallChannel): string {
  if (typeof channel !== "string" && (channel.guildId || (channel.type !== undefined && !["DM", "GROUP_DM", 1, 3].includes(channel.type)))) throw new Error("Only DM and Group DM channels are supported");
  const id = (typeof channel === "string" ? channel : channel.id).trim();
  if (!/^\d{17,20}$/.test(id)) throw new Error("Use a Discord DM or Group DM channel ID, not a name");
  return id;
}
export function callStreamKey(channelId: string, userId: string): string { return `call:${channelId}:${userId}`; }
export function normalizeMediaOptions(options: MediaOptions = {}): NormalizedMediaOptions {
  const width = numberInRange(options.width ?? 1280, 16, 3840, "width");
  const height = numberInRange(options.height ?? 720, 16, 2160, "height");
  if (!Number.isInteger(width) || !Number.isInteger(height) || width % 2 || height % 2) throw new RangeError("Dimensions must be even integers");
  const videoCodec = options.videoCodec ?? "H264";
  if (!["H264", "H265", "VP8", "VP9", "AV1"].includes(videoCodec)) throw new Error("Unsupported codec");
  const target = options.target ?? "screen";
  if (target !== "screen" && target !== "camera") throw new Error("Target must be screen or camera");
  const bitrateVideo = numberInRange(options.bitrateVideo ?? 2500, 64, 20000, "bitrateVideo");
  return {
    width, height, videoCodec, target,
    fps: numberInRange(options.fps ?? 30, 1, 60, "fps"),
    bitrateVideo,
    bitrateVideoMax: numberInRange(options.bitrateVideoMax ?? Math.max(4000, bitrateVideo), bitrateVideo, 20000, "bitrateVideoMax"),
    bitrateAudio: numberInRange(options.bitrateAudio ?? 128, 16, 512, "bitrateAudio"),
    includeAudio: options.includeAudio ?? !options.isImage,
    isImage: options.isImage ?? false,
  };
}

export class CallGateway extends EventEmitter implements GatewayClient {
  readonly ws: GatewayClient["ws"];
  private readonly forward: (packet: GatewayPacket) => void;
  constructor(private readonly source: GatewayClient, channelId: string) {
    super();
    this.ws = source.ws;
    this.forward = (packet) => {
      if (!packet.t || typeof packet.d !== "object" || packet.d === null) return;
      const d = packet.d as Record<string, unknown>;
      if (packet.t === "VOICE_STATE_UPDATE") {
        if (d["user_id"] !== source.user?.id || d["channel_id"] !== channelId || d["guild_id"]) return;
        this.emit("raw", { ...packet, d: { ...d, guild_id: null } });
      } else if (packet.t === "VOICE_SERVER_UPDATE") {
        if (d["channel_id"] !== channelId || d["guild_id"]) return;
        this.emit("raw", { ...packet, d: { ...d, guild_id: null } });
      } else if (packet.t === "STREAM_CREATE" || packet.t === "STREAM_SERVER_UPDATE") {
        if (d["stream_key"] === callStreamKey(channelId, source.user?.id ?? "")) this.emit("raw", packet);
      }
    };
    source.on("raw", this.forward);
  }
  get user(): GatewayClient["user"] { return this.source.user; }
  get token(): string | null { return this.source.token ?? null; }
  destroy(): void { this.source.removeListener("raw", this.forward); this.removeAllListeners(); }
}

export const defaultEngineFactory: EngineFactory = async (client) => {
  try {
    const moduleName = "@dank074/discord-video-stream";
    const mod = await import(moduleName) as typeof import("@dank074/discord-video-stream");
    const upstream = new mod.Streamer(client as unknown as ConstructorParameters<typeof mod.Streamer>[0]);
    const createStream = upstream.createStream.bind(upstream);
    upstream.createStream = () => {
      const existing = upstream.voiceConnection?.streamConnection?.webRtcConn;
      return existing?.ready ? Promise.resolve(existing) : createStream();
    };
    const originalStop = upstream.stopStream.bind(upstream);
    const stopStream = () => {
      const stream = upstream.voiceConnection?.streamConnection;
      if (stream) stream.status.started = false;
      originalStop();
    };
    upstream.stopStream = stopStream;
    return {
      get voiceConnection() { return upstream.voiceConnection; },
      joinVoice: (_guild, channel) => upstream.joinVoice(null, channel),
      createStream: () => upstream.createStream(), stopStream,
      leaveVoice: () => {
        const voice = upstream.voiceConnection;
        if (voice) voice.status.started = false;
        stopStream(); upstream.leaveVoice();
      },
      signalVideo: (enabled) => upstream.signalVideo(enabled),
      play: (output, target, signal) => mod.playStream(output, upstream, { type: target === "camera" ? "camera" : "go-live", streamPreview: false }, signal),
    } satisfies CallEngine;
  } catch (cause) {
    throw new Error("Cannot load the streaming engine. Node 22.4+ and supported native dependencies are required; Termux is not guaranteed.", { cause });
  }
};

export function prepareMedia(input: MediaInput, options: NormalizedMediaOptions, signal: AbortSignal): PreparedMedia {
  signal.throwIfAborted();
  const encoder = {
    H264: ["-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency", "-profile:v", "baseline"],
    H265: ["-c:v", "libx265", "-preset", "ultrafast", "-tune", "zerolatency"],
    VP8: ["-c:v", "libvpx", "-deadline", "realtime", "-cpu-used", "8", "-lag-in-frames", "0"],
    VP9: ["-c:v", "libvpx-vp9", "-deadline", "realtime", "-cpu-used", "8", "-lag-in-frames", "0"],
    AV1: ["-c:v", "libsvtav1", "-preset", "12"],
  }[options.videoCodec];
  if (!encoder) throw new Error("Unsupported codec");
  const args = [
    "-hide_banner", "-loglevel", "error", "-nostdin",
    ...(options.isImage ? ["-loop", "1", "-framerate", String(options.fps)] : []),
    "-i", typeof input === "string" ? input : "pipe:0", "-map", "0:v:0",
    "-vf", `scale=${options.width}:${options.height}:force_original_aspect_ratio=decrease,pad=${options.width}:${options.height}:(ow-iw)/2:(oh-ih)/2,format=yuv420p`,
    "-r", String(options.fps), ...encoder,
    "-b:v", `${options.bitrateVideo}k`, "-maxrate:v", `${options.bitrateVideoMax}k`,
    "-bufsize:v", `${options.bitrateVideoMax * 2}k`, "-bf", "0", "-force_key_frames", "expr:gte(t,n_forced*1)",
    ...(options.includeAudio ? ["-map", "0:a:0?", "-c:a", "libopus", "-ar", "48000", "-ac", "2", "-b:a", `${options.bitrateAudio}k`, "-frame_duration", "20"] : ["-an"]),
    "-f", "nut", "pipe:1",
  ];
  const child = spawn(process.env["FFMPEG_PATH"] ?? "ffmpeg", args, { stdio: [typeof input === "string" ? "ignore" : "pipe", "pipe", "pipe"] });
  if (!child.stdout) throw new Error("FFmpeg output is unavailable");
  const output = child.stdout;
  let stderr = "";
  let finished = false;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    if (finished) return;
    child.kill("SIGTERM");
    if (killTimer === undefined) killTimer = setTimeout(() => { if (!finished) child.kill("SIGKILL"); }, 1000);
    output.destroy();
  };
  const onAbort = () => stop();
  signal.addEventListener("abort", onAbort, { once: true });
  const promise = new Promise<void>((resolve, reject) => {
    child.stderr?.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-8000); });
    child.on("error", reject); output.on("error", reject); child.stdin?.on("error", reject);
    child.on("close", (code) => {
      finished = true;
      if (killTimer !== undefined) clearTimeout(killTimer);
      signal.removeEventListener("abort", onAbort);
      if (signal.aborted) reject(signal.reason ?? new DOMException("Cancelled", "AbortError"));
      else if (code !== 0) reject(new Error(`FFmpeg exited with code ${code}: ${stderr.trim()}`));
      else resolve();
    });
  });
  promise.catch(() => {});
  if (typeof input !== "string" && child.stdin) input.pipe(child.stdin);
  return { output, promise, stop };
}

async function withDeadline<T>(task: Promise<T>, timeoutMs: number, signal: AbortSignal, label: string): Promise<T> {
  signal.throwIfAborted();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: () => void = () => {};
  const limit = new Promise<never>((_resolve, reject) => {
    abort = () => reject(signal.reason ?? new DOMException("Cancelled", "AbortError"));
    signal.addEventListener("abort", abort, { once: true });
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
  });
  try { return await Promise.race([task, limit]); }
  finally { if (timer !== undefined) clearTimeout(timer); signal.removeEventListener("abort", abort); }
}
async function waitUntilReady(handle: ConnectionHandle, signal: AbortSignal): Promise<void> {
  while (!handle.ready) {
    signal.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      const abort = () => { clearTimeout(timer); reject(signal.reason); };
      const timer = setTimeout(() => { signal.removeEventListener("abort", abort); resolve(); }, 25);
      signal.addEventListener("abort", abort, { once: true });
    });
  }
  signal.throwIfAborted();
}
const owners = new WeakMap<GatewayClient, DMStreamer>();

export class DMStreamer extends EventEmitter {
  private readonly timeoutMs: number;
  private readonly factory: EngineFactory;
  private readonly mediaFactory: MediaFactory;
  private gateway: CallGateway | null = null;
  private engine: CallEngine | null = null;
  private session: AbortController | null = null;
  private playback: AbortController | null = null;
  private joining = false;
  private startingStream = false;
  private disposed = false;
  private currentChannel: string | null = null;
  private currentTarget: StreamTarget | null = null;
  constructor(public readonly client: GatewayClient, options: DMStreamerOptions = {}) {
    super();
    this.timeoutMs = numberInRange(options.timeoutMs ?? 15000, 100, 120000, "timeoutMs");
    this.factory = options.engineFactory ?? defaultEngineFactory;
    this.mediaFactory = options.mediaFactory ?? prepareMedia;
  }
  get state(): StreamState { return { channelId: this.currentChannel, playing: this.playback !== null, target: this.currentTarget }; }
  async joinCall(channel: string | CallChannel, options: { signal?: AbortSignal } = {}): Promise<ConnectionHandle> {
    this.ensureUsable();
    const channelId = resolveChannelId(channel);
    if (!this.client.user?.id) throw new Error("Log in before joining a call");
    options.signal?.throwIfAborted();
    if (this.joining || this.startingStream || this.playback) throw new Error("Another call operation is active");
    if (this.currentChannel) {
      if (channelId === this.currentChannel && this.engine?.voiceConnection?.webRtcConn.ready) return this.engine.voiceConnection.webRtcConn;
      throw new Error("Leave the current call before joining another one");
    }
    const owner = owners.get(this.client);
    if (owner && owner !== this) throw new Error("This client already has an active DMStreamer");
    owners.set(this.client, this);
    this.joining = true;
    this.session = new AbortController();
    const session = this.session;
    const signal = options.signal ? AbortSignal.any([session.signal, options.signal]) : session.signal;
    this.gateway = new CallGateway(this.client, channelId);
    try {
      const factoryTask = this.factory(this.gateway).then((engine) => {
        if (signal.aborted || this.session !== session) { engine.leaveVoice(); throw signal.reason ?? new DOMException("Cancelled", "AbortError"); }
        this.engine = engine; return engine;
      });
      const engine = await withDeadline(factoryTask, this.timeoutMs, signal, "Engine loading");
      this.client.ws.broadcast({ op: 13, d: { channel_id: channelId } });
      const handle = await withDeadline(engine.joinVoice(null, channelId), this.timeoutMs, signal, "Call connection");
      await withDeadline(waitUntilReady(handle, signal), this.timeoutMs, signal, "Call media connection");
      signal.throwIfAborted(); this.currentChannel = channelId; this.emit("callReady", this.state); return handle;
    } catch (cause) { this.releaseCall(); throw cause; }
    finally { this.joining = false; }
  }
  async createStream(options: { signal?: AbortSignal } = {}): Promise<ConnectionHandle> {
    this.ensureUsable();
    if (this.startingStream || this.joining) throw new Error("Another call operation is active");
    const engine = this.requireEngine();
    const session = this.session;
    if (!session) throw new Error("No active call session");
    const signal = options.signal ? AbortSignal.any([session.signal, options.signal]) : session.signal;
    signal.throwIfAborted();
    const existing = engine.voiceConnection?.streamConnection?.webRtcConn;
    if (existing?.ready) return existing;
    this.startingStream = true;
    try {
      const handle = await withDeadline(engine.createStream(), this.timeoutMs, signal, "Screen share connection");
      await withDeadline(waitUntilReady(handle, signal), this.timeoutMs, signal, "Screen share media connection");
      signal.throwIfAborted(); this.emit("streamReady", this.state); return handle;
    } catch (cause) { session.abort(cause); this.releaseCall(); throw cause; }
    finally { this.startingStream = false; }
  }
  async play(input: MediaInput, options: MediaOptions = {}): Promise<void> {
    this.ensureUsable();
    const mediaOptions = normalizeMediaOptions(options);
    if (typeof input === "string" && !input.trim()) throw new Error("Media input must not be empty");
    if (this.playback || this.joining || this.startingStream) throw new Error("Another call operation is active");
    const engine = this.requireEngine();
    const session = this.session;
    if (!session) throw new Error("No active call session");
    options.signal?.throwIfAborted();
    const playback = new AbortController(); this.playback = playback;
    const signals = [session.signal, playback.signal]; if (options.signal) signals.push(options.signal);
    const signal = AbortSignal.any(signals);
    const target = mediaOptions.target; this.currentTarget = target;
    let prepared: PreparedMedia | null = null;
    let removeAbort: () => void = () => {};
    try {
      if (target === "screen") await this.createStream({ signal }); else engine.signalVideo(true);
      signal.throwIfAborted();
      prepared = this.mediaFactory(input, mediaOptions, signal); prepared.promise.catch(() => {});
      const encodingFailure = prepared.promise.then(() => new Promise<never>(() => {}));
      const mediaTask = engine.play(prepared.output, target, signal);
      const cancelled = new Promise<never>((_resolve, reject) => {
        const abort = () => reject(signal.reason ?? new DOMException("Cancelled", "AbortError"));
        signal.addEventListener("abort", abort, { once: true });
        removeAbort = () => signal.removeEventListener("abort", abort);
      });
      this.emit("playbackStart", this.state);
      await Promise.race([mediaTask, encodingFailure, cancelled]);
      signal.throwIfAborted();
      await Promise.race([prepared.promise, cancelled]);
    } catch (cause) { playback.abort(cause); throw cause; }
    finally {
      removeAbort(); prepared?.stop();
      if (target === "screen") engine.stopStream(); else engine.signalVideo(false);
      if (this.playback === playback) this.playback = null;
      this.currentTarget = null; this.emit("playbackEnd", this.state);
    }
  }
  async stream(channel: string | CallChannel, input: MediaInput, options: MediaOptions = {}): Promise<void> {
    this.ensureUsable(); normalizeMediaOptions(options);
    if (this.currentChannel || this.joining || this.playback) throw new Error("Leave the current call before using stream()");
    await this.joinCall(channel, options.signal ? { signal: options.signal } : {});
    try { await this.play(input, options); } finally { this.leaveCall(); }
  }
  stopStream(): void {
    if (this.startingStream && !this.playback) { this.releaseCall(); return; }
    this.playback?.abort(new DOMException("Playback stopped", "AbortError"));
    this.engine?.stopStream(); this.engine?.signalVideo(false);
  }
  leaveCall(): void { this.releaseCall(); }
  destroy(): void { if (this.disposed) return; this.releaseCall(); this.disposed = true; this.removeAllListeners(); }
  private ensureUsable(): void { if (this.disposed) throw new Error("DMStreamer has been destroyed"); }
  private requireEngine(): CallEngine {
    if (!this.currentChannel || !this.engine?.voiceConnection?.webRtcConn.ready) throw new Error("Join a DM or Group DM call before starting playback");
    return this.engine;
  }
  private releaseCall(): void {
    this.session?.abort(new DOMException("Call closed", "AbortError"));
    this.playback?.abort(new DOMException("Call closed", "AbortError"));
    this.engine?.stopStream(); this.engine?.leaveVoice(); this.gateway?.destroy();
    this.gateway = null; this.engine = null; this.session = null; this.currentChannel = null;
    if (owners.get(this.client) === this) owners.delete(this.client);
  }
}
