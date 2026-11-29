// Bot Discord treo AFK trong voice - v3: nhiều bot, lệnh bật/tắt mic và loa
const fs = require('fs');
const path = require('path');
const { Client, Events, GatewayIntentBits, Options, PermissionFlagsBits } = require('discord.js');
const {
  joinVoiceChannel,
  getVoiceConnection,
  entersState,
  VoiceConnectionStatus,
} = require('@discordjs/voice');

// ---------- Cấu hình ----------
const list = (value) => (value ?? '').replace(/["']/g, '').split(/[\s,;]+/).filter(Boolean);

const TOKENS = [...new Set([...list(process.env.DISCORD_TOKENS), ...list(process.env.DISCORD_TOKEN)])];
const GUILD_ID = list(process.env.GUILD_ID)[0];
const CHANNEL_IDS = list(process.env.VOICE_CHANNEL_ID); // 1 ID cho tất cả, hoặc mỗi bot 1 ID
const OWNER_IDS = list(process.env.OWNER_IDS); // để trống: ai có quyền Manage Server đều dùng được

if (!TOKENS.length || !GUILD_ID || !CHANNEL_IDS.length) {
  console.error('Thiếu biến môi trường: DISCORD_TOKENS, GUILD_ID hoặc VOICE_CHANNEL_ID');
  process.exit(78);
}

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const CHECK_EVERY = 15 * SECOND;
const READY_TIMEOUT = 30 * SECOND;
const MAX_RETRY_DELAY = MINUTE;
const GATEWAY_LIMIT = 10 * MINUTE;
const HANG_LIMIT = 3 * MINUTE;
const REBUILD_AFTER_FAILURES = 20;

const COMMANDS = {
  '!batmic': { mute: false },
  '!tatmic': { mute: true },
  '!batloa': { deaf: false },
  '!tatloa': { deaf: true },
};

const HELP = [
  '`!batmic` / `!tatmic`: bật / tắt mic',
  '`!batloa` / `!tatloa`: bật / tắt loa',
  '`!trangthai`: xem tình trạng các bot',
  'Muốn chỉ điều khiển vài bot: thêm tag, ví dụ `!tatmic @TênBot`',
].join('\n');

let stopping = false;

// ---------- Lưu trạng thái mic/loa ----------
const STATE_FILE = path.join(process.env.DATA_DIR || __dirname, 'state.json');
let saved = {};
try {
  saved = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) || {};
} catch {
  // chưa có file: dùng mặc định
}

function saveState() {
  try {
    fs.writeFileSync(`${STATE_FILE}.tmp`, JSON.stringify(saved));
    fs.renameSync(`${STATE_FILE}.tmp`, STATE_FILE);
  } catch (err) {
    console.warn('Không lưu được trạng thái:', err.message);
  }
}

function isAllowed(message) {
  if (OWNER_IDS.length) return OWNER_IDS.includes(message.author.id);
  return Boolean(message.member?.permissions.has(PermissionFlagsBits.ManageGuild));
}

// ---------- Mỗi bot được quản lý độc lập ----------
class Bot {
  constructor(index, token) {
    this.name = `Bot ${index + 1}`;
    this.group = `bot-${index}`; // bắt buộc khác nhau để các bot không giành kết nối
    this.token = token;
    this.channelId = CHANNEL_IDS[index] ?? CHANNEL_IDS[0];
    this.client = null;
    this.userId = null;
    this.useContent = true;
    this.dead = false;
    this.timer = null;
    this.rebuildTimer = null;
    this.checkingSince = null;
    this.gatewayDownSince = null;
    this.failures = 0;
    this.loginFailures = 0;
  }

  log(...args) {
    console.log(`[${this.name}]`, ...args);
  }

  get settings() {
    return { mute: true, deaf: true, ...saved[this.userId] };
  }

  get online() {
    return Boolean(this.client?.isReady()) && this.gatewayDownSince === null;
  }

  connection() {
    return getVoiceConnection(GUILD_ID, this.group);
  }

  destroyConnection() {
    const connection = this.connection();
    if (!connection || connection.state.status === VoiceConnectionStatus.Destroyed) return;
    try {
      connection.destroy();
    } catch (err) {
      this.log('Lỗi khi huỷ kết nối:', err.message);
    }
  }

  start() {
    if (stopping || this.dead) return;
    const intents = [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildVoiceStates,
      GatewayIntentBits.GuildMessages,
    ];
    if (this.useContent) intents.push(GatewayIntentBits.MessageContent);

    const client = new Client({
      intents,
      // không lưu tin nhắn để tiết kiệm RAM
      makeCache: Options.cacheWithLimits({ ...Options.DefaultMakeCacheSettings, MessageManager: 0 }),
    });
    this.client = client;
    this.gatewayDownSince = Date.now();
    let hasSession = false;

    // Bỏ qua sự kiện đến muộn từ client cũ
    const on = (event, handler) =>
      client.on(event, (...args) => {
        if (client === this.client && !stopping) handler(...args);
      });

    on(Events.ClientReady, () => {
      this.userId = client.user.id;
      this.gatewayDownSince = null;
      this.loginFailures = 0;
      this.log(`Đăng nhập: ${client.user.tag}`);
      this.schedule(0);
    });

    const down = () => {
      if (this.gatewayDownSince === null) {
        this.gatewayDownSince = Date.now();
        this.log('Mất kết nối Discord, đang nối lại...');
      }
    };
    const up = () => {
      this.gatewayDownSince = null;
    };
    on(Events.ShardReconnecting, down);
    on(Events.ShardDisconnect, (event) => {
      down();
      if (event?.code === 4014) this.disableContent();
    });
    on('raw', up);
    on(Events.ShardResume, () => {
      up();
      this.checkSoon(3 * SECOND);
    });
    on(Events.ShardReady, () => {
      up();
      // Phiên mới: kết nối voice cũ không còn tin được
      if (hasSession) {
        this.destroyConnection();
        this.failures = 0;
        this.schedule(3 * SECOND);
      }
      hasSession = true;
    });
    on(Events.Invalidated, () => this.rebuild('phiên đăng nhập bị huỷ'));

    on(Events.VoiceStateUpdate, (oldState, newState) => {
      if (newState.id !== client.user.id || newState.guild.id !== GUILD_ID) return;
      if (oldState.channelId === this.channelId && newState.channelId !== this.channelId) {
        this.checkSoon(3 * SECOND);
      }
    });

    on(Events.MessageCreate, (message) => {
      this.onMessage(message).catch((err) => this.log('Lỗi lệnh:', err.message));
    });

    client.on(Events.Error, (err) => this.log('Lỗi client:', err.message));
    client.on(Events.ShardError, (err) => this.log('Lỗi gateway:', err.message));

    client.login(this.token).catch((err) => {
      if (client !== this.client || stopping) return;
      if (err.code === 'TokenInvalid') {
        this.dead = true;
        this.log('TOKEN SAI. Sửa token rồi deploy lại. Các bot khác vẫn chạy.');
        Promise.resolve(client.destroy()).catch(() => {});
        return;
      }
      if (/disallowed intent/i.test(err.message)) {
        this.disableContent();
        return;
      }
      this.loginFailures += 1;
      const delay = Math.min(30 * SECOND * 2 ** (this.loginFailures - 1), 5 * MINUTE);
      this.log(`Đăng nhập lỗi: ${err.message}. Thử lại sau ${delay / SECOND} giây`);
      this.rebuild('đăng nhập lại', delay);
    });
  }

  // Chưa bật Message Content Intent: vẫn treo voice, chỉ không đọc được lệnh
  disableContent() {
    if (!this.useContent) return;
    this.useContent = false;
    this.log('CHƯA BẬT Message Content Intent: bot vẫn vào voice nhưng không nhận lệnh');
    this.rebuild('chạy không cần Message Content');
  }

  // Dựng lại riêng bot này, không ảnh hưởng bot khác
  rebuild(reason, delay = 5 * SECOND) {
    if (stopping || this.dead) return;
    this.log(`Dựng lại bot: ${reason}`);
    clearTimeout(this.timer);
    clearTimeout(this.rebuildTimer);
    this.destroyConnection();
    const old = this.client;
    this.client = null;
    this.checkingSince = null;
    this.failures = 0;
    Promise.resolve(old?.destroy()).catch(() => {});
    this.rebuildTimer = setTimeout(() => this.start(), delay);
  }

  schedule(delay) {
    if (stopping) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.check(), delay);
  }

  checkSoon(delay) {
    if (this.failures === 0 && this.checkingSince === null) this.schedule(delay);
  }

  createConnection(guild, channel) {
    this.log(`Đang vào kênh: ${channel.name}`);
    const { mute, deaf } = this.settings;
    const connection = joinVoiceChannel({
      group: this.group,
      channelId: channel.id,
      guildId: guild.id,
      adapterCreator: guild.voiceAdapterCreator,
      selfMute: mute,
      selfDeaf: deaf,
    });
    connection.on('error', (err) => this.log('Lỗi voice:', err.message));
    connection.on('stateChange', (oldState, newState) => {
      if (oldState.status === newState.status) return;
      this.log(`Voice: ${oldState.status} -> ${newState.status}`);
      if (newState.status === VoiceConnectionStatus.Disconnected) this.checkSoon(5 * SECOND);
    });
    return connection;
  }

  // Gửi trạng thái mic/loa lên Discord. Trả về true nếu gửi được ngay.
  applySettings() {
    const connection = this.connection();
    if (!connection || connection.state.status === VoiceConnectionStatus.Destroyed) return false;
    const { mute, deaf } = this.settings;
    const config = { channelId: this.channelId, selfMute: mute, selfDeaf: deaf };
    if (!this.online || connection.state.status !== VoiceConnectionStatus.Ready) {
      Object.assign(connection.joinConfig, config);
      return false;
    }
    return connection.rejoin(config);
  }

  async ensureConnected(client) {
    const guild = await client.guilds.fetch(GUILD_ID);
    const channel = await guild.channels.fetch(this.channelId);
    if (!channel?.isVoiceBased()) throw new Error('VOICE_CHANNEL_ID không phải kênh voice');
    const me = guild.members.me ?? (await guild.members.fetchMe());
    if (client !== this.client) return;

    let connection = this.connection();
    if (connection && me.voice.channelId !== channel.id) {
      this.destroyConnection();
      connection = undefined;
    }

    if (!connection || connection.state.status === VoiceConnectionStatus.Destroyed) {
      if (!channel.joinable) {
        const err = new Error('Không vào được kênh: kiểm tra quyền View Channel, Connect, hoặc kênh đầy');
        err.noRebuild = true;
        throw err;
      }
      connection = this.createConnection(guild, channel);
    }

    if (connection.state.status !== VoiceConnectionStatus.Ready) {
      await entersState(connection, VoiceConnectionStatus.Ready, READY_TIMEOUT);
      if (client === this.client) this.log(`Đã vào voice: ${channel.name}`);
      return;
    }

    // Trạng thái mic/loa bị lệch thì gửi lại
    const { mute, deaf } = this.settings;
    if (me.voice.selfMute !== mute || me.voice.selfDeaf !== deaf) this.applySettings();
  }

  async check() {
    const client = this.client;
    if (stopping || !client || this.checkingSince !== null) return;
    if (!this.online) {
      this.schedule(CHECK_EVERY);
      return;
    }

    this.checkingSince = Date.now();
    let delay = CHECK_EVERY;
    try {
      await this.ensureConnected(client);
      if (client === this.client) this.failures = 0;
    } catch (err) {
      if (client !== this.client) return;
      this.failures += 1;
      delay = Math.min(5 * SECOND * 2 ** (this.failures - 1), MAX_RETRY_DELAY);
      this.log(`Lỗi lần ${this.failures}: ${err.message}. Thử lại sau ${delay / SECOND} giây`);
      if (this.connection()?.state.status !== VoiceConnectionStatus.Ready) this.destroyConnection();
      if (!err.noRebuild && this.failures >= REBUILD_AFTER_FAILURES) {
        this.rebuild('voice lỗi quá nhiều lần');
      }
    } finally {
      // client đã bị thay thì không đụng vào trạng thái của bản mới
      if (client === this.client) {
        this.checkingSince = null;
        this.schedule(delay);
      }
    }
  }

  async onMessage(message) {
    if (message.author.bot || message.guildId !== GUILD_ID) return;
    const command = message.content.trim().toLowerCase().split(/\s+/)[0];
    const isControl = Object.hasOwn(COMMANDS, command);
    const isInfo = command === '!trangthai' || command === '!lenh';
    if ((!isControl && !isInfo) || !isAllowed(message)) return;

    if (isInfo) {
      // chỉ một bot trả lời để đỡ spam
      if (bots.find((bot) => bot.online && bot.useContent) !== this) return;
      const content = command === '!lenh' ? HELP : bots.map((bot) => bot.describe()).join('\n');
      await message.reply({ content: content.slice(0, 2000), allowedMentions: { parse: [], repliedUser: false } });
      return;
    }

    const targets = message.mentions.users.filter((user) => user.bot);
    if (targets.size > 0 && !targets.has(this.userId)) return;

    saved[this.userId] = { ...this.settings, ...COMMANDS[command] };
    saveState();
    // ✅ đã gửi lên Discord, ⏳ đã lưu và sẽ áp dụng khi vào lại voice
    await message.react(this.applySettings() ? '✅' : '⏳');
  }

  describe() {
    const { mute, deaf } = this.settings;
    const voice = this.dead
      ? 'token sai'
      : !this.online
        ? 'mất kết nối'
        : this.connection()?.state.status === VoiceConnectionStatus.Ready
          ? 'trong voice'
          : 'đang vào lại';
    return `${this.name}: ${voice} | mic ${mute ? 'tắt' : 'bật'} | loa ${deaf ? 'tắt' : 'bật'}`;
  }
}

const bots = TOKENS.map((token, index) => new Bot(index, token));
console.log(`Khởi động ${bots.length} bot`);
// Đăng nhập cách nhau 5 giây
bots.forEach((bot, index) => {
  bot.rebuildTimer = setTimeout(() => bot.start(), index * 5 * SECOND);
});

// Giám sát từng bot và báo cho index.js biết tiến trình còn sống
setInterval(() => {
  if (process.connected) process.send('beat');
  const now = Date.now();
  for (const bot of bots) {
    if (!bot.client || bot.dead) continue;
    if (bot.gatewayDownSince !== null && now - bot.gatewayDownSince > GATEWAY_LIMIT) {
      bot.rebuild('mất kết nối Discord quá 10 phút');
    } else if (bot.checkingSince !== null && now - bot.checkingSince > HANG_LIMIT) {
      bot.rebuild('kiểm tra voice bị treo');
    }
  }
}, 30 * SECOND);

setInterval(() => {
  for (const bot of bots) console.log(bot.describe());
  console.log(`RAM: ${Math.round(process.memoryUsage().rss / 1048576)}MB`);
}, 10 * MINUTE);

async function shutdown() {
  if (stopping) return;
  stopping = true;
  console.log('Đang tắt các bot...');
  for (const bot of bots) {
    clearTimeout(bot.timer);
    clearTimeout(bot.rebuildTimer);
  }
  setTimeout(() => process.exit(0), 5 * SECOND);
  await Promise.allSettled(bots.map(async (bot) => bot.client?.destroy()));
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('disconnect', shutdown); // tiến trình giám sát đã tắt

process.on('unhandledRejection', (err) => console.error('unhandledRejection:', err));
process.on('uncaughtException', (err) => {
  console.error('Lỗi không xử lý được:', err);
  process.exit(1); // index.js sẽ chạy lại
});
