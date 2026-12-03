// 无尽资源站源模块 · 1.0.0
// wujinzy.com / wujinzy.net / wujinzy.co / wujinzy.cc 是同一套 MacCMS 资源站，
// 首页明示「资源站域名：wujinzy.com,wujinzy.net,wujinzy.co,wujinzy.cc」。
// 四个站点域名本身没有采集接口（/api.php/provide/vod/ 返回 404 / 403），
// 数据统一由首页 var maccms={"url":"api.wujinapi.com"} 指向的采集接口提供。
//
// 双层主备：
//   1) 接口层：api.wujinapi.com 与 api.wujinapi.me 自动切换，成功域名写入缓存优先复用；
//   2) 站点层：接口全部失败时，依次探测四个站点首页（fetchText mirrors），
//      从 maccms 配置里动态发现新的接口域名并重试，同时记住可用站点作为 Referer。
//
// 播放链路：vod_play_url 为「分集名$https://vN.ppqrrs.com/.../index.m3u8#...」，
// index.m3u8 是 100 字节单码率 master，展开为 media playlist 后分片为绝对地址
// https://vN.adfg8.vip/... ，无 EXT-X-KEY，可直接播放与下载。

const CHANNEL = "无尽资源";
const API_PATH = "/api.php/provide/vod/";
const API_BASES = ["https://api.wujinapi.com", "https://api.wujinapi.me"];
const SITE_BASES = [
  "https://wujinzy.com",
  "https://wujinzy.cc",
  "https://wujinzy.net",
  "https://wujinzy.co",
];
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36";
const RESPONSE_LIMIT = 12 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 20 * 1000;
const CATEGORY_CACHE_MS = 10 * 60 * 1000;
const ENDPOINT_CACHE_MS = 30 * 60 * 1000;
const MAX_CHAPTERS = 3000;
const numericIdPattern = /^[1-9][0-9]{0,17}$/;
const categoryIdPattern = /^[1-9][0-9]{0,5}$/;

// 采集接口 class 里的父分类 / 空分类。实测 ac=list&t=<id>&pg=1 的 total：
// 1 电影 / 2 连续剧 / 4 动漫 / 5 资讯 / 17 公告 / 18 头条 / 38 体育赛事 = 0，
// 3 综艺 = 2（内容已归入 25~28 子分类）。暴露给用户只会得到空白页，故过滤。
const EMPTY_CATEGORY_IDS = {
  "1": true,
  "2": true,
  "3": true,
  "4": true,
  "5": true,
  "17": true,
  "18": true,
  "38": true,
};

const FALLBACK_CATEGORIES = [
  { id: "6", name: "动作片" },
  { id: "7", name: "喜剧片" },
  { id: "8", name: "爱情片" },
  { id: "9", name: "科幻片" },
  { id: "10", name: "恐怖片" },
  { id: "11", name: "剧情片" },
  { id: "12", name: "战争片" },
  { id: "13", name: "国产剧" },
  { id: "14", name: "香港剧" },
  { id: "15", name: "台湾剧" },
  { id: "16", name: "美国剧" },
  { id: "22", name: "韩国剧" },
  { id: "23", name: "日本剧" },
  { id: "24", name: "海外剧" },
  { id: "25", name: "大陆综艺" },
  { id: "29", name: "国产动漫" },
  { id: "30", name: "日韩动漫" },
  { id: "31", name: "欧美动漫" },
  { id: "33", name: "动画片" },
  { id: "21", name: "纪录片" },
  { id: "41", name: "短剧" },
  { id: "46", name: "预告片" },
  { id: "60", name: "Netflix电影" },
  { id: "61", name: "Netflix自制剧" },
  { id: "63", name: "漫剧" },
];

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function text(value) {
  return value === null || value === undefined ? "" : String(value).trim();
}

function parseInteger(value) {
  const raw = text(value);
  return /^[+-]?\d+$/.test(raw) ? parseInt(raw, 10) : NaN;
}

function firstNonEmpty() {
  for (let index = 0; index < arguments.length; index++) {
    const value = text(arguments[index]);
    if (value !== "") return value;
  }
  return "";
}

function htmlUnescape(value) {
  const named = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
  return String(value === null || value === undefined ? "" : value).replace(
    /&(#[xX][0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g,
    function (entity, body) {
      if (body.charAt(0) === "#") {
        const hex = body.charAt(1) === "x" || body.charAt(1) === "X";
        const code = hex ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
        return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
      }
      return Object.prototype.hasOwnProperty.call(named, body) ? named[body] : entity;
    },
  );
}

function stripTags(value) {
  return htmlUnescape(String(value === null || value === undefined ? "" : value).replace(/<[^>]*>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

function truncate(value, limit) {
  const raw = text(value);
  return raw.length <= limit ? raw : raw.slice(0, limit) + "...";
}

function resolveAddress(raw, base) {
  let value = htmlUnescape(text(raw)).replace(/\\\//g, "/");
  if (value === "") return "";
  if (/^https?%3a/i.test(value)) {
    try {
      value = decodeURIComponent(value);
    } catch (error) {}
  }
  value = value.replace(/^http:\/\//i, "https://");
  if (/^https?:\/\//i.test(value)) return value;
  if (value.indexOf("//") === 0) return "https:" + value;
  try {
    return host.resolveUrl(base || SITE_BASES[0] + "/", value);
  } catch (error) {
    return "";
  }
}

function mediaAddress(raw) {
  const value = resolveAddress(raw, SITE_BASES[0] + "/");
  if (!/^https?:\/\//i.test(value)) return "";
  return /\.(?:m3u8|mp4|flv|mkv|ts|avi)(?:[?#]|$)/i.test(value) || /m3u8/i.test(value) ? value : "";
}

function isHls(address) {
  return /\.m3u8(?:[?#]|$)/i.test(address) || /m3u8/i.test(address);
}

function encodeQuery(params) {
  const parts = [];
  for (const key of Object.keys(params)) {
    const value = params[key];
    if (value === null || value === undefined || String(value) === "") continue;
    parts.push(encodeURIComponent(key) + "=" + encodeURIComponent(String(value)));
  }
  return parts.join("&");
}

// ---------- 双层主备：端点状态 ----------

function cacheRead(key) {
  try {
    const value = host.cacheGet(key);
    return value === null || value === undefined ? "" : text(value);
  } catch (error) {
    return "";
  }
}

function cacheWrite(key, value, ttlMs) {
  try {
    host.cacheSet(key, value, ttlMs);
  } catch (error) {}
}

function siteBase() {
  const cached = cacheRead("site.base");
  return cached.indexOf("https://") === 0 ? cached : SITE_BASES[0];
}

function orderedApiBases() {
  const preferred = cacheRead("api.base");
  const bases = [];
  if (preferred.indexOf("https://") === 0) bases.push(preferred);
  for (let i = 0; i < API_BASES.length; i++) {
    if (bases.indexOf(API_BASES[i]) < 0) bases.push(API_BASES[i]);
  }
  return bases;
}

function rememberEndpoint(apiBase, usedSite) {
  cacheWrite("api.base", apiBase, ENDPOINT_CACHE_MS);
  if (usedSite) cacheWrite("site.base", usedSite, ENDPOINT_CACHE_MS);
}

// 仅当两个已知接口都失败时调用：从四个站点首页里找当前生效的 maccms.url。
// fetchText 的 mirrors 会依次尝试其余三个域名，一次调用覆盖四域名主备。
function discoverApiBase() {
  const mirrors = [];
  for (let i = 1; i < SITE_BASES.length; i++) mirrors.push(SITE_BASES[i] + "/");
  let response;
  try {
    response = host.fetchText({
      url: SITE_BASES[0] + "/",
      referer: SITE_BASES[0] + "/",
      userAgent: USER_AGENT,
      noCache: true,
      mirrors: mirrors,
    });
  } catch (error) {
    return { api: "", site: "" };
  }
  const body = text(response.body);
  if (body === "") return { api: "", site: "" };
  const start = body.indexOf("maccms");
  const scope = start >= 0 ? body.slice(start, start + 1600) : body;
  const candidates = [
    /["']url["']\s*:\s*["']([^"']+)["']/i.exec(scope),
    /["']wapurl["']\s*:\s*["']([^"']+)["']/i.exec(scope),
  ];
  let usedSite = "";
  const finalUrl = text(response.url);
  if (/^https?:\/\//i.test(finalUrl)) {
    const match = finalUrl.match(/^(https?:\/\/[^/]+)/i);
    if (match) usedSite = match[1];
  }
  if (usedSite === "") usedSite = SITE_BASES[0];
  for (let i = 0; i < candidates.length; i++) {
    const found = candidates[i];
    if (!found) continue;
    let value = text(found[1]).replace(/\/+$/, "");
    if (value === "") continue;
    if (!/^https?:\/\//i.test(value)) value = "https://" + value;
    return { api: value, site: usedSite };
  }
  return { api: "", site: usedSite };
}

function requestOnce(base, params, referer) {
  const address = base + API_PATH + "?" + encodeQuery(params);
  const response = host.fetch({
    method: "GET",
    url: address,
    headers: {
      "User-Agent": USER_AGENT,
      Accept: "application/json, text/plain, */*",
      Referer: referer,
    },
    limit: RESPONSE_LIMIT,
    timeoutMs: REQUEST_TIMEOUT_MS,
    followRedirects: true,
    anyStatus: true,
  });
  if (response.status !== 200) throw new Error(CHANNEL + "接口 HTTP " + response.status);
  if (response.oversized) throw new Error(CHANNEL + "接口响应超出大小限制");
  const raw = text(response.body).replace(/^\uFEFF/, "");
  let data;
  try {
    data = JSON.parse(host.preserveIntegers(raw));
  } catch (error) {
    throw new Error(CHANNEL + "接口返回的不是 JSON");
  }
  if (!isRecord(data) || (!Array.isArray(data.list) && !Array.isArray(data.class))) {
    throw new Error(CHANNEL + "接口未返回采集数据");
  }
  return data;
}

function apiRequest(params) {
  const bases = orderedApiBases();
  const referer = siteBase() + "/";
  let lastError = null;
  for (let i = 0; i < bases.length; i++) {
    try {
      const data = requestOnce(bases[i], params, referer);
      rememberEndpoint(bases[i], "");
      return data;
    } catch (error) {
      lastError = error;
    }
  }
  const discovered = discoverApiBase();
  if (discovered.api !== "" && bases.indexOf(discovered.api) < 0) {
    try {
      const data = requestOnce(discovered.api, params, discovered.site + "/");
      rememberEndpoint(discovered.api, discovered.site);
      return data;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || new Error(CHANNEL + "采集接口暂不可用，请稍后重试");
}

function apiRows(data) {
  return isRecord(data) && Array.isArray(data.list) ? data.list : [];
}

function apiPageCount(data) {
  if (!isRecord(data)) return 0;
  const count = parseInteger(data.pagecount);
  if (count > 0) return count;
  const pages = parseInteger(data.pages);
  return pages > 0 ? pages : 0;
}

// ---------- 数据映射 ----------

function splitTags(value) {
  const tags = [];
  const parts = String(value === null || value === undefined ? "" : value).split(/[,，、/|]/);
  for (let i = 0; i < parts.length; i++) {
    const tag = stripTags(parts[i]);
    if (tag !== "" && tag.length <= 12 && tags.indexOf(tag) < 0) tags.push(tag);
  }
  return tags;
}

function releaseStatus(row, remark) {
  const isend = text(isRecord(row) ? row.vod_isend : "");
  if (isend === "1" || /完结|全集|已完结/.test(remark)) return "finished";
  if (isend === "0" || /更新|连载|第\s*\d+\s*[集话期]/.test(remark)) return "ongoing";
  return "unknown";
}

function dramaFromRow(row) {
  if (!isRecord(row)) return null;
  const sourceId = text(row.vod_id);
  const title = stripTags(text(row.vod_name));
  if (!numericIdPattern.test(sourceId) || title === "") return null;
  const desc = stripTags(text(row.vod_content));
  const remark = stripTags(text(row.vod_remarks));
  const tags = splitTags(text(row.vod_class));
  const category = stripTags(text(row.type_name));
  const cover = resolveAddress(text(row.vod_pic), SITE_BASES[0] + "/");
  const drama = {
    id: host.dramaId(sourceId),
    source: host.source,
    sourceId: sourceId,
    title: truncate(title, 512),
    name: truncate(title, 512),
    desc: truncate(desc, 2000),
    intro: truncate(desc, 2000),
    remark: remark,
    categoryName: firstNonEmpty(category, tags.length > 0 ? tags[0] : CHANNEL),
    channelName: CHANNEL,
    tags: tags,
    releaseStatus: releaseStatus(row, remark),
    totalEpisode: 0,
    episodeCount: 0,
  };
  if (cover !== "" && /^https?:\/\//i.test(cover)) {
    drama.cover = cover;
    drama.coverUrl = cover;
  }
  const score = text(row.vod_score);
  if (score !== "" && score !== "0" && score !== "0.0") drama.score = score;
  const views = text(row.vod_hits);
  if (views !== "") drama.views = views;
  const date = firstNonEmpty(text(row.vod_pubdate), text(row.vod_time));
  if (date !== "") drama.onlineDate = date;
  const area = stripTags(text(row.vod_area));
  if (area !== "") drama.area = area;
  const year = stripTags(text(row.vod_year));
  if (year !== "") drama.year = year;
  const actor = stripTags(text(row.vod_actor));
  if (actor !== "") drama.actor = actor;
  const director = stripTags(text(row.vod_director));
  if (director !== "") drama.director = director;
  const total = /(?:全|共|更新至?第?)\s*(\d+)\s*[集话期]/.exec(remark);
  if (total) {
    drama.totalEpisode = parseInteger(total[1]);
    drama.episodeCount = parseInteger(total[1]);
  } else {
    const serial = parseInteger(row.vod_serial);
    if (serial > 0) {
      drama.totalEpisode = serial;
      drama.episodeCount = serial;
    }
  }
  return drama;
}

function dramasFromRows(rows) {
  const items = [];
  const seen = {};
  for (let i = 0; i < rows.length; i++) {
    const drama = dramaFromRow(rows[i]);
    if (drama !== null && !seen[drama.id]) {
      seen[drama.id] = true;
      items.push(drama);
    }
  }
  return items;
}

function chapterOf(sourceId, episode, title, address, referer) {
  return {
    id: host.chapterId(sourceId, String(episode)),
    source: host.source,
    title: title,
    currentEpisode: episode,
    videoUrl: address,
    pageUrl: address,
    referer: referer,
  };
}

function chaptersFromRow(row) {
  if (!isRecord(row)) return [];
  const sourceId = text(row.vod_id);
  const playURL = text(row.vod_play_url);
  if (sourceId === "" || playURL === "") return [];
  const referer = siteBase() + "/";
  let best = [];
  let bestHls = -1;
  const groups = playURL.split("$$$");
  for (let g = 0; g < groups.length; g++) {
    const chapters = [];
    let hls = 0;
    const lines = groups[g].split("#");
    for (let i = 0; i < lines.length; i++) {
      const trimmed = text(lines[i]);
      if (trimmed === "") continue;
      let name = trimmed;
      let rawAddress = "";
      const separator = trimmed.indexOf("$");
      if (separator >= 0) {
        name = trimmed.slice(0, separator);
        rawAddress = trimmed.slice(separator + 1);
      } else if (/^(?:https?:)?\/\//i.test(trimmed)) {
        name = "";
        rawAddress = trimmed;
      }
      const address = mediaAddress(rawAddress);
      if (address === "") continue;
      if (isHls(address)) hls++;
      const episode = chapters.length + 1;
      chapters.push(
        chapterOf(
          sourceId,
          episode,
          truncate(firstNonEmpty(stripTags(name), "第" + episode + "集"), 200),
          address,
          referer,
        ),
      );
      if (chapters.length >= MAX_CHAPTERS) break;
    }
    if (chapters.length === 0) continue;
    if (hls > bestHls || (hls === bestHls && chapters.length > best.length)) {
      best = chapters;
      bestHls = hls;
    }
  }
  return best;
}

// ---------- 分类 / 目录 / 搜索 / 详情 ----------

function apiCategories() {
  const data = apiRequest({ ac: "list" });
  const rows = isRecord(data) && Array.isArray(data.class) ? data.class : [];
  const items = [];
  const seen = {};
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!isRecord(row)) continue;
    const id = text(row.type_id);
    const name = stripTags(text(row.type_name));
    if (!categoryIdPattern.test(id) || name === "" || name.length > 14 || seen[id]) continue;
    if (EMPTY_CATEGORY_IDS[id]) continue;
    seen[id] = true;
    items.push({ id: id, name: name });
  }
  return items;
}

function categories(force) {
  if (!force) {
    try {
      const cached = JSON.parse(cacheRead("categories") || "null");
      if (Array.isArray(cached) && cached.length > 0) return cached;
    } catch (error) {}
  }
  let items = [];
  try {
    items = apiCategories();
  } catch (error) {}
  if (items.length === 0) items = FALLBACK_CATEGORIES.slice();
  cacheWrite("categories", JSON.stringify(items), CATEGORY_CACHE_MS);
  return items;
}

function validCategory(category) {
  return text(category) === "" || categoryIdPattern.test(text(category));
}

function catalogPage(page, category) {
  page = Math.max(1, Math.floor(Number(page) || 1));
  const value = text(category);
  if (!validCategory(value)) throw new Error(CHANNEL + "分类无效");
  const params = { ac: "detail", pg: String(page) };
  if (value !== "") params.t = value;
  const data = apiRequest(params);
  const items = dramasFromRows(apiRows(data));
  const pages = apiPageCount(data);
  return {
    items: items,
    hasMore: pages > page,
    page: page,
    totalPage: pages,
  };
}

function search(page, query) {
  page = Math.max(1, Math.floor(Number(page) || 1));
  const keyword = text(query);
  if (keyword === "") return { items: [], hasMore: false, page: page, totalPage: 0 };
  if (keyword.length > 80) throw new Error("请输入 1 至 80 个字符的搜索词");
  const data = apiRequest({ ac: "detail", wd: keyword, pg: String(page) });
  const items = dramasFromRows(apiRows(data));
  const pages = apiPageCount(data);
  return {
    items: items,
    hasMore: pages > page,
    page: page,
    totalPage: pages,
  };
}

function detail(sourceId) {
  const id = text(sourceId);
  if (!numericIdPattern.test(id)) throw new Error(CHANNEL + "影片 ID 无效");
  const rows = apiRows(apiRequest({ ac: "detail", ids: id }));
  let row = null;
  for (let i = 0; i < rows.length; i++) {
    if (text(isRecord(rows[i]) ? rows[i].vod_id : "") === id) {
      row = rows[i];
      break;
    }
  }
  if (row === null) throw new Error(CHANNEL + "未返回该影片，可能已下线");
  const drama = dramaFromRow(row);
  if (drama === null) throw new Error(CHANNEL + "影片数据无效");
  const chapters = chaptersFromRow(row);
  if (chapters.length === 0) throw new Error(CHANNEL + "没有返回可播放的分集");
  drama.totalEpisode = chapters.length;
  drama.episodeCount = chapters.length;
  return { drama: drama, chapters: chapters };
}

// ---------- 播放解析 ----------

// index.m3u8 是单码率 master，展开后分片已是绝对地址（vN.adfg8.vip），
// 少一层代理改写；解析失败时原样返回 master，App 同样能播。
function expandMaster(address, referer) {
  let body = "";
  try {
    const response = host.fetchText({
      url: address,
      referer: referer,
      userAgent: USER_AGENT,
      noCache: true,
    });
    body = text(response.body);
  } catch (error) {
    return address;
  }
  if (body === "" || body.indexOf("#EXT-X-STREAM-INF") < 0) return address;
  const lines = body.split(/\r?\n/);
  let bestBandwidth = -1;
  let bestLine = "";
  for (let i = 0; i < lines.length; i++) {
    const line = text(lines[i]);
    if (line.toUpperCase().indexOf("#EXT-X-STREAM-INF:") !== 0) continue;
    const bandwidthMatch = line.match(/BANDWIDTH=(\d+)/i);
    const bandwidth = bandwidthMatch ? parseInt(bandwidthMatch[1], 10) : 0;
    for (let j = i + 1; j < lines.length && j <= i + 3; j++) {
      const candidate = text(lines[j]);
      if (candidate === "" || candidate.charAt(0) === "#") continue;
      if (bandwidth >= bestBandwidth) {
        bestBandwidth = bandwidth;
        bestLine = candidate;
      }
      break;
    }
  }
  if (bestLine === "") return address;
  let sub = bestLine.replace(/\\\//g, "/");
  if (!/^https?:\/\//i.test(sub)) {
    try {
      sub = host.resolveUrl(address, sub);
    } catch (error) {
      return address;
    }
  }
  return /^https?:\/\//i.test(sub) ? sub : address;
}

function resolveMedia(task) {
  const chapter = task && task.chapter ? task.chapter : {};
  let address = mediaAddress(firstNonEmpty(chapter.videoUrl, chapter.pageUrl));
  if (address === "") {
    // 兜底：某些调用链只带 dramaId，按影片 ID 重新取第一集。
    const dramaId = text(task && task.dramaId);
    const prefix = host.source + ":";
    const id = dramaId.indexOf(prefix) === 0 ? dramaId.slice(prefix.length) : dramaId;
    if (numericIdPattern.test(id)) {
      const rows = apiRows(apiRequest({ ac: "detail", ids: id }));
      for (let i = 0; i < rows.length && address === ""; i++) {
        const chapters = chaptersFromRow(rows[i]);
        if (chapters.length > 0) address = chapters[0].videoUrl;
      }
    }
  }
  if (address === "") throw new Error(CHANNEL + "章节缺少播放地址");
  const referer = siteBase() + "/";
  let finalAddress = address;
  if (isHls(address)) {
    try {
      finalAddress = expandMaster(address, referer);
    } catch (error) {
      finalAddress = address;
    }
  }
  try {
    return host.finishMedia({ url: finalAddress, referer: referer });
  } catch (error) {
    return { url: finalAddress, referer: referer };
  }
}

module.exports = {
  validCategory: validCategory,
  categories: categories,
  catalogPage: catalogPage,
  search: search,
  detail: detail,
  resolveMedia: resolveMedia,
};
