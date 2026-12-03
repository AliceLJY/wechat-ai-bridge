// 文件引用保护
// 防止 Telegram 将 README.md / main.go / setup.py 等文件名自动识别为域名链接
// 参考: Claude-to-IM markdown/telegram.ts FILE_EXTENSIONS_WITH_TLD

const FILE_EXTENSIONS_WITH_TLD = new Set([
  "md",  // Markdown → Moldova (.md)
  "go",  // Go → (no TLD but Telegram still auto-links)
  "py",  // Python → Paraguay (.py)
  "pl",  // Perl → Poland (.pl)
  "sh",  // Shell → Saint Helena (.sh)
  "am",  // Automake → Armenia (.am)
  "at",  // Assembly → Austria (.at)
  "be",  // Backend → Belgium (.be)
  "cc",  // C++ → Cocos Islands (.cc)
  "rs",  // Rust → Serbia (.rs)
  "is",  // Iceland → also common filenames
  "io",  // IO → British Indian Ocean Territory
  "in",  // India → common in config files
  "me",  // Montenegro → README.me etc
  "to",  // Tonga → config.to etc
  "do",  // Dominican Republic → Makefile.do etc
]);

// 匹配 word.ext 格式的文件名（含路径前缀），不匹配已在 URL 中的（://前缀）。
// 语义等同于原正则（a4aa596 及以前）：
//   /(?<![:/\w])([a-zA-Z0-9_][a-zA-Z0-9_.\-/]*\.(?:md|go|…))(?![a-zA-Z0-9_/])/gi
// 原正则从每个起点都扫到串尾再回溯，长串上是平方级（"a.".repeat(32000) 约 2 秒）；这里改成一遍线性扫描，输出逐字不变。
const EXT_LENGTHS = [...new Set([...FILE_EXTENSIONS_WITH_TLD].map((ext) => ext.length))];
const isWordChar = (c) => c !== undefined && /[A-Za-z0-9_]/.test(c);
const isRunChar = (c) => c !== undefined && /[A-Za-z0-9_.\-/]/.test(c);

// 在 [start, end) 这一段文件名字符里找出原正则会命中的区间
function findRefsInRun(text, start, end, found) {
  const len = end - start;
  // bestEnd[d]：点号位于 ≥ d 的所有「.ext」里最靠后的结束位置（相对 start），没有则 -1
  const bestEnd = new Array(len + 2).fill(-1);
  for (let p = len - 1; p >= 0; p--) {
    let best = bestEnd[p + 1];
    if (text[start + p] === ".") {
      for (const extLen of EXT_LENGTHS) {
        const e = p + 1 + extLen;
        if (e > len) continue;
        if (!FILE_EXTENSIONS_WITH_TLD.has(text.slice(start + p + 1, start + e).toLowerCase())) continue;
        const after = text[start + e];
        if (isWordChar(after) || after === "/") continue; // (?![a-zA-Z0-9_/])
        if (e > best) best = e;
      }
    }
    bestEnd[p] = best;
  }
  for (let s = 0; s < len; s++) {
    if (!isWordChar(text[start + s])) continue;
    const prev = text[start + s - 1];
    if (prev === ":" || prev === "/" || isWordChar(prev)) continue; // (?<![:/\w])
    const e = bestEnd[s + 1]; // 贪婪：点号至少在起点之后一位，取最靠后的结尾
    if (e < 0) continue;
    found.push([start + s, start + e]);
    s = e - 1; // 下一次从命中结尾继续找，同 /g 的 lastIndex
  }
}

function wrapFileRefs(text) {
  const found = [];
  let i = 0;
  while (i < text.length) {
    if (!isRunChar(text[i])) { i++; continue; }
    let j = i;
    while (j < text.length && isRunChar(text[j])) j++;
    findRefsInRun(text, i, j, found);
    i = j;
  }
  if (!found.length) return text;
  let out = "";
  let last = 0;
  for (const [a, b] of found) {
    out += `${text.slice(last, a)}\`${text.slice(a, b)}\``;
    last = b;
  }
  return out + text.slice(last);
}

/**
 * 在纯文本中将 TLD 类文件名用反引号包裹
 * 跳过已在代码块或行内代码中的内容
 * @param {string} text
 * @returns {string}
 */
export function protectFileReferences(text) {
  if (!text) return text;

  // 按代码块和行内代码切分，只处理纯文本段
  const segments = [];
  let cursor = 0;
  // 匹配三反引号代码块、单反引号行内代码，以及 http(s) URL（URL 原样保留，否则 github.com/…/README.md 会被拆开）。
  // URL 只吃可见 ASCII（不含反引号和尖括号）：遇到中文或全角标点就结束，后面的文件名照旧保护。
  const codePattern = /```[\s\S]*?```|`[^`\n]+`|https?:\/\/[!-;=?-_a-~]+/g;
  let match;

  while ((match = codePattern.exec(text)) !== null) {
    // 代码块之前的纯文本
    if (match.index > cursor) {
      segments.push({ type: "text", content: text.slice(cursor, match.index) });
    }
    segments.push({ type: "code", content: match[0] });
    cursor = match.index + match[0].length;
  }
  // 剩余纯文本
  if (cursor < text.length) {
    segments.push({ type: "text", content: text.slice(cursor) });
  }

  // 只在纯文本段做替换
  return segments.map(seg => {
    if (seg.type === "code") return seg.content;
    return wrapFileRefs(seg.content);
  }).join("");
}
