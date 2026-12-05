import { Client } from '@lng2004/discord.js-selfbot-v13';
import { DMStreamer } from 'finesse14-discord-video-stream';

const token = process.env.DISCORD_TOKEN;
const channelId = process.env.DISCORD_CHANNEL_ID;
const mediaPath = process.env.MEDIA_PATH || './video.mp4';
if (!token || !channelId) throw new Error('Set DISCORD_TOKEN and DISCORD_CHANNEL_ID');

const client = new Client();
const streamer = new DMStreamer(client);
const controller = new AbortController();
process.once('SIGINT', () => { controller.abort(); streamer.destroy(); client.destroy(); });
client.once('ready', async () => {
  try {
    const channel = await client.channels.fetch(channelId);
    if (!channel || !['DM', 'GROUP_DM'].includes(channel.type)) throw new Error('Select a DM or Group DM channel');
    await streamer.stream(channel, mediaPath, { signal: controller.signal });
  } catch (error) {
    if (!controller.signal.aborted) { console.error(error); process.exitCode = 1; }
  } finally {
    streamer.destroy();
    client.destroy();
  }
});
await client.login(token);
