// Bot Discord treo AFK trong voice, tự vào lại khi bị rớt / bị kick / bị kéo sang kênh khác
const { Client, Events, GatewayIntentBits } = require('discord.js');
const {
  joinVoiceChannel,
  getVoiceConnection,
  entersState,
  VoiceConnectionStatus,
} = require('@discordjs/voice');

const { DISCORD_TOKEN, GUILD_ID, VOICE_CHANNEL_ID } = process.env;

for (const [name, value] of Object.entries({ DISCORD_TOKEN, GUILD_ID, VOICE_CHANNEL_ID })) {
  if (!value) {
    console.error(`Thiếu biến môi trường: ${name}`);
    process.exit(1);
  }
}

const CHECK_EVERY_MS = 15_000; // kiểm tra mỗi 15 giây
const READY_TIMEOUT_MS = 30_000; // chờ kết nối voice tối đa 30 giây

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
});

let busy = false;

function destroyConnection(connection) {
  if (connection && connection.state.status !== VoiceConnectionStatus.Destroyed) {
    connection.destroy();
  }
}

// Đảm bảo bot đang ở đúng kênh voice, nếu không thì vào lại
async function ensureConnected() {
  if (busy || !client.isReady()) return;
  busy = true;

  try {
    const guild = await client.guilds.fetch(GUILD_ID);
    const channel = await guild.channels.fetch(VOICE_CHANNEL_ID);
    if (!channel?.isVoiceBased()) {
      throw new Error('VOICE_CHANNEL_ID không phải kênh voice');
    }

    let connection = getVoiceConnection(guild.id);
    const me = guild.members.me ?? (await guild.members.fetchMe());

    // Bị kick hoặc bị chuyển kênh: bỏ kết nối cũ
    if (connection && me.voice.channelId !== channel.id) {
      destroyConnection(connection);
      connection = undefined;
    }

    if (!connection || connection.state.status === VoiceConnectionStatus.Destroyed) {
      console.log(`Đang vào kênh: ${channel.name}`);
      connection = joinVoiceChannel({
        channelId: channel.id,
        guildId: guild.id,
        adapterCreator: guild.voiceAdapterCreator,
        selfDeaf: true,
        selfMute: true,
      });
      connection.on('error', (err) => console.error('Lỗi voice:', err.message));
      connection.on('stateChange', (oldState, newState) => {
        if (oldState.status !== newState.status) {
          console.log(`Voice: ${oldState.status} -> ${newState.status}`);
        }
      });
    }

    if (connection.state.status !== VoiceConnectionStatus.Ready) {
      await entersState(connection, VoiceConnectionStatus.Ready, READY_TIMEOUT_MS);
      console.log(`Đã vào voice: ${channel.name}`);
    }
  } catch (err) {
    console.error('Chưa kết nối được, sẽ thử lại:', err.message);
    // Chỉ huỷ kết nối đang hỏng, giữ nguyên kết nối đang chạy tốt
    const broken = getVoiceConnection(GUILD_ID);
    if (broken?.state.status !== VoiceConnectionStatus.Ready) destroyConnection(broken);
  } finally {
    busy = false;
  }
}

client.once(Events.ClientReady, () => {
  console.log(`Đăng nhập: ${client.user.tag}`);
  ensureConnected();
  setInterval(ensureConnected, CHECK_EVERY_MS);
});

// Phản ứng nhanh khi bot bị kick / bị kéo đi
client.on(Events.VoiceStateUpdate, (oldState, newState) => {
  if (newState.id !== client.user.id || newState.guild.id !== GUILD_ID) return;
  if (newState.channelId !== VOICE_CHANNEL_ID) {
    setTimeout(ensureConnected, 3_000);
  }
});

// Không để lỗi lặt vặt làm sập bot
client.on(Events.Error, (err) => console.error('Lỗi client:', err.message));
process.on('unhandledRejection', (err) => console.error('unhandledRejection:', err));

// Railway gửi SIGTERM khi deploy lại
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    console.log('Đang tắt bot...');
    await client.destroy();
    process.exit(0);
  });
}

client.login(DISCORD_TOKEN).catch((err) => {
  console.error('Đăng nhập thất bại (kiểm tra DISCORD_TOKEN):', err.message);
  process.exit(1);
});
