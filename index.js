// Bot Discord treo AFK trong voice - bản ổn định (v2)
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

const SECOND = 1_000;
const MINUTE = 60 * SECOND;

const CHECK_EVERY = 15 * SECOND; // kiểm tra định kỳ khi đang ổn
const READY_TIMEOUT = 30 * SECOND; // chờ voice kết nối
const MAX_RETRY_DELAY = MINUTE; // thử lại chậm nhất mỗi 60 giây
const GATEWAY_LIMIT = 10 * MINUTE; // mất kết nối Discord quá lâu thì khởi động lại
const HANG_LIMIT = 3 * MINUTE; // một lần kiểm tra bị treo quá lâu thì khởi động lại

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
});

let timer = null;
let checkingSince = null; // khác null: đang kiểm tra
let gatewayDownSince = Date.now(); // khác null: chưa nối được Discord
let failures = 0;
let stopping = false;
let hasSession = false;

function destroyConnection(connection) {
  if (connection && connection.state.status !== VoiceConnectionStatus.Destroyed) {
    connection.destroy();
  }
}

function schedule(delay) {
  if (stopping) return;
  clearTimeout(timer);
  timer = setTimeout(check, delay);
}

// Chỉ phản ứng sớm khi đang ổn định, để không phá nhịp giãn cách lúc đang lỗi
function checkSoon(delay) {
  if (failures === 0 && checkingSince === null) schedule(delay);
}

function createConnection(guild, channel) {
  console.log(`Đang vào kênh: ${channel.name}`);
  const connection = joinVoiceChannel({
    channelId: channel.id,
    guildId: guild.id,
    adapterCreator: guild.voiceAdapterCreator,
    selfDeaf: true,
    selfMute: true,
  });
  connection.on('error', (err) => console.error('Lỗi voice:', err.message));
  connection.on('stateChange', (oldState, newState) => {
    if (oldState.status === newState.status) return;
    console.log(`Voice: ${oldState.status} -> ${newState.status}`);
    // Cho thư viện 5 giây tự phục hồi trước khi can thiệp
    if (newState.status === VoiceConnectionStatus.Disconnected) checkSoon(5 * SECOND);
  });
  return connection;
}

async function ensureConnected() {
  const guild = await client.guilds.fetch(GUILD_ID);
  const channel = await guild.channels.fetch(VOICE_CHANNEL_ID);
  if (!channel?.isVoiceBased()) throw new Error('VOICE_CHANNEL_ID không phải kênh voice');

  const me = guild.members.me ?? (await guild.members.fetchMe());
  let connection = getVoiceConnection(guild.id);

  // Bị kick hoặc bị chuyển kênh: bỏ kết nối cũ
  if (connection && me.voice.channelId !== channel.id) {
    destroyConnection(connection);
    connection = undefined;
  }

  if (!connection || connection.state.status === VoiceConnectionStatus.Destroyed) {
    if (!channel.joinable) {
      throw new Error('Không vào được kênh: kiểm tra quyền View Channel, Connect, hoặc kênh đã đầy');
    }
    connection = createConnection(guild, channel);
  }

  if (connection.state.status !== VoiceConnectionStatus.Ready) {
    await entersState(connection, VoiceConnectionStatus.Ready, READY_TIMEOUT);
    console.log(`Đã vào voice: ${channel.name}`);
  }
}

async function check() {
  if (stopping || checkingSince !== null) return;

  // Đang mất kết nối Discord: giữ nguyên voice, chờ nối lại
  if (gatewayDownSince !== null || !client.isReady()) {
    schedule(CHECK_EVERY);
    return;
  }

  checkingSince = Date.now();
  let delay = CHECK_EVERY;
  try {
    await ensureConnected();
    failures = 0;
  } catch (err) {
    failures += 1;
    // 5s, 10s, 20s, 40s, rồi 60s
    delay = Math.min(5 * SECOND * 2 ** (failures - 1), MAX_RETRY_DELAY);
    console.error(`Lỗi lần ${failures}: ${err.message}. Thử lại sau ${delay / SECOND} giây`);
    const broken = getVoiceConnection(GUILD_ID);
    if (broken && broken.state.status !== VoiceConnectionStatus.Ready) destroyConnection(broken);
  } finally {
    checkingSince = null;
    schedule(delay);
  }
}

// Thoát với mã lỗi để Railway khởi động lại. Chỉ dùng khi không tự phục hồi được.
function restart(reason) {
  console.error(`Khởi động lại bot: ${reason}`);
  process.exit(1);
}

// Giám sát: bắt các trường hợp bot bị "đơ"
setInterval(() => {
  const now = Date.now();
  if (gatewayDownSince !== null && now - gatewayDownSince > GATEWAY_LIMIT) {
    restart('mất kết nối Discord quá 10 phút');
  }
  if (checkingSince !== null && now - checkingSince > HANG_LIMIT) {
    restart('kiểm tra voice bị treo');
  }
}, 30 * SECOND);

// Ghi trạng thái mỗi 10 phút để dễ theo dõi trong Logs
setInterval(() => {
  const status = getVoiceConnection(GUILD_ID)?.state.status ?? 'không có kết nối';
  console.log(`Trạng thái: voice=${status}, RAM=${Math.round(process.memoryUsage().rss / 1048576)}MB`);
}, 10 * MINUTE);

client.once(Events.ClientReady, () => {
  console.log(`Đăng nhập: ${client.user.tag}`);
  gatewayDownSince = null;
  schedule(0);
});

// Theo dõi kết nối tới Discord
function gatewayDown() {
  if (gatewayDownSince === null) {
    gatewayDownSince = Date.now();
    console.warn('Mất kết nối Discord, đang nối lại...');
  }
}
function gatewayUp() {
  gatewayDownSince = null;
}
client.on(Events.ShardReconnecting, gatewayDown);
client.on(Events.ShardDisconnect, gatewayDown);
client.on('raw', gatewayUp); // nhận được dữ liệu nghĩa là đã nối lại
client.on(Events.ShardResume, () => {
  gatewayUp();
  checkSoon(3 * SECOND);
});
client.on(Events.ShardReady, () => {
  gatewayUp();
  // Phiên mới (không resume được): kết nối voice cũ không còn tin được, tạo lại
  if (hasSession) {
    destroyConnection(getVoiceConnection(GUILD_ID));
    failures = 0;
    schedule(3 * SECOND);
  }
  hasSession = true;
});
client.on(Events.Invalidated, () => restart('phiên đăng nhập bị Discord huỷ'));

// Phản ứng nhanh khi bot bị kick / bị kéo đi
client.on(Events.VoiceStateUpdate, (oldState, newState) => {
  if (newState.id !== client.user.id || newState.guild.id !== GUILD_ID) return;
  if (oldState.channelId === VOICE_CHANNEL_ID && newState.channelId !== VOICE_CHANNEL_ID) {
    checkSoon(3 * SECOND);
  }
});

client.on(Events.Error, (err) => console.error('Lỗi client:', err.message));
client.on(Events.ShardError, (err) => console.error('Lỗi gateway:', err.message));
process.on('unhandledRejection', (err) => console.error('unhandledRejection:', err));
process.on('uncaughtException', (err) => {
  console.error(err);
  restart('lỗi không xử lý được');
});

// Railway gửi SIGTERM khi deploy lại
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    if (stopping) return;
    stopping = true;
    clearTimeout(timer);
    console.log('Đang tắt bot...');
    try {
      await client.destroy();
    } finally {
      process.exit(0);
    }
  });
}

client.login(DISCORD_TOKEN).catch((err) => {
  console.error('Đăng nhập thất bại (kiểm tra DISCORD_TOKEN):', err.message);
  // Chờ một chút để không dùng hết lượt khởi động lại quá nhanh
  setTimeout(() => process.exit(1), 30 * SECOND);
});
