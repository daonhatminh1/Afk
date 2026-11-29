// Tiến trình giám sát: chạy bot.js, tự dựng lại khi bot sập hoặc bị đơ.
// Nhờ vậy lỗi của bot không làm hao lượt khởi động lại của Railway.
const { fork } = require('child_process');
const path = require('path');

const CONFIG_ERROR = 78; // bot.js báo cấu hình sai
const MINUTE = 60_000;
const BEAT_LIMIT = 3 * MINUTE;

let child = null;
let stopping = false;
let quickCrashes = 0;

function start() {
  if (stopping) return;
  const startedAt = Date.now();
  let lastBeat = Date.now();
  let finished = false;

  const proc = fork(path.join(__dirname, 'bot.js'));
  child = proc;

  const watch = setInterval(() => {
    if (Date.now() - lastBeat > BEAT_LIMIT) {
      console.error('[giám sát] Bot không phản hồi, buộc khởi động lại');
      proc.kill('SIGKILL');
    }
  }, 30_000);

  function onEnd(code, signal) {
    if (finished) return;
    finished = true;
    clearInterval(watch);
    child = null;
    if (stopping) process.exit(0);
    if (code === CONFIG_ERROR) process.exit(1);

    // Sập liên tục thì giãn dần: 5, 10, 20... tối đa 5 phút
    quickCrashes = Date.now() - startedAt > 10 * MINUTE ? 1 : quickCrashes + 1;
    const delay = Math.min(5_000 * 2 ** (quickCrashes - 1), 5 * MINUTE);
    console.error(`[giám sát] Bot dừng (${signal ?? code}). Chạy lại sau ${delay / 1000} giây`);
    setTimeout(start, delay);
  }

  proc.on('message', () => {
    lastBeat = Date.now();
  });
  proc.on('error', (err) => {
    console.error('[giám sát]', err.message);
    if (!proc.pid) onEnd(1, null); // không khởi chạy được
  });
  proc.on('exit', onEnd);
}

// Railway gửi SIGTERM khi deploy lại: chuyển tiếp cho bot rồi thoát
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    if (!child) process.exit(0);
    child.kill('SIGTERM');
    setTimeout(() => {
      child?.kill('SIGKILL');
      process.exit(0);
    }, 10_000);
  });
}

start();
