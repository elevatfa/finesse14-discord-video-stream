import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { CallGateway, DMStreamer, normalizeMediaOptions, prepareMedia, resolveChannelId, callStreamKey, type CallEngine, type ConnectionHandle, type GatewayClient, type GatewayPacket, type MediaFactory, type StreamTarget } from "../src/index.js";

const CHANNEL = "123456789012345678";
const OTHER = "223456789012345678";
const USER = "323456789012345678";
class Client extends EventEmitter implements GatewayClient {
  user = { id: USER }; token = null;
  packets: { op: number; d: unknown }[] = [];
  ws = { broadcast: (packet: { op: number; d: unknown }) => { this.packets.push(packet); } };
}
class Engine implements CallEngine {
  voiceConnection: { webRtcConn: ConnectionHandle; streamConnection?: { webRtcConn: ConnectionHandle } } | undefined;
  joins: Array<[null, string]> = []; streams = 0; leaves = 0; stops = 0;
  camera: boolean[] = []; targets: StreamTarget[] = [];
  holdJoin = false; ready = true; holdPlay = false;
  async joinVoice(guild: null, id: string): Promise<ConnectionHandle> {
    this.joins.push([guild, id]); const handle = { ready: this.ready };
    this.voiceConnection = { webRtcConn: handle };
    return this.holdJoin ? new Promise(() => {}) : handle;
  }
  async createStream(): Promise<ConnectionHandle> {
    this.streams++; const handle = { ready: true };
    if (this.voiceConnection) this.voiceConnection.streamConnection = { webRtcConn: handle };
    return handle;
  }
  stopStream(): void { this.stops++; if (this.voiceConnection) delete this.voiceConnection.streamConnection; }
  leaveVoice(): void { this.leaves++; this.voiceConnection = undefined; }
  signalVideo(enabled: boolean): void { this.camera.push(enabled); }
  async play(_output: PassThrough, target: StreamTarget, signal: AbortSignal): Promise<void> {
    this.targets.push(target);
    if (this.holdPlay) await new Promise<void>((_resolve, reject) => {
      if (signal.aborted) reject(signal.reason);
      else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  }
}
function setup() {
  const client = new Client(); const engine = new Engine();
  let stopped = 0; let fail = false;
  const mediaFactory: MediaFactory = () => ({ output: new PassThrough(), promise: fail ? Promise.reject(new Error("Encoding failed")) : Promise.resolve(), stop: () => { stopped++; } });
  const streamer = new DMStreamer(client, { timeoutMs: 100, engineFactory: async () => engine, mediaFactory });
  return { client, engine, streamer, stopped: () => stopped, fail: () => { fail = true; } };
}

test("DM channels resolve without a guild ID", () => {
  assert.equal(resolveChannelId({ id: CHANNEL, type: "DM" }), CHANNEL);
  assert.equal(resolveChannelId({ id: CHANNEL, type: 1 }), CHANNEL);
});
test("Group DM channels resolve without a guild ID", () => {
  assert.equal(resolveChannelId({ id: CHANNEL, type: "GROUP_DM" }), CHANNEL);
  assert.equal(resolveChannelId({ id: CHANNEL, type: 3 }), CHANNEL);
});
test("guild IDs are rejected and stream keys are call-specific", () => {
  assert.throws(() => resolveChannelId({ id: CHANNEL, guildId: OTHER }));
  assert.equal(callStreamKey(CHANNEL, USER), `call:${CHANNEL}:${USER}`);
});
test("media options preserve concrete values and reject invalid video dimensions", () => {
  const o = normalizeMediaOptions({ width: 640, height: 360, fps: 15, bitrateVideo: 1000 });
  assert.equal(o.width, 640); assert.equal(o.height, 360); assert.equal(o.fps, 15); assert.equal(o.bitrateVideo, 1000);
  assert.throws(() => normalizeMediaOptions({ width: 1279 }));
  assert.throws(() => normalizeMediaOptions({ fps: NaN }));
  assert.throws(() => normalizeMediaOptions({ bitrateVideo: 5000, bitrateVideoMax: 3000 }));
});
test("image playback does not invent an audio track", () => {
  const o = normalizeMediaOptions({ isImage: true }); assert.equal(o.includeAudio, false); assert.equal(o.isImage, true);
});
test("gateway normalizes DM server events and excludes unrelated calls", () => {
  const client = new Client(); const gateway = new CallGateway(client, CHANNEL); const events: GatewayPacket[] = [];
  gateway.on("raw", (packet) => events.push(packet));
  client.emit("raw", { t: "VOICE_SERVER_UPDATE", d: { channel_id: CHANNEL } });
  client.emit("raw", { t: "VOICE_SERVER_UPDATE", d: { channel_id: OTHER } });
  client.emit("raw", { t: "VOICE_STATE_UPDATE", d: { channel_id: CHANNEL, user_id: OTHER } });
  client.emit("raw", { t: "STREAM_CREATE", d: { stream_key: `guild:${OTHER}:${CHANNEL}:${USER}` } });
  client.emit("raw", { t: "STREAM_CREATE", d: { stream_key: callStreamKey(CHANNEL, USER) } });
  assert.equal(events.length, 2); assert.deepEqual(events[0]?.d, { channel_id: CHANNEL, guild_id: null });
  gateway.destroy(); assert.equal(client.listenerCount("raw"), 0);
});
test("join and screen playback use the DM channel and clean up media", async () => {
  const s = setup(); await s.streamer.joinCall(CHANNEL); await s.streamer.play("video.mp4");
  assert.deepEqual(s.engine.joins, [[null, CHANNEL]]); assert.equal(s.engine.streams, 1); assert.deepEqual(s.engine.targets, ["screen"]);
  assert.equal(s.stopped(), 1); assert.equal(s.streamer.state.channelId, CHANNEL); assert.equal(s.streamer.state.playing, false);
  s.streamer.destroy(); assert.equal(s.client.listenerCount("raw"), 0); assert.equal(s.engine.leaves, 1);
});
test("camera playback uses the joined Group DM call", async () => {
  const s = setup(); await s.streamer.joinCall({ id: CHANNEL, type: "GROUP_DM" }); await s.streamer.play("video.mp4", { target: "camera" });
  assert.equal(s.engine.streams, 0); assert.deepEqual(s.engine.camera, [true, false]); s.streamer.destroy();
});
test("one-shot streaming leaves the call and supports repeated playback", async () => {
  const s = setup(); for (let i = 0; i < 3; i++) await s.streamer.stream(CHANNEL, "video.mp4");
  assert.equal(s.engine.streams, 3); assert.equal(s.engine.leaves, 3); assert.equal(s.client.listenerCount("raw"), 0); assert.equal(s.streamer.state.channelId, null);
});
test("same-client concurrency rejects and independent clients can stream together", async () => {
  const a = setup(); const b = setup(); await a.streamer.joinCall(CHANNEL);
  const duplicate = new DMStreamer(a.client, { engineFactory: async () => a.engine });
  await assert.rejects(duplicate.joinCall(OTHER)); a.streamer.leaveCall();
  await Promise.all([a.streamer.stream(CHANNEL, "video.mp4"), b.streamer.stream(OTHER, "video.mp4")]);
  assert.equal(a.engine.streams, 1); assert.equal(b.engine.streams, 1); duplicate.destroy();
});
test("call acknowledgement timeout releases listeners and resources", async () => {
  const s = setup(); s.engine.holdJoin = true; await assert.rejects(s.streamer.joinCall(CHANNEL));
  assert.equal(s.engine.leaves, 1); assert.equal(s.client.listenerCount("raw"), 0);
  s.engine.holdJoin = false; await s.streamer.joinCall(CHANNEL); s.streamer.destroy();
});
test("disconnected media never reports a ready call", async () => {
  const s = setup(); s.engine.ready = false; await assert.rejects(s.streamer.joinCall(CHANNEL));
  assert.equal(s.streamer.state.channelId, null); assert.equal(s.client.listenerCount("raw"), 0);
});
test("stop cancels playback and overlapping media is rejected", async () => {
  const s = setup(); s.engine.holdPlay = true; await s.streamer.joinCall(CHANNEL);
  const started = new Promise<void>((resolve) => s.streamer.once("playbackStart", () => resolve()));
  const play = s.streamer.play("video.mp4"); const ended = assert.rejects(play); await started;
  await assert.rejects(s.streamer.play("other.mp4")); s.streamer.stopStream(); await ended;
  assert.equal(s.streamer.state.playing, false); assert.equal(s.stopped(), 1); s.streamer.destroy();
});
test("failed encoding rejects and cleans up", async () => {
  const s = setup(); s.engine.holdPlay = true; s.fail(); await s.streamer.joinCall(CHANNEL);
  await assert.rejects(s.streamer.play("broken.mp4")); assert.equal(s.stopped(), 1); s.streamer.destroy();
});
test("pre-cancelled joins create no listeners", async () => {
  const s = setup(); const controller = new AbortController(); controller.abort();
  await assert.rejects(s.streamer.joinCall(CHANNEL, { signal: controller.signal }));
  assert.equal(s.client.listenerCount("raw"), 0); assert.equal(s.engine.joins.length, 0);
});
test("late engine creation after timeout is cleaned up", async () => {
  const client = new Client(); const engine = new Engine(); let finish: ((e: Engine) => void) | undefined;
  const streamer = new DMStreamer(client, { timeoutMs: 100, engineFactory: () => new Promise((resolve) => { finish = resolve; }) });
  await assert.rejects(streamer.joinCall(CHANNEL)); finish?.(engine); await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(engine.leaves, 1); assert.equal(client.listenerCount("raw"), 0);
});
test("real FFmpeg encodes H264 video plus Opus audio at the requested dimensions", { timeout: 20000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "finesse14-media-"));
  try {
    const source = join(dir, "source.mp4"); const destination = join(dir, "out.nut");
    execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=size=320x240:rate=15:duration=0.4", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=0.4", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", source]);
    const media = prepareMedia(source, normalizeMediaOptions({ width: 640, height: 360, fps: 15 }), new AbortController().signal);
    const chunks: Buffer[] = []; for await (const chunk of media.output) chunks.push(Buffer.from(chunk)); await media.promise;
    await writeFile(destination, Buffer.concat(chunks));
    const result = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_streams", "-of", "json", destination], { encoding: "utf8" })) as { streams: Array<{ codec_name: string; width?: number; height?: number }> };
    const video = result.streams.find((s) => s.codec_name === "h264"); const audio = result.streams.find((s) => s.codec_name === "opus");
    assert.equal(video?.width, 640); assert.equal(video?.height, 360); assert.ok(audio);
    assert.ok((await readFile(destination)).length > 1000);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
