# finesse14

Experimental Discord DM and Group DM screen-share and camera streaming helpers.

This package **wraps `@dank074/discord-video-stream@7.0.0`**. It is not an independent replacement, is not dependency-free, and does not remove native dependencies. FFmpeg prepares video/audio; the upstream engine handles WebRTC, RTP, DAVE end-to-end encryption, transport encryption, and media pacing. No raw cryptography or account tokens are included.

Discord user-account automation is not supported by Discord and can lead to account restrictions. Only use accounts and calls you are authorized to access. The protocol is unofficial and can change without notice. No badge, invisibility, anti-detection, or unrestricted account functionality is provided.

## Requirements

- Node.js 22.4 or newer.
- FFmpeg on PATH with the encoder for your selected codec and libopus. Set `FFMPEG_PATH` before starting Node if needed.
- A platform supported by the upstream native dependencies: node-datachannel, node-av, sharp, and DAVE.
- A logged-in `@lng2004/discord.js-selfbot-v13` client. Its current user must be a member of the target DM or Group DM.
- UDP/network access permitted by the host.

**Termux/Android and ARM64 are not guaranteed.** This release does not resolve their native-addon incompatibilities. Supported OS/CPU combinations depend on upstream packages.

## Install from the provided tarball

```sh
npm install ./finesse14-0.1.0.tgz @lng2004/discord.js-selfbot-v13
```

After you publish the package:

```sh
npm install finesse14 @lng2004/discord.js-selfbot-v13
```

## Stream an MP4 into a DM or Group DM call

```js
import { Client } from '@lng2004/discord.js-selfbot-v13';
import { DMStreamer } from 'finesse14';

const client = new Client();
const streamer = new DMStreamer(client);
const channelId = process.env.DISCORD_CHANNEL_ID;
const token = process.env.DISCORD_TOKEN;

if (!channelId || !token) throw new Error('Set DISCORD_CHANNEL_ID and DISCORD_TOKEN');

client.once('ready', async () => {
  try {
    const channel = await client.channels.fetch(channelId);
    if (!channel || !['DM', 'GROUP_DM'].includes(channel.type)) {
      throw new Error('Select an existing DM or Group DM channel');
    }
    await streamer.stream(channel, './video.mp4', {
      width: 1280,
      height: 720,
      fps: 30,
      includeAudio: true,
    });
  } catch (error) {
    console.error(error);
  } finally {
    streamer.destroy();
    client.destroy();
  }
});

await client.login(token);
```

Use the **conversation/channel ID**, not a user ID, a guild voice channel ID, or a conversation name. If you have a user object, use the client library to create/fetch its DM, then pass that channel to `joinCall`.

The library joins an existing call channel and does not automatically ring recipients. Participants still need to join and view the stream.

## Camera mode

```js
await streamer.joinCall(channelId);
try {
  await streamer.play('./video.mp4', { target: 'camera', includeAudio: true });
} finally {
  streamer.leaveCall();
}
```

Camera mode sends the supplied media as the call's camera track; it does not open a physical camera by itself.

## Still image

```js
const controller = new AbortController();
setTimeout(() => controller.abort(), 10000);
try {
  await streamer.stream(channelId, './image.png', {
    isImage: true,
    includeAudio: false,
    signal: controller.signal,
  });
} catch (error) {
  if (!controller.signal.aborted) throw error;
}
```

Image input loops until cancelled. H264 is the default video codec. There is no fabricated audio track.

## CommonJS

```js
const { DMStreamer } = require('finesse14');
const streamer = new DMStreamer(loggedInClient);
```

Both ESM and CommonJS import without loading native streaming dependencies. The engine loads when a call is joined.

## API

- `new DMStreamer(client, { timeoutMs: 15000 })`
- `joinCall(channelOrId, { signal? })` — joins a DM/Group DM and waits for connected media, not only gateway acknowledgement.
- `createStream({ signal? })` — starts a screen share; reuses an already connected stream.
- `play(input, options?)` — plays in the current call, stopping video when finished and keeping the call joined.
- `stream(channelOrId, input, options?)` — joins, plays, and leaves, including on failure.
- `stopStream()` — aborts playback; its promise rejects with an abort error.
- `leaveCall()` — closes the call and aborts pending work.
- `destroy()` — closes resources and prevents reuse.
- `state` — `{ channelId, playing, target }`.

`input` accepts a filename, FFmpeg-supported URL, or Node readable stream. There is no shell execution. Provide only trusted input sources.

Media options: `target` (`screen`/`camera`), `width` (default 1280), `height` (720), `fps` (30), `videoCodec` (`H264`, `H265`, `VP8`, `VP9`, `AV1`), `bitrateVideo` (2500 kbps), `bitrateVideoMax` (4000 kbps), `bitrateAudio` (128 kbps), `includeAudio`, `isImage`, and `signal`.

Dimensions must be even integers. Frame rate is 1–60; video bitrate is 64–20000 kbps, and maximum bitrate must not be below the average. H264/libx264 is recommended; other codecs require matching FFmpeg and receiver support.

Events: `callReady`, `streamReady`, `playbackStart`, `playbackEnd`. Failures reject promises rather than emitting an unhandled `error` event.

Only one active call/playback is allowed per client. Separate authorized clients may run concurrently. Concurrent attempts on the same client reject. `engineFactory` and `mediaFactory` are advanced adapters for testing/custom integrations and are not needed for normal use.

## Build and publish

The source ZIP excludes dependencies and generated build output.

```sh
npm install
npm run check
npm test
npm run build
npm pack
npm login
npm publish --access public
```

`prepack` runs checks, tests, and builds automatically. Review `package.json`, license, and README before publishing. The npm name may be taken by someone else before you publish; rename it or use your npm scope if necessary. This archive has not been published on your behalf.

## Verification status

Tests exercise DM and Group DM validation, gateway event filtering, call/media readiness, timeout cleanup, cancellation, repeated playback, and concurrency using a fake gateway/engine. The media test uses real FFmpeg output and ffprobe. ESM/CommonJS builds and the packed module are checked separately.

**Live Discord DM/Group DM rendering and delivery were not verified.** No Discord credentials were supplied. Local FFmpeg tests do not prove a remote participant sees the stream, and no permanent compatibility or zero-vulnerability guarantee is made.

## Upstream attribution

Discord media transport is supplied by `@dank074/discord-video-stream` (ISC license): https://github.com/dank074/Discord-video-stream . Its dependencies retain their respective licenses. This wrapper's original code is MIT licensed.
