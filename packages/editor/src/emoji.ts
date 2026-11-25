/**
 * 标准 GitHub / Unicode Emoji 短代码映射表与替换工具。
 *
 * - 仅替换明确收录的标准短代码（如 `:smiley:`、`:star:`、`:+1:`），
 *   不误改未知短代码（如 `:fa-star:`、`:editormd-logo:`）或时间格式（如 `12:30:00`）。
 * - 零外部运行时依赖，可安全供 `markdown.ts` 与 `clipboard-extension.ts` 共享。
 */

export const EMOJI_SHORTCODES: Readonly<Record<string, string>> = Object.freeze({
  // 表情与情绪
  smiley: "😃",
  smile: "😄",
  grinning: "😀",
  wink: "😉",
  blush: "😊",
  joy: "😂",
  heart_eyes: "😍",
  thinking: "🤔",
  sunglasses: "😎",
  cry: "😢",
  sob: "😭",
  angry: "😠",

  // 手势与肢体
  thumbsup: "👍",
  "+1": "👍",
  thumbsdown: "👎",
  "-1": "👎",
  clap: "👏",
  ok_hand: "👌",
  pray: "🙏",
  wave: "👋",
  muscle: "💪",
  point_right: "👉",
  point_left: "👈",
  point_up: "👆",
  point_down: "👇",

  // 星标、火焰与符号
  star: "⭐",
  star2: "🌟",
  sparkles: "✨",
  fire: "🔥",
  heart: "❤️",
  broken_heart: "💔",
  "100": "💯",
  zap: "⚡",
  boom: "💥",
  rocket: "🚀",
  tada: "🎉",
  confetti_ball: "🎊",
  trophy: "🏆",
  crown: "👑",
  gem: "💎",

  // 办公、文档与时间
  bulb: "💡",
  memo: "📝",
  book: "📖",
  books: "📚",
  bookmark: "🔖",
  link: "🔗",
  paperclip: "📎",
  pushpin: "📌",
  calendar: "📅",
  clock1: "🕐",
  clock2: "🕑",
  clock3: "🕒",
  clock4: "🕓",
  clock5: "🕔",
  clock6: "🕕",
  clock7: "🕖",
  clock8: "🕗",
  clock9: "🕘",
  clock10: "🕙",
  clock11: "🕚",
  clock12: "🕛",
  hourglass: "⌛",
  stopwatch: "⏱️",

  // 状态、对错与警示
  white_check_mark: "✅",
  heavy_check_mark: "✔️",
  ballot_box_with_check: "☑️",
  x: "❌",
  negative_squared_cross_mark: "❎",
  warning: "⚠️",
  no_entry: "⛔",
  prohibited: "🚫",
  question: "❓",
  exclamation: "❗",
  information_source: "ℹ️",

  // 方向箭头
  arrow_right: "➡️",
  arrow_left: "⬅️",
  arrow_up: "⬆️",
  arrow_down: "⬇️",

  // 开发、工具与安全
  gear: "⚙️",
  wrench: "🔧",
  hammer: "🔨",
  hammer_and_wrench: "🛠️",
  bug: "🐛",
  shield: "🛡️",
  lock: "🔒",
  unlock: "🔓",
  key: "🔑",
  mag: "🔍",

  // 通知、邮件、文件与图表
  bell: "🔔",
  mega: "📣",
  loudspeaker: "📢",
  speech_balloon: "💬",
  thought_balloon: "💭",
  email: "✉️",
  envelope: "✉️",
  inbox_tray: "📥",
  outbox_tray: "📤",
  package: "📦",
  file_folder: "📁",
  open_file_folder: "📂",
  page_facing_up: "📄",
  chart_with_upwards_trend: "📈",
  bar_chart: "📊",
  clipboard: "📋",

  // 设备、天气、饮食与其它
  computer: "💻",
  desktop_computer: "🖥️",
  globe_with_meridians: "🌐",
  cloud: "☁️",
  sunny: "☀️",
  umbrella: "☔",
  snowflake: "❄️",
  coffee: "☕",
  pizza: "🍕",
  beer: "🍺",
  eyes: "👀",

  // 旗帜、圆点、菱形与徽章
  checkered_flag: "🏁",
  triangular_flag_on_post: "🚩",
  red_circle: "🔴",
  orange_circle: "🟠",
  yellow_circle: "🟡",
  green_circle: "🟢",
  blue_circle: "🔵",
  purple_circle: "🟣",
  white_circle: "⚪",
  black_circle: "⚫",
  large_blue_diamond: "🔷",
  small_orange_diamond: "🔸",
  recycle: "♻️",
  new: "🆕",
  soon: "🔜",
  top: "🔝",
  free: "🆓",
  sos: "🆘",
});

const EMOJI_MAP = new Map<string, string>(Object.entries(EMOJI_SHORTCODES));

const EMOJI_SHORTCODE_RE = /:([a-z0-9_+-]+):/g;
const EMOJI_AT_START_RE = /^:([a-z0-9_+-]+):/;

/**
 * 在给定位置 `start`（要求 `text[start] === ":"`）尝试匹配一个已知标准 Emoji 短代码。
 * 供 Markdown 行内解析器逐字符扫描复用，天然避开转义 `\:smiley:`、行内代码、链接地址与数学公式。
 */
export function matchEmojiShortcode(text: string, start: number): { char: string; end: number } | null {
  if (text[start] !== ":") return null;
  const m = EMOJI_AT_START_RE.exec(text.slice(start));
  if (!m) return null;
  const char = EMOJI_MAP.get(m[1]!);
  if (char === undefined) return null;
  return { char, end: start + m[0].length };
}

/** 检查文本中是否包含至少一个已知标准 Emoji 短代码 */
export function hasEmojiShortcode(text: string): boolean {
  if (!text.includes(":")) return false;
  for (const m of text.matchAll(EMOJI_SHORTCODE_RE)) {
    if (EMOJI_MAP.has(m[1]!)) return true;
  }
  return false;
}

/**
 * 将纯文本中的已知标准 Emoji 短代码替换为对应 Unicode 字符。
 * 未知短代码（如 `:fa-star:`、`:editormd-logo:`）与时间戳（如 `12:30:00`）保持原样。
 */
export function replaceEmojiShortcodes(text: string): string {
  if (!text.includes(":")) return text;
  return text.replace(EMOJI_SHORTCODE_RE, (full, name: string) => EMOJI_MAP.get(name) ?? full);
}
