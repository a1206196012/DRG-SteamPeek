// SteamPeek / 照妖镜 v2.0.0-rc.5 — 事件驱动性能重写候选版（独立 Carbon 中文字体，无 B2 可用，兼容 ModHub CN）
// rc.5 实机问题修复清单（基于 rc.1 实机 UE4SS.log 复盘）：
//  1) 彻底根治首开 Budget interrupt 与停摆：首开拆两拍（骨架+绑按钮 -> setTimeout(0) 填首帧文本与字体）、消除首拍二次 spReadPlayerSnapshot、超 4 人按批每拍 4 行增量建表；并在回调入口预预约续拍看门狗，即使被引擎 Budget interrupt 强杀也能在 1s 后自动恢复续拍不死机。
//  2) 彻底消灭切页 safe_extract_hook_params 访问违例与启动期 400ms 卡顿：移除带 UObject 参数的 On Page Opened/Closed，全部使用 10 个零参数稳定事件 Hook；注册前先按蓝图类 StaticFindObject 预筛，未加载类绝不触发 RegisterHook 全表慢扫描与刷屏报错；修正日志 Hook 计数。
//  3) Steam 名队列即时推进与状态修正：下载 settle 后在可见页 80ms 短定时器立即推进下一个，不再干等 1s；排队超时直接出队并标记冷却，消除「暂时不可用 ↔ 查询中…」状态横跳；90s 挂起告警去重不重复刷 netTimeout。
//  4) 修复菜单字体设置失败时提前写 lastMenuFontCheckAt 导致放弃重试的 Bug。
//  5) 修复降级模式（FallbackWatcher）切图后未重启导致永久瘫痪的 Bug，切图 Pre 同步清 clsCache/fnObjCache/nextKickTimer。
//  6) PageContainer / PageScrollBox 子控件遍历上限由 4 提升至 64，防止多 MOD 环境下照妖镜被误判秒关。
//  7) 绑定按钮失败时就地回滚 rootVB 与已绑委托，真正原子化提交。

(function () {
  "use strict";

  var VER = "v2.0.0-rc.5";
  var GEN_KEY = "__SteamPeekGen";
  var CLEANUP_KEY = "__SteamPeekV2Cleanup";
  var myGen = 1;
  try {
    if (typeof globalThis !== "undefined") {
      myGen = (globalThis[GEN_KEY] || 0) + 1;
      globalThis[GEN_KEY] = myGen;
      if (typeof globalThis[CLEANUP_KEY] === "function") {
        try { globalThis[CLEANUP_KEY](); } catch (e0) {}
      }
    }
  } catch (e) {}

  function spAlive() {
    try { return typeof globalThis === "undefined" || globalThis[GEN_KEY] === myGen; } catch (e) { return true; }
  }
  function spLog(s) { try { print("[SteamPeek] " + s); } catch (e) {} }
  spLog("script " + VER + " (event-driven zero-idle-timer, Carbon CJK standalone, serial downloadFile XML) loaded");

  // ---------------- 常量 ----------------
  var SP_COL_W = [380, 420, 280];
  var SP_FONT_BASE = 24;
  var SP_FONT_MIN = 10;
  var SP_COL_PAD = 24;
  var SP_ROW_H_PAD = 5;
  var SP_MAX_ROWS = 12;
  var SP_BUILD_BATCH_ROWS = 4;         // 单拍最多新建/补齐行数，防多人房单拍撞 250ms Budget
  var SP_PAGE_CHILD_SCAN_MAX = 64;     // PageContainer/PageScrollBox 最大遍历子控件数
  var SP_CARBON_PATH = "/Game/Art/Fonts/Carbon.Carbon";
  var SP_CJK_TYPEFACE = "1. Regular";
  var SP_LINK_R = 0.45, SP_LINK_G = 0.78, SP_LINK_B = 1.0;

  var CACHE_TTL_MS = 3600000;          // 新鲜缓存 1 小时
  var CACHE_MAX_ITEMS = 500;           // 缓存容量上限
  var CACHE_SAVE_INTERVAL_MS = 5000;   // 合并落盘最小间隔
  var NAME_FAIL_COOLDOWN_MS = 60000;   // 普通失败单 ID 冷却 60s
  var NET_429_COOLDOWN_MS = 120000;    // HTTP 429 全局保守冷却 120s
  var NET_429_PAUSE_COUNT = 3;         // 连续 3 次 429 本次运行暂停远端补全
  var NET_QUERY_DEADLINE_MS = 15000;   // 前台「查询中…」截止时间 15s（在飞单次）
  var NET_QUEUE_WAIT_MAX_MS = 45000;   // 排队最长等待 45s（超时直接出队并冷却，防状态横跳又不误杀前项慢返回）
  var NET_NEXT_KICK_MS = 80;           // 队列上一项 settle 后拉起下一项的短间隔（仅页面可见期）
  var NET_PHYSICAL_HANG_MS = 90000;    // 底层下载 >90s 未 settle 判永久挂起并暂停远端
  var PAGE_TICK_MS = 1000;             // 页面可见期唯一调度器间隔（1s）
  var PAGE_MAX_AUTO_TRIES = 2;         // 每个页面代次每个 ID 最多发起尝试 2 次

  var CLS_MOD_ACTOR = "/Game/ModHub/Mod_ModHub.Mod_ModHub_C";
  var CLS_HUB_WIDGET = "/Game/ModHub/UI/Widgets/ModHub.ModHub_C";
  var CLS_STEAM_PAGE = "/Game/_SteamPeekNameList/SteamPage.SteamPage_C";
  var CLS_SHELL_ACTOR = "/Game/_SteamPeekNameList/SteamPeekNameList.SteamPeekNameList_C";

  // ---------------- 全局状态 ----------------
  var S = {
    mode: "SLEEP",                     // SLEEP | HUB | PAGE
    inLoadMap: false,
    destroyed: false,
    mw: null, mwAddr: "", modActor: null, modActorAddr: "", shellAddr: "",
    page: null, pageSeq: 0,            // { gen, page, pageAddr, timerId, ui, everRefreshed, lastTickAt, vpCheckAt, nextDelay, attemptsBySid, noRetry429, memberSig, localPsAddr, lastMenuCheckAt, buildFails, nextBuildAt, menuWarnLogged }
    menuFixTimer: null, menuFixGen: 0, menuBt: null, menuBtMwAddr: "", menuBtItemAddr: "", menuRetryCount: 0, lastMenuFontCheckAt: 0,
    hookRetryTimer: null, hookRetryCount: 0, hookFirstTryAt: 0, hooksReadyLogged: false,
    fallbackTimer: null, fallbackActorAddr: "", fallbackActor: null, fallbackLastFindAt: 0, fallbackOn: false, fallbackResumeAfterMap: false,
    pendingBuilds: [],                 // 未提交完成的构建记录（下次有效处理清扫）
    pendingReleases: [], releaseFlushTimer: null, // 已失效待异步释放的 ui（同步已断引用），及合并收尾单次定时器
    hookHandles: [],                   // [{kind:'ufn', ids:[a,b]} | {kind:'loadmap', id:n}]
    hookGroups: { hubActor: 0, pageSelf: 0, shellMod: 0, hubWidget: 0 },
    net: {
      physicalBusy: false, activeReqSeq: 0, activeSid: "", startedAt: 0, settledReqSeq: 0,
      reqSeq: 0, queue: [], queuedSet: {}, queuedAt: {},
      nextKickTimer: null, hangHandledReqSeq: 0,
      sourceCooldownUntil: 0, consecutive429: 0, pauseRemote: false
    },
    names: {},                         // sid -> { name, okAt, lastTryAt, failUntil, failKind }
    cacheLoaded: false, cacheDirty: false, lastCacheSaveAt: 0, cacheWriteFails: 0, cachePathChosen: "",
    tmpPathChosen: "",
    carbonObj: null, fontTemplate: null, clsCache: {}, fnObjCache: {}, gpsObj: null, suObj: null,
    localSteamName: "", localSteamId: "", localInfoAt: 0,
    errStreak: 0, lastErrAt: 0, brakeTimer: null, autoBrakeRetried: false,
    stats: {
      createdCtrls: 0, releasedVbs: 0, boundCount: 0, unboundCount: 0,
      hookRegCalls: 0, hookUnregCalls: 0, hookHits: 0, ignoredSignals: 0,
      findFirstCalls: 0, findAllCalls: 0, playerReads: 0, getGameStateCalls: 0,
      setTextCalls: 0, setFontCalls: 0, readByteCalls: 0,
      buildMsSamples: [], refreshMsSamples: [], releaseMsSamples: [],
      netAttempts: 0, netOk: 0, net429: 0, netTimeout: 0, netBadId: 0, netFail: 0,
      cacheSaves: 0, cacheHitsFresh: 0, droppedLateResults: 0,
      lastOpenBuildMs: -1, lastOpenTotalMs: -1, lastReleaseMs: -1, lastRefreshMs: -1
    }
  };

  function pushSample(arr, v) {
    arr.push(v);
    if (arr.length > 100) arr.shift();
  }
  function addrStr(o) {
    try { return o ? String(o.GetAddress()) : ""; } catch (e) { return ""; }
  }
  function isObj(o) { return !!o && typeof o === "object"; }

  // ---------------- 基础引擎包装（减少冗余 IsValid 跨桥；统一识别 ERR 字符串） ----------------
  function spGet(o, prop) {
    try { return isObj(o) ? GetProperty(o, prop) : null; } catch (e) { return null; }
  }
  function spCall(o, fn, a1, a2, a3) {
    var r;
    if (arguments.length === 2) r = CallFunction(o, fn);
    else if (arguments.length === 3) r = CallFunction(o, fn, a1);
    else if (arguments.length === 4) r = CallFunction(o, fn, a1, a2);
    else r = CallFunction(o, fn, a1, a2, a3);
    if (typeof r === "string" && r.indexOf("ERR:") === 0) throw new Error(r);
    return r;
  }

  // 纯内存 Flags + 路径预筛：半销毁 / .None 对象绝不进 ProcessEvent
  function spSafeObj(o) {
    try {
      if (!isObj(o) || !o.IsValid || !o.IsValid()) return false;
      var a = o.GetAddress();
      if (!a) return false;
      S.stats.readByteCalls++;
      var b3 = ReadByte(BigInt(a) + BigInt(11));
      if ((b3 & 6) !== 0) return false;
      var fn = o.GetFullName();
      if (typeof fn === "string") {
        var sp = fn.indexOf(" ");
        var path = sp >= 0 ? fn.substring(sp + 1) : fn;
        if (path.indexOf(".None") >= 0) return false;
      }
      return true;
    } catch (e) { return false; }
  }

  function spIsOurPageObj(o) {
    try {
      if (!isObj(o)) return false;
      var fn = o.GetFullName();
      return typeof fn === "string" && fn.indexOf("SteamPage_C ") === 0;
    } catch (e) { return false; }
  }

  function spGetClass(path) {
    if (S.clsCache[path] !== undefined) return S.clsCache[path];
    var c = null;
    try { c = StaticFindObject(path); } catch (e) { c = null; }
    if (c) S.clsCache[path] = c;
    return c;
  }

  function spGetUFunction(clsPath, fnName) {
    var key = clsPath + ":" + fnName;
    if (S.fnObjCache[key]) return S.fnObjCache[key];
    var ufn = null;
    try { ufn = StaticFindObject(key); } catch (e) { ufn = null; }
    if (ufn) S.fnObjCache[key] = ufn;
    return ufn;
  }

  // ---------------- 定时器管理（仅单次 setTimeout，绝不使用周期定时器） ----------------
  function spSetTimeout(fn, ms) {
    try { return setTimeout(fn, ms); } catch (e) { return null; }
  }
  function spClearTimeout(id) {
    if (id === null || id === undefined) return;
    try { clearTimeout(id); } catch (e) {}
  }

  // ---------------- 资源释放与半成品清扫 ----------------
  function spUnbindIds(ui) {
    if (!ui || !ui.cbIds) return;
    for (var i = 0; i < ui.cbIds.length; i++) {
      var id = ui.cbIds[i];
      if (id === null || id === undefined) continue;
      try {
        if (typeof UnbindDelegateCallback === "function") {
          var r = UnbindDelegateCallback(id);
          if (r !== false) S.stats.unboundCount++;
        }
      } catch (e) {}
      ui.cbIds[i] = null;
    }
    ui.cbIds.length = 0;
  }

  // 立即释放一个已脱离活跃状态的 ui（只做少量安全调用；可在 sweep 中重试）
  function spDisposeUi(ui) {
    if (!ui || ui.disposed) return true;
    var t0 = Date.now();
    // 1. 先断根：RemoveFromParent 断开 UMG 父子强引用，子树随后由引擎 GC 回收（无 AddToRoot，无需逐个 RemoveFromRoot）
    if (ui.rootVB) {
      try {
        if (spSafeObj(ui.rootVB)) {
          spCall(ui.rootVB, "RemoveFromParent");
          S.stats.releasedVbs++;
        }
      } catch (e) {
        ui.disposeTries = (ui.disposeTries || 0) + 1;
        if (ui.disposeTries < 3) return false;
      }
    }
    // 2. 配对解绑按钮委托
    spUnbindIds(ui);
    // 3. 恢复本次建表时临时隐藏的原生可见子控件（仅恢复我们记录过的）
    if (ui.hiddenOrig && ui.hiddenOrig.length) {
      for (var i = 0; i < ui.hiddenOrig.length; i++) {
        var h = ui.hiddenOrig[i];
        try { if (h.obj) spCall(h.obj, "SetVisibility", h.vis); } catch (e2) {}
      }
      ui.hiddenOrig.length = 0;
    }
    ui.disposed = true;
    ui.rows.length = 0;
    ui.currentList = [];
    ui.owned = [];
    var dt = Date.now() - t0;
    S.stats.lastReleaseMs = dt;
    pushSample(S.stats.releaseMsSamples, dt);
    return true;
  }

  // 只释放已挂载的按钮委托与根节点（供立即退出复用）
  function spDisposeUiSafe(ui) {
    try { return spDisposeUi(ui); } catch (e) { return false; }
  }

  function spSweepLists() {
    var i, u;
    // 先清扫未完成的半成品构建
    for (i = S.pendingBuilds.length - 1; i >= 0; i--) {
      u = S.pendingBuilds[i];
      if (!u || u.committed) { S.pendingBuilds.splice(i, 1); continue; }
      var ok = spDisposeUi(u);
      if (ok || (u.disposeTries || 0) >= 3) {
        if (!ok && !u.errReported) { u.errReported = true; spLog("WARN: unrecoverable partial build cleanup reported, dropped from retry list"); }
        S.pendingBuilds.splice(i, 1);
      }
    }
    // 再清扫已退出页面的释放队列
    for (i = S.pendingReleases.length - 1; i >= 0; i--) {
      u = S.pendingReleases[i];
      if (!u) { S.pendingReleases.splice(i, 1); continue; }
      var ok2 = spDisposeUi(u);
      if (ok2 || (u.disposeTries || 0) >= 3) {
        if (ok2 && u.logReleaseTarget) {
          spLog("[PERF] release ms=" + S.stats.lastReleaseMs + " target=" + u.logReleaseTarget);
          u.logReleaseTarget = "";
        }
        if (!ok2 && !u.errReported) { u.errReported = true; spLog("WARN: unrecoverable release cleanup reported, dropped from retry list"); }
        S.pendingReleases.splice(i, 1);
      }
    }
  }

  function spFlushReleasesSoon() {
    if (S.pendingReleases.length === 0 && S.pendingBuilds.length === 0) return;
    if (S.releaseFlushTimer !== null) return;
    S.releaseFlushTimer = spSetTimeout(function () {
      S.releaseFlushTimer = null;
      if (S.destroyed || !spAlive()) return;
      try { spSweepLists(); } catch (e) {}
      if (S.mode === "SLEEP" && !S.inLoadMap && S.cacheDirty) {
        try { spSaveCacheNow(true); } catch (e2) {}
      }
    }, 0);
  }

  // ---------------- 缓存（懒加载；只读兼容旧缓存；新缓存独立文件） ----------------
  function spValidSidStr(k) { return /^7656\d{13}$/.test(k); }
  function spValidName(n) {
    if (typeof n !== "string") return false;
    var t = n.replace(/^\s+|\s+$/g, "");
    if (!t || t.length > 64 || t === "Error") return false;
    // 昵称只作纯文本 SetText 显示（不拼 HTML/URL/命令），合法昵称可含 < > & 等字符；仅拒绝控制字符
    if (/[\x00-\x1F\x7F]/.test(t)) return false;
    return true;
  }
  function spCleanName(n) { return String(n).replace(/^\s+|\s+$/g, ""); }

  function spEnsureCacheLoaded() {
    if (S.cacheLoaded) return;
    S.cacheLoaded = true;
    var now = Date.now();
    var merged = {};
    var md = "";
    try { md = String(getModsDirectory() || ""); } catch (e) { md = ""; }
    if (!md) return;

    // 1) 新版缓存（根目录优先，兼容子目录）
    var v2paths = [md + "/steampeek_names_v2.json", md + "/SteamPeek/steam_names_v2.json"];
    for (var vi = 0; vi < v2paths.length; vi++) {
      try {
        var s = readFile(v2paths[vi]);
        if (typeof s !== "string" || !s || s.length > 2097152) continue;
        var obj = JSON.parse(s);
        if (!obj || typeof obj !== "object") continue;
        for (var k in obj) {
          if (!Object.prototype.hasOwnProperty.call(obj, k) || !spValidSidStr(k)) continue;
          var it = obj[k];
          if (!it || typeof it !== "object" || !spValidName(it.name)) continue;
          var okAt = Number(it.okAt);
          if (!(isFinite(okAt) && okAt > 0 && okAt <= now + 60000)) continue;
          var lastTry = Number(it.lastTryAt) || okAt;
          merged[k] = { name: spCleanName(it.name), okAt: okAt, lastTryAt: lastTry, failUntil: 0, failKind: "" };
        }
      } catch (e2) {}
    }

    // 2) 旧版缓存（只读合并，绝不写回旧文件，保证回退 v1.1.4 可用）
    var v1paths = [md + "/SteamPeek/steam_names.json", md + "/steampeek_names.json"];
    for (var oi = 0; oi < v1paths.length; oi++) {
      try {
        var os = readFile(v1paths[oi]);
        if (typeof os !== "string" || !os || os.length > 2097152) continue;
        var oobj = JSON.parse(os);
        if (!oobj || typeof oobj !== "object") continue;
        for (var ok2 in oobj) {
          if (!Object.prototype.hasOwnProperty.call(oobj, ok2) || !spValidSidStr(ok2)) continue;
          var oit = oobj[ok2];
          if (!oit || typeof oit !== "object" || !spValidName(oit.name)) continue;
          var oat = Number(oit.at);
          if (!(isFinite(oat) && oat > 0 && oat <= now + 60000)) continue;
          // 若新缓存已有该 ID 且更新，不覆盖；若旧缓存更新则合并
          if (!merged[ok2] || oat > merged[ok2].okAt) {
            merged[ok2] = { name: spCleanName(oit.name), okAt: oat, lastTryAt: oat, failUntil: 0, failKind: "" };
          }
        }
      } catch (e3) {}
    }

    S.names = spEnforceCacheCapacity(merged);
  }

  function spEnforceCacheCapacity(map) {
    var keys = [];
    for (var k in map) if (Object.prototype.hasOwnProperty.call(map, k) && map[k] && map[k].name) keys.push(k);
    if (keys.length <= CACHE_MAX_ITEMS) return map;
    keys.sort(function (a, b) { return (map[a].okAt || 0) - (map[b].okAt || 0); });
    var drop = keys.length - CACHE_MAX_ITEMS;
    for (var i = 0; i < drop; i++) {
      var dk = keys[i];
      // 淘汰时也保留运行期冷却/失败标记（若无 name 则整个删除）
      delete map[dk];
    }
    return map;
  }

  function spSaveCacheNow(force) {
    if (!S.cacheDirty) return false;
    var now = Date.now();
    if (!force && now - S.lastCacheSaveAt < CACHE_SAVE_INTERVAL_MS) return false;
    if (S.cacheWriteFails >= 3) return false;
    var md = "";
    try { md = String(getModsDirectory() || ""); } catch (e) { md = ""; }
    if (!md) return false;

    S.names = spEnforceCacheCapacity(S.names);
    var out = {}, cnt = 0;
    for (var k in S.names) {
      if (!Object.prototype.hasOwnProperty.call(S.names, k) || !spValidSidStr(k)) continue;
      var r = S.names[k];
      if (r && r.name && spValidName(r.name) && r.okAt > 0) {
        out[k] = { name: r.name, okAt: r.okAt, lastTryAt: r.lastTryAt || r.okAt };
        cnt++;
      }
    }
    var txt = JSON.stringify(out);
    var paths = [];
    if (S.cachePathChosen) paths.push(S.cachePathChosen);
    var allP = [md + "/steampeek_names_v2.json", md + "/SteamPeek/steam_names_v2.json"];
    for (var i = 0; i < allP.length; i++) if (paths.indexOf(allP[i]) < 0) paths.push(allP[i]);

    for (var j = 0; j < paths.length; j++) {
      try {
        if (writeFile(paths[j], txt)) {
          S.cachePathChosen = paths[j];
          S.cacheDirty = false;
          S.lastCacheSaveAt = now;
          S.cacheWriteFails = 0;
          S.stats.cacheSaves++;
          return true;
        }
      } catch (e) {}
    }
    S.cacheWriteFails++;
    S.lastCacheSaveAt = now;
    return false;
  }

  // ---------------- XML 解析与实体解码 ----------------
  function spDecodeEntities(s) {
    return s
      .replace(/&lt;/g, "<").replace(/&gt;/g, ">")
      .replace(/&quot;/g, "\"").replace(/&#39;/g, "'").replace(/&#x27;/gi, "'")
      .replace(/&amp;/g, "&"); // &amp; 必须最后解，防双重解码
  }
  function spStripOuter(s) {
    var t = String(s);
    var m = t.match(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/);
    if (m) return { text: m[1], cdata: true };
    return { text: t.replace(/^\s+|\s+$/g, ""), cdata: false };
  }
  function spParseSteamXml(xml, expectedSid) {
    if (typeof xml !== "string" || xml.length < 20 || xml.length > 262144) return { ok: false, why: "size" };
    var head = xml.substring(0, 300).toLowerCase();
    if (head.indexOf("<html") >= 0 || head.indexOf("<!doctype html") >= 0) return { ok: false, why: "html" };
    var mId = xml.match(/<steamID64>([\s\S]*?)<\/steamID64>/);
    if (!mId) return { ok: false, why: "no-steamid64" };
    var idVal = spStripOuter(mId[1]).text.replace(/^\s+|\s+$/g, "");
    if (idVal !== String(expectedSid)) return { ok: false, why: "id-mismatch" };
    var mName = xml.match(/<steamID>([\s\S]*?)<\/steamID>/);
    if (!mName) return { ok: false, why: "no-steamid" };
    var rawN = spStripOuter(mName[1]);
    var name = rawN.cdata ? spCleanName(rawN.text) : spCleanName(spDecodeEntities(rawN.text));
    if (!spValidName(name)) return { ok: false, why: "bad-name" };
    return { ok: true, name: name };
  }

  // ---------------- 网络：严格物理单在飞串行队列（downloadFile + 固定临时文件） ----------------
  function spCancelNextKick() {
    if (S.net.nextKickTimer !== null) {
      spClearTimeout(S.net.nextKickTimer);
      S.net.nextKickTimer = null;
    }
  }
  function spClearNetQueue() {
    spCancelNextKick();
    S.net.queue.length = 0;
    S.net.queuedSet = {};
    S.net.queuedAt = {};
  }
  // 清理排队已超前台等待上限的条目：直接移出队列并标记超时冷却，避免「暂时不可用 ↔ 查询中…」状态横跳
  function spPruneExpiredQueue(now) {
    if (!S.net.queue.length) return;
    var kept = [];
    for (var i = 0; i < S.net.queue.length; i++) {
      var sid = S.net.queue[i];
      var qAt = S.net.queuedAt[sid] || now;
      if (now - qAt >= NET_QUEUE_WAIT_MAX_MS) {
        delete S.net.queuedSet[sid];
        delete S.net.queuedAt[sid];
        spMarkNameFail(sid, "timeout", now);
        S.stats.netTimeout++;
        spRefreshSteamNameCellsForSid(sid);
      } else {
        kept.push(sid);
      }
    }
    S.net.queue = kept;
  }
  function spScheduleNextKick(delayMs) {
    if (S.destroyed || !spAlive() || S.inLoadMap || S.mode !== "PAGE" || !S.page) return;
    if (S.net.physicalBusy || S.net.pauseRemote || !S.net.queue.length) return;
    if (S.net.sourceCooldownUntil > Date.now()) return;
    if (S.net.nextKickTimer !== null) return;
    var pageGen = S.page.gen;
    S.net.nextKickTimer = spSetTimeout(function () {
      S.net.nextKickTimer = null;
      if (S.destroyed || !spAlive() || S.inLoadMap || S.mode !== "PAGE" || !S.page || S.page.gen !== pageGen) return;
      var now = Date.now();
      spPruneExpiredQueue(now);
      if (spStartNextDownload(now) && S.page && S.page.ui) {
        spRefreshSteamNamePendingCells(now);
      }
    }, delayMs === undefined ? NET_NEXT_KICK_MS : delayMs);
  }

  function spGetTmpPath() {
    if (S.tmpPathChosen) return S.tmpPathChosen;
    var md = "";
    try { md = String(getModsDirectory() || ""); } catch (e) { md = ""; }
    return md ? (md + "/sp_steampeek_dl_tmp.xml") : "";
  }
  function spClearTmpFile(path) {
    try { writeFile(path, ""); } catch (e) {}
  }

  function spStartNextDownload(now) {
    if (S.net.physicalBusy || S.inLoadMap || S.pauseRemoteCheck()) return false;
    if (S.net.sourceCooldownUntil > now) return false;

    while (S.net.queue.length > 0) {
      var sid = S.net.queue.shift();
      delete S.net.queuedSet[sid];
      var qAt = S.net.queuedAt[sid] || now;
      delete S.net.queuedAt[sid];
      if (!spValidSidStr(sid)) continue;
      // 排队过久已被前台判放弃且无缓存价值的，若超过 60s 完全没意义则跳过；15s 内正常下载
      var r = S.names[sid];
      if (r && r.name && now - r.okAt < CACHE_TTL_MS) continue; // 排队期间已新鲜
      if (r && r.failUntil && now < r.failUntil) continue;

      var tmpPath = spGetTmpPath();
      if (!tmpPath) { spMarkNameFail(sid, "disk", now); continue; }
      // 发起前清空临时文件并验证可写；写失败绝不发请求，防止读到旧 XML
      try {
        if (!writeFile(tmpPath, "")) { spMarkNameFail(sid, "disk", now); continue; }
      } catch (eW) { spMarkNameFail(sid, "disk", now); continue; }
      S.tmpPathChosen = tmpPath;

      var p = S.page;
      if (p) {
        p.attemptsBySid[sid] = (p.attemptsBySid[sid] || 0) + 1;
      }
      var reqSeq = ++S.net.reqSeq;
      S.net.physicalBusy = true;
      S.net.activeReqSeq = reqSeq;
      S.net.activeSid = sid;
      S.net.startedAt = now;
      S.net.deadlineAt = now + NET_QUERY_DEADLINE_MS;
      S.stats.netAttempts++;

      var url = "https://steamcommunity.com/profiles/" + sid + "/?xml=1";
      var prom = null;
      try { prom = downloadFile(url, tmpPath); } catch (eD) { prom = null; }
      if (!prom || typeof prom.then !== "function") {
        spFinishPhysicalDownload(reqSeq);
        spMarkNameFail(sid, "net", Date.now());
        S.stats.netFail++;
        return true;
      }
      prom.then(function (res) {
        spOnDownloadSettled(reqSeq, sid, tmpPath, res, null);
      }, function (err) {
        spOnDownloadSettled(reqSeq, sid, tmpPath, null, err);
      });
      return true;
    }
    return false;
  }

  S.pauseRemoteCheck = function () { return S.net.pauseRemote; };

  // 逻辑超时由页面调度器调用：只结束前台「查询中…」等待，绝不释放物理占用标记
  function spCheckDownloadTimeouts(now) {
    spPruneExpiredQueue(now);
    if (!S.net.physicalBusy) return;
    var sid = S.net.activeSid;
    var elapsed = now - S.net.startedAt;
    if (elapsed >= NET_PHYSICAL_HANG_MS) {
      if (!S.net.pauseRemote) {
        S.net.pauseRemote = true;
        spLog("WARN: downloadFile hung >90s, remote name lookup paused for this run (local list/IDs/clicks unaffected)");
      }
      // 同一挂起请求只记录一次超时与冷却，绝不每秒重复刷 netTimeout
      if (S.net.hangHandledReqSeq !== S.net.activeReqSeq) {
        S.net.hangHandledReqSeq = S.net.activeReqSeq;
        spMarkNameFail(sid, "timeout", now);
        S.stats.netTimeout++;
        spClearNetQueue();
        spRefreshSteamNameCellsForSid(sid);
      }
      return;
    }
    if (elapsed >= NET_QUERY_DEADLINE_MS) {
      var r = S.names[sid];
      if (!r || !r.failKind || r.failKind !== "timeout" || !r.failUntil || r.lastTryAt < S.net.startedAt) {
        spMarkNameFail(sid, "timeout", now);
        S.stats.netTimeout++;
        // 超时后前台立即反映状态
        spRefreshSteamNameCellsForSid(sid);
      }
    }
  }

  function spFinishPhysicalDownload(reqSeq) {
    // 只有匹配的当前在飞编号才能释放物理锁；迟到旧请求不干扰新请求状态
    if (S.net.physicalBusy && S.net.activeReqSeq === reqSeq) {
      S.net.physicalBusy = false;
      S.net.settledReqSeq = reqSeq;
      S.net.activeSid = "";
      S.net.startedAt = 0;
    }
  }

  function spOnDownloadSettled(reqSeq, sid, tmpPath, res, err) {
    if (S.destroyed || !spAlive()) {
      spFinishPhysicalDownload(reqSeq);
      return;
    }
    var now = Date.now();
    var wasPhysicalOwner = (S.net.physicalBusy && S.net.activeReqSeq === reqSeq);

    var status = res ? Number(res.status) : 0;
    var isOkHttp = !!(res && (res.ok === true || status === 200) && status !== 429);
    var xmlText = "";
    if (err) {
      // Promise reject
    } else if (status === 429) {
      // 429 限流
    } else if (isOkHttp) {
      try { xmlText = readFile(tmpPath); } catch (eR) { xmlText = ""; }
    }
    spClearTmpFile(tmpPath);

    // 先释放物理占用标记（同一时刻只允许一个底层下载写临时文件，此时已结束）
    if (wasPhysicalOwner) spFinishPhysicalDownload(reqSeq);

    var is429 = (status === 429);
    var parsed = null;
    if (!err && isOkHttp) parsed = spParseSteamXml(xmlText, sid);

    if (parsed && parsed.ok) {
      var old = S.names[sid];
      S.names[sid] = { name: parsed.name, okAt: now, lastTryAt: now, failUntil: 0, failKind: "" };
      S.cacheDirty = true;
      S.stats.netOk++;
      S.net.consecutive429 = 0;
      if (!S.page || S.inLoadMap || S.mode !== "PAGE") {
        // 页面已关闭/切图中/休眠：只合并缓存落盘，不修改任何旧 UI、不启动下一次下载
        spSaveCacheNow(true);
        return;
      }
      // 页面仍开着：只刷新对应 sid 的单元格，并通过 80ms 短定时器立即推进队列下一项
      spRefreshSteamNameCellsForSid(sid);
      spScheduleNextKick(NET_NEXT_KICK_MS);
      return;
    }

    // 失败路径
    if (is429) {
      S.stats.net429++;
      S.net.consecutive429++;
      S.net.sourceCooldownUntil = now + NET_429_COOLDOWN_MS;
      spMarkNameFail(sid, "429", now);
      var pCur = S.page;
      if (pCur && S.mode === "PAGE" && !S.inLoadMap) {
        if (!pCur.noRetry429) pCur.noRetry429 = {};
        pCur.noRetry429[sid] = true; // 本页代次内 429 过的 ID 不再重试
      }
      if (S.net.consecutive429 >= NET_429_PAUSE_COUNT) {
        S.net.pauseRemote = true;
        spLog("WARN: HTTP 429 repeated " + S.net.consecutive429 + " times, remote name lookup paused for this run");
      } else {
        spLog("name lookup HTTP 429, source cooldown 120s");
      }
    } else if (err) {
      spMarkNameFail(sid, "net", now);
      S.stats.netFail++;
    } else if (!isOkHttp) {
      spMarkNameFail(sid, "http", now);
      S.stats.netFail++;
      S.net.consecutive429 = 0;
    } else {
      var why = parsed ? parsed.why : "parse";
      spMarkNameFail(sid, why, now);
      if (why === "id-mismatch") S.stats.netBadId++;
      else S.stats.netFail++;
      S.net.consecutive429 = 0;
    }

    // 只有页面仍活跃且未切图才刷新对应行；否则只落盘已有脏缓存（不启动下一次下载）
    if (!S.page || S.inLoadMap || S.mode !== "PAGE") {
      if (S.cacheDirty) spSaveCacheNow(true);
      return;
    }
    spRefreshSteamNameCellsForSid(sid);
    if (!is429 && !S.net.pauseRemote && S.net.sourceCooldownUntil <= now) {
      spScheduleNextKick(NET_NEXT_KICK_MS);
    }
  }

  function spMarkNameFail(sid, kind, now) {
    var r = S.names[sid] || { name: "", okAt: 0, lastTryAt: 0 };
    r.lastTryAt = now;
    r.failUntil = now + NAME_FAIL_COOLDOWN_MS;
    r.failKind = kind; // 'timeout' | 'http' | 'net' | 'disk' | 'parse' | 'id-mismatch' | 'no-steamid64' | 'bad-name' | 'size' | 'html' | '429'
    if (!r.name) { r.okAt = r.okAt || 0; } // 失败不延长旧名成功时间
    S.names[sid] = r;
  }

  function spDisplaySteamName(sid, isLocal, now) {
    if (isLocal) return S.localSteamName || "…";
    if (!sid) return "—";
    spEnsureCacheLoaded();
    var r = S.names[sid];
    if (r && r.name) {
      if (now - r.okAt < CACHE_TTL_MS) S.stats.cacheHitsFresh++;
      return r.name; // 新鲜直接显示；过期有成功名也继续显示旧名并后台静默更新
    }
    if (S.net.pauseRemote) return "暂时不可用";
    if (S.net.sourceCooldownUntil > now) return "稍后重试";
    if (r && r.failUntil && now < r.failUntil) {
      return r.failKind === "429" ? "稍后重试" : "暂时不可用";
    }
    // 检查是否在队/在飞且未超前台截止时间
    if (S.net.physicalBusy && S.net.activeSid === sid && now - S.net.startedAt < NET_QUERY_DEADLINE_MS) return "查询中…";
    if (S.net.queuedSet[sid]) {
      var qAt = S.net.queuedAt[sid] || now;
      if (now - qAt < NET_QUEUE_WAIT_MAX_MS) return "查询中…";
    }
    // 尚未发起或排队已超前台时限：若本页还没尝试过且未在冷却，下一拍会入队；此处给明确等待态而非无限省略号
    if (S.page) {
      var tries = S.page.attemptsBySid[sid] || 0;
      if (tries === 0 && !S.net.queuedSet[sid]) return "查询中…";
    }
    return "暂时不可用";
  }

  function spEnqueueMissingNames(list, now) {
    if (!S.page || S.inLoadMap || S.net.pauseRemote) return;
    if (S.net.sourceCooldownUntil > now) return;
    spEnsureCacheLoaded();
    var p = S.page;
    for (var i = 0; i < list.length; i++) {
      var it = list[i];
      if (!it || it.local || !it.sid) continue;
      var sid = it.sid;
      var r = S.names[sid];
      if (r && r.name && now - r.okAt < CACHE_TTL_MS) continue; // 新鲜缓存不联网
      if (r && r.failUntil && now < r.failUntil) continue;     // 失败/超时冷却中
      if (S.net.queuedSet[sid]) continue;                      // 已排队
      if (S.net.physicalBusy && S.net.activeSid === sid) continue; // 正在下载
      if ((p.attemptsBySid[sid] || 0) >= PAGE_MAX_AUTO_TRIES) continue; // 每页代次最多尝试 2 次
      if (p.noRetry429 && p.noRetry429[sid]) continue;         // 本页内 429 过不再自动重试
      S.net.queue.push(sid);
      S.net.queuedSet[sid] = true;
      S.net.queuedAt[sid] = now;
    }
  }

  // ---------------- 字体与自适应字号（独立 Carbon，幂等缓存） ----------------
  function spGetCarbonObj() {
    if (S.carbonObj) return S.carbonObj;
    try {
      var o = StaticFindObject(SP_CARBON_PATH);
      if (o) S.carbonObj = o;
    } catch (e) {}
    return S.carbonObj;
  }

  function spFontTemplate(tb) {
    if (S.fontTemplate) return S.fontTemplate;
    var base = null;
    try { base = spGet(tb, "Font"); } catch (e) { base = null; }
    if (!base || typeof base !== "object") {
      base = {
        FontMaterial: null,
        OutlineSettings: { OutlineSize: 0, bSeparateFillAlpha: false, bApplyOutlineToDropShadows: false, OutlineMaterial: null, OutlineColor: { R: 0, G: 0, B: 0, A: 1 } },
        LetterSpacing: 0
      };
    }
    S.fontTemplate = base;
    return base;
  }

  function spBuildFont(base, size, co) {
    var f = {};
    for (var k in base) f[k] = base[k];
    f.FontObject = co;
    f.TypefaceFontName = SP_CJK_TYPEFACE;
    f.Size = size;
    if (f.LetterSpacing === undefined) f.LetterSpacing = 0;
    if (f.FontMaterial === undefined) f.FontMaterial = null;
    if (!f.OutlineSettings) {
      f.OutlineSettings = { OutlineSize: 0, bSeparateFillAlpha: false, bApplyOutlineToDropShadows: false, OutlineMaterial: null, OutlineColor: { R: 0, G: 0, B: 0, A: 1 } };
    }
    return f;
  }

  // fontMemo: { ok:boolean, size:number } —— 只有 SetFont 未抛错且未返回 ERR 才写 ok/size
  function spApplyFont(tb, size, fontMemo) {
    if (!tb) return false;
    if (fontMemo && fontMemo.ok && fontMemo.size === size) return true;
    var co = spGetCarbonObj();
    if (!co) return false;
    try {
      spCall(tb, "SetFont", spBuildFont(spFontTemplate(tb), size, co));
      S.stats.setFontCalls++;
      if (fontMemo) { fontMemo.ok = true; fontMemo.size = size; }
      return true;
    } catch (e) {
      S.carbonObj = null; // 下次重找字体对象
      return false;
    }
  }

  function spApplyMenuFont(tb) {
    if (!tb) return false;
    var co = spGetCarbonObj();
    if (!co) return false;
    try {
      var cur = spGet(tb, "Font");
      if (cur && cur.FontObject && String(cur.FontObject.GetAddress()) === String(co.GetAddress()) && cur.TypefaceFontName === SP_CJK_TYPEFACE) return true;
      var sz = (cur && typeof cur.Size === "number" && cur.Size > 0) ? cur.Size : 14;
      var base = cur || spFontTemplate(tb);
      spCall(tb, "SetFont", spBuildFont(base, sz, co));
      S.stats.setFontCalls++;
      return true;
    } catch (e) { return false; }
  }

  function spTextUnits(s) {
    if (typeof s !== "string" || !s) return 0;
    var u = 0;
    for (var i = 0; i < s.length; i++) {
      var c = s.charCodeAt(i);
      if (c >= 0xD800 && c <= 0xDBFF && i + 1 < s.length) { u += 1.0; i++; continue; }
      if (c === 0x20) u += 0.42;
      else if (c < 0x2E80) u += 0.58;
      else u += 1.0;
    }
    return u;
  }
  function spFitFontSize(text, colIdx) {
    var w = SP_COL_W[colIdx] || 300;
    var avail = w - SP_COL_PAD;
    var u = spTextUnits(text);
    if (u <= 0) return SP_FONT_BASE;
    var sz = Math.floor(avail / u);
    if (sz > SP_FONT_BASE) sz = SP_FONT_BASE;
    if (sz < SP_FONT_MIN) sz = SP_FONT_MIN;
    return sz;
  }

  function spSetTextIfChanged(tb, text, memo, idx) {
    if (!tb) return false;
    if (memo.texts[idx] === text && memo.textOk[idx]) return true;
    try {
      spCall(tb, "SetText", text);
      S.stats.setTextCalls++;
      memo.texts[idx] = text;
      memo.textOk[idx] = true;
      return true;
    } catch (e) {
      memo.textOk[idx] = false; // 写失败不标记已更新
      return false;
    }
  }

  function spSetCol(border, r, g, b, a) {
    try { spCall(border, "SetBrushColor", { R: r, G: g, B: b, A: a }); } catch (e) {}
  }
  function spSetTextColor(tb, r, g, b, a) {
    try { spCall(tb, "SetColorAndOpacity", { SpecifiedColor: { R: r, G: g, B: b, A: a }, ColorUseRule: 0 }); } catch (e) {}
  }

  // ---------------- UMG 构建原语（零 AddToRoot；返回值显式判空，不靠 try 吞掉失败） ----------------
  function spNewWidget(clsPathKey, shortCls, outer) {
    var cls = spGetClass(clsPathKey);
    if (!cls || !outer) return null;
    var o = null;
    try { o = NewUObject(cls, outer); } catch (e) { return null; }
    if (!o) return null;
    S.stats.createdCtrls++;
    return o;
  }
  function spNewVB(o) { return spNewWidget("/Script/UMG.VerticalBox", "VerticalBox", o); }
  function spNewHB(o) { return spNewWidget("/Script/UMG.HorizontalBox", "HorizontalBox", o); }
  function spNewTB(o) { return spNewWidget("/Script/UMG.TextBlock", "TextBlock", o); }
  function spNewSB(o) { return spNewWidget("/Script/UMG.SizeBox", "SizeBox", o); }
  function spNewBorder(o) { return spNewWidget("/Script/UMG.Border", "Border", o); }
  function spNewBtn(o) { return spNewWidget("/Script/UMG.Button", "Button", o); }

  function spAddToVB(vb, w) {
    try {
      var s = spCall(vb, "AddChildToVerticalBox", w);
      return s || null;
    } catch (e) { return null; }
  }
  function spAddToHB(hb, w) {
    try {
      var s = spCall(hb, "AddChildToHorizontalBox", w);
      return s || null;
    } catch (e) { return null; }
  }
  function spSetContent(parent, child) {
    try { spCall(parent, "SetContent", child); return true; } catch (e) { return false; }
  }
  function spTry(fn) { try { return fn(); } catch (e) { return null; } }

  // 菜单按钮识别（CurrentName 稳定标识）
  function spIsOurMenuName(cn) {
    cn = (cn === null || cn === undefined) ? "" : String(cn);
    if (!cn) return false;
    var low = cn.toLowerCase();
    return cn.indexOf("Steam Info") >= 0 || cn.indexOf("照妖镜") >= 0 || cn.indexOf("玩家 Steam") >= 0 || cn.indexOf("Steam 信息") >= 0 || low.indexOf("steaminfo") >= 0;
  }

  function spFindMenuButton(mw) {
    var mwA = addrStr(mw);
    if (!mwA) return null;
    if (S.menuBtMwAddr === mwA && S.menuBt) return S.menuBt;
    var ml = spGet(mw, "MenuItemList");
    var items = ml ? spGet(ml, "MenuItems") : null;
    if (!items || items.length === undefined) return null;
    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      if (!it) continue;
      var cn = null;
      try { cn = GetProperty(it, "CurrentName"); } catch (e0) { continue; }
      if (spIsOurMenuName(cn)) {
        var bt = spGet(it, "ButtonText");
        if (bt) {
          S.menuBt = bt;
          S.menuBtMwAddr = mwA;
          return bt;
        }
      }
    }
    return null;
  }

  // 菜单修正：Carbon 未就绪绝不改中文名；已正确不重复写；保留原字号
  function spFixMenuTitleNow(mw) {
    if (!mw || !spSafeObj(mw)) return false;
    var mb = spGet(mw, "ModBP");
    if (!mb) return false;
    // 菜单不可见时不做无谓写入（Visibility 仅作粗筛：Collapsed=1 直接跳过）
    var vis = spGet(mw, "Visibility");
    if (vis === 1) return false;
    var bt = spFindMenuButton(mw);
    if (!bt) return false;

    var curText = "";
    try { curText = String(spGet(bt, "Text") || ""); } catch (e) {}
    if (curText === "1 照妖镜") {
      var now = Date.now();
      if (now - S.lastMenuFontCheckAt < 3000) return true;
      var okMenuFont = spApplyMenuFont(bt);
      if (okMenuFont) S.lastMenuFontCheckAt = now;
      return okMenuFont;
    }
    var fontOk = spApplyMenuFont(bt);
    if (!fontOk) return false; // 字体未就绪保留原名，稍后有限重试
    try {
      spCall(bt, "SetText", "1 照妖镜");
      S.stats.setTextCalls++;
      return true;
    } catch (e2) { return false; }
  }

  function spScheduleMenuFix(delayMs) {
    if (S.inLoadMap || S.mode === "SLEEP" || S.destroyed || !spAlive()) return;
    if (S.menuFixTimer !== null) return; // 合并重复通知
    var gen = S.menuFixGen;
    S.menuFixTimer = spSetTimeout(function () {
      S.menuFixTimer = null;
      if (S.destroyed || !spAlive() || S.inLoadMap || S.mode === "SLEEP") return;
      if (gen !== S.menuFixGen) return;
      var mw = S.mw;
      if (!mw) return;
      var ok = spFixMenuTitleNow(mw);
      if (!ok && S.menuRetryCount < 5) {
        S.menuRetryCount++;
        spScheduleMenuFix(500);
      } else {
        S.menuRetryCount = 0;
      }
    }, delayMs === undefined ? 0 : delayMs);
  }

  // ---------------- 玩家读取（仅照妖镜可见页运行；快照限定当前世界代次） ----------------
  function spReadU64(addr) {
    var v = BigInt(0);
    for (var i = 0; i < 8; i++) {
      S.stats.readByteCalls++;
      var b = ReadByte(addr + BigInt(i));
      v = v | (BigInt(b & 255) << BigInt(8 * i));
    }
    return v;
  }
  function spSteamIdOfSafe(ps) {
    try {
      var base = BigInt(ps.GetAddress());
      var LO = BigInt("76561197960265728"), HI = BigInt("76561202255233023");
      var q1 = spReadU64(base + BigInt(0x258));
      if (q1 > BigInt(65536) && q1 < BigInt("140737488355328")) {
        var s1 = spReadU64(q1 + BigInt(0x18));
        if (s1 >= LO && s1 <= HI) return s1.toString();
      }
      var q2 = spReadU64(base + BigInt(0x260));
      if (q2 > BigInt(65536) && q2 < BigInt("140737488355328")) {
        var s2 = spReadU64(q2 + BigInt(0x28));
        if (s2 >= LO && s2 <= HI) return s2.toString();
      }
    } catch (e) {}
    return "";
  }

  function spGetGps() {
    if (S.gpsObj) return S.gpsObj;
    try { S.gpsObj = StaticFindObject("/Script/Engine.Default__GameplayStatics"); } catch (e) {}
    return S.gpsObj;
  }
  function spGetSu() {
    if (S.suObj) return S.suObj;
    try { S.suObj = StaticFindObject("/Script/FSD.Default__FSDSteamUtils"); } catch (e) {}
    return S.suObj;
  }

  function spFreshRoom() {
    return { gsAddr: "", psMeta: {}, lastList: [] }; // psMeta[psAddr] = { sid:str, sidTried:int, name:str }
  }

  function spGetLocalPsAndInfo(mw, gsAddr, now) {
    // 本地 Steam 名缓存 60s 内复用；本地 PlayerState 地址在当前 gs 代次内取
    var localPsAddr = "";
    var pc = null;
    var modActor = S.modActor;
    if (spSafeObj(modActor)) pc = spGet(modActor, "LocalPlayer");
    if (!pc) {
      var mb = spGet(mw, "ModBP");
      if (spSafeObj(mb)) {
        S.modActor = mb; S.modActorAddr = addrStr(mb);
        pc = spGet(mb, "LocalPlayer");
      }
    }
    if (!pc) {
      var gps = spGetGps();
      if (gps) {
        try { pc = spCall(gps, "GetPlayerController", mw, 0); } catch (e) { pc = null; }
      }
    }
    if (spSafeObj(pc)) {
      var lps = spGet(pc, "PlayerState");
      if (spSafeObj(lps)) {
        localPsAddr = addrStr(lps);
        if (!S.localSteamId) S.localSteamId = spSteamIdOfSafe(lps);
      }
    }
    if (S.localSteamId && !S.localPsAddrForGs) { /* noop */ }
    if (now - S.localInfoAt > 60000 || !S.localSteamName) {
      var su = spGetSu();
      if (su) {
        try {
          var nm = spCall(su, "GetPlayerSteamName");
          if (typeof nm === "string" && nm && nm !== "None" && nm.indexOf("ERR") !== 0 && nm.length <= 64) {
            S.localSteamName = nm;
            S.localInfoAt = now;
          }
        } catch (e2) {}
      }
      if (S.localSteamName) S.localInfoAt = now;
    }
    return localPsAddr;
  }

  // 读取当前房间玩家快照：返回 { ok, list, gsAddr, allFailed }
  function spReadPlayerSnapshot(mw, room, now) {
    // 没有通过预筛且 ModBP 非空的窗口上下文时：绝不调 GetGameState、不读玩家（返回空交由上层显示等待提示）
    if (!mw || !spSafeObj(mw) || !spGet(mw, "ModBP")) return { ok: false, list: [], gsAddr: "" };
    var gps = spGetGps();
    if (!gps) return { ok: false, list: [], gsAddr: "" };
    S.stats.getGameStateCalls++;
    // 返回 null 属正常切图过渡（不触发异常刹车）；抛异常或 ERR 字符串则向上抛给单拍刹车（不吞掉重试）
    var gs = spCall(gps, "GetGameState", mw);
    if (!spSafeObj(gs)) {
      // 暂时读不到 GameState：不返回上一间房数据；若本页尚未拿到过本世界快照则给空列表
      return { ok: false, list: [], gsAddr: "" };
    }
    var gsAddr = addrStr(gs);
    if (room.gsAddr && gsAddr !== room.gsAddr) {
      // 世界/GameState 已更换：立即清空旧 PlayerArray 缓存、sid 缓存和本地旧状态
      room.psMeta = {};
      room.lastList = [];
    }
    room.gsAddr = gsAddr;

    var arr = spGet(gs, "PlayerArray");
    if (!arr || arr.length === undefined) return { ok: false, list: [], gsAddr: gsAddr };

    S.stats.playerReads++;
    var localPsAddr = spGetLocalPsAndInfo(mw, gsAddr, now);
    var list = [];
    for (var i = 0; i < arr.length; i++) {
      var ps = arr[i];
      if (!spSafeObj(ps)) continue; // 半销毁 PS 绝不调 GetPlayerName
      var pa = addrStr(ps);
      var meta = room.psMeta[pa];
      if (!meta) { meta = { sid: "", sidTried: 0, name: "" }; room.psMeta[pa] = meta; }

      var name = meta.name;
      // 单个 PlayerState 调用异常立即向上抛出，绝不继续遍历剩余玩家制造 SEH 风暴（远离阈值 5 的 Timer 熔断）
      var nv = spCall(ps, "GetPlayerName");
      name = (typeof nv === "string" && nv !== "None" && nv.indexOf("ERR") !== 0) ? nv : "";
      meta.name = name;

      var sid = meta.sid;
      // 首次出现或 sid 未解析时读取；昵称变化时重读一次身份以防 PlayerState 对象池地址被复用给另一个玩家
      if (!sid && meta.sidTried < 10) {
        meta.sidTried++;
        var got = spSteamIdOfSafe(ps);
        if (got) { sid = got; meta.sid = sid; }
      } else if (meta.prevName !== undefined && meta.prevName !== name) {
        var got2 = spSteamIdOfSafe(ps);
        if (got2 && got2 !== meta.sid) { sid = got2; meta.sid = sid; meta.sidTried = 0; }
      }
      meta.prevName = name;

      var local = (localPsAddr !== "" && pa === localPsAddr) || (sid !== "" && S.localSteamId !== "" && sid === S.localSteamId);
      list.push({ ps: ps, psAddr: pa, name: name, sid: sid, local: local });
    }

    // 本地置顶（稳定排序，其余保持 PlayerArray 顺序）
    list.sort(function (a, b) { return (a.local ? 0 : 1) - (b.local ? 0 : 1); });
    room.lastList = list;
    return { ok: true, list: list, gsAddr: gsAddr };
  }

  // 成员签名（成员顺序/psAddr/名字/local/sid 是否具备）——用于判断是否需要重排行布局
  function spMemberSig(list) {
    var parts = [];
    for (var i = 0; i < list.length; i++) {
      var p = list[i];
      parts.push(p.psAddr + ":" + p.name + ":" + (p.local ? "1" : "0") + ":" + (p.sid ? "1" : "0"));
    }
    return parts.join("|");
  }

  // ---------------- 表格构建（按需建行、原子提交、零 AddToRoot） ----------------
  function spEnsureWidgetClasses() {
    return !!(spGetClass("/Script/UMG.TextBlock") && spGetClass("/Script/UMG.VerticalBox") &&
      spGetClass("/Script/UMG.HorizontalBox") && spGetClass("/Script/UMG.SizeBox") &&
      spGetClass("/Script/UMG.Border") && spGetClass("/Script/UMG.Button"));
  }

  function spCreateRowControls(pageObj, ui, rIdx) {
    var row = {
      border: null, hb: null, sb: [null, null, null], cells: [null, null, null], btn: null, cbId: null,
      hidden: true, lastBgKey: "", lastVis: -1,
      memo: { texts: ["", "", ""], textOk: [false, false, false], fonts: [{ ok: false, size: 0 }, { ok: false, size: 0 }, { ok: false, size: 0 }] }
    };
    var rBorder = spNewBorder(pageObj);
    if (!rBorder) return null;
    ui.owned.push(rBorder); row.border = rBorder;
    spSetCol(rBorder, 0, 0, 0, 0);

    var rHB = spNewHB(pageObj);
    if (!rHB) return null;
    ui.owned.push(rHB); row.hb = rHB;
    if (!spSetContent(rBorder, rHB)) return null;

    for (var i = 0; i < 3; i++) {
      var sb = spNewSB(pageObj);
      if (!sb) return null;
      ui.owned.push(sb); row.sb[i] = sb;
      spTry(function () { spCall(sb, "SetWidthOverride", SP_COL_W[i]); });
      spTry(function () { spCall(sb, "SetMinDesiredWidth", SP_COL_W[i]); });
      if (!spAddToHB(rHB, sb)) return null;

      var tb = spNewTB(pageObj);
      if (!tb) return null;
      ui.owned.push(tb); row.cells[i] = tb;

      if (i === 2) {
        var btn = spNewBtn(pageObj);
        if (btn) {
          ui.owned.push(btn);
          row.btn = btn;
          spTry(function () { spCall(btn, "SetBackgroundColor", { R: 1, G: 1, B: 1, A: 0 }); });
          if (!spSetContent(sb, btn) || !spSetContent(btn, tb)) return null;
        } else {
          if (!spSetContent(sb, tb)) return null;
        }
        spSetTextColor(tb, SP_LINK_R, SP_LINK_G, SP_LINK_B, 1);
      } else {
        if (!spSetContent(sb, tb)) return null;
      }
    }

    var slot = spAddToVB(ui.rootVB, rBorder);
    if (!slot) return null;
    spTry(function () { spCall(slot, "SetPadding", { Left: 0, Top: SP_ROW_H_PAD, Right: 0, Bottom: SP_ROW_H_PAD }); });
    spTry(function () { spCall(rBorder, "SetVisibility", 1); });
    row.hidden = true; row.lastVis = 1;
    ui.rows.push(row);
    return row;
  }

  function spCreateEmptyTB(ui) {
    if (ui.empty && ui.emptyMemo) return ui.empty;
    var et = spNewTB(ui.page);
    if (!et) return null;
    ui.owned.push(et);
    ui.empty = et;
    ui.emptyMemo = { texts: [""], textOk: [false], fonts: [{ ok: false, size: 0 }], vis: -1 };
    spAddToVB(ui.rootVB, et);
    return et;
  }

  function spBuildTableAtomic(p, list, now) {
    var pageObj = p.page;
    var t0 = Date.now();
    if (!spEnsureWidgetClasses()) return null;
    var wt = spGet(pageObj, "WidgetTree");
    var root = wt ? spGet(wt, "RootWidget") : null;
    if (!spSafeObj(root)) return null;

    // 创建 ui 记录并立即登记到 pendingBuilds（在创建任何控件之前！）
    var ui = {
      page: pageObj, pageAddr: p.pageAddr, mw: S.mw, root: root, rootAddr: addrStr(root),
      rootVB: null, rows: [], empty: null, emptyMemo: null,
      owned: [], cbIds: [], committed: false, disposed: false, disposeTries: 0,
      hiddenOrig: [], currentList: [], lastClickAt: 0, gen: p.gen,
      staticFonts: []
    };
    S.pendingBuilds.push(ui);

    // 组装整棵 rootVB（尚未挂到屏幕 root 上；若中途异常丢弃，未挂屏部分无强引用会被 GC 回收，cbIds 尚未绑定时为 0）
    var vb = spNewVB(pageObj);
    if (!vb) return null;
    ui.rootVB = vb; ui.owned.push(vb);

    var titleHB = spNewHB(pageObj); if (!titleHB) return null; ui.owned.push(titleHB);
    var ts = spAddToVB(vb, titleHB); if (!ts) return null;
    spTry(function () { spCall(ts, "SetPadding", { Left: 0, Top: 0, Right: 0, Bottom: 10 }); });

    var titleTB = spNewTB(pageObj); if (!titleTB) return null; ui.owned.push(titleTB);
    if (!spAddToHB(titleHB, titleTB)) return null;
    var titleMemo = { texts: [""], textOk: [false], fonts: [{ ok: false, size: 0 }] };
    spSetTextIfChanged(titleTB, "照妖镜", titleMemo, 0);
    if (!spApplyFont(titleTB, 34, titleMemo.fonts[0])) { /* 字体稍后按 memo 补 */ }

    var tipTB = spNewTB(pageObj); if (!tipTB) return null; ui.owned.push(tipTB);
    if (!spAddToHB(titleHB, tipTB)) return null;
    var tipMemo = { texts: [""], textOk: [false], fonts: [{ ok: false, size: 0 }] };
    spSetTextIfChanged(tipTB, "    游戏昵称可改 · Steam 名与 ID 实时对照（点击 SteamID 打开资料页）", tipMemo, 0);
    spApplyFont(tipTB, 18, tipMemo.fonts[0]);

    var hBorder = spNewBorder(pageObj); if (!hBorder) return null; ui.owned.push(hBorder);
    spSetCol(hBorder, 0.20, 0.15, 0.07, 0.92);
    var hbSlot = spAddToVB(vb, hBorder); if (!hbSlot) return null;
    spTry(function () { spCall(hbSlot, "SetPadding", { Left: 0, Top: 0, Right: 0, Bottom: 8 }); });
    var hHB = spNewHB(pageObj); if (!hHB) return null; ui.owned.push(hHB);
    if (!spSetContent(hBorder, hHB)) return null;

    var titles = ["房间内昵称", "Steam 名", "SteamID"];
    ui.headerMemos = [];
    ui.headerTbs = [];
    for (var hi = 0; hi < 3; hi++) {
      var hsb = spNewSB(pageObj); if (!hsb) return null; ui.owned.push(hsb);
      spTry(function (idx) { return function () { spCall(hsb, "SetWidthOverride", SP_COL_W[idx]); spCall(hsb, "SetMinDesiredWidth", SP_COL_W[idx]); }; }(hi));
      if (!spAddToHB(hHB, hsb)) return null;
      var htb = spNewTB(pageObj); if (!htb) return null; ui.owned.push(htb);
      if (!spSetContent(hsb, htb)) return null;
      var hm = { texts: [""], textOk: [false], fonts: [{ ok: false, size: 0 }] };
      spSetTextIfChanged(htb, titles[hi], hm, 0);
      spApplyFont(htb, 23, hm.fonts[0]);
      ui.headerMemos.push(hm);
      ui.headerTbs.push(htb);
    }
    ui.staticMemos = [{ tb: titleTB, sz: 34, m: titleMemo }, { tb: tipTB, sz: 18, m: tipMemo }];

    // 按当前人数创建行（不预建 12 行；超过单拍上限时首拍先建首批，余下由 0ms 微拍补齐，彻底避开 250ms Budget）
    var nRows = Math.min(list.length, SP_MAX_ROWS, SP_BUILD_BATCH_ROWS);
    for (var r = 0; r < nRows; r++) {
      if (!spCreateRowControls(pageObj, ui, r)) return null;
    }
    // 空状态控件按需（首屏若 0 人或超上限才创建；否则后续需要时再建）
    if (list.length === 0 || list.length > SP_MAX_ROWS) {
      if (!spCreateEmptyTB(ui)) return null;
    }

    // 清理同一 SteamPage 根下残留的 VerticalBox（仅本 MOD 私有 page 实例首次建表前一次；按实例对象处理）
    try {
      if (typeof spCall(root, "GetChildrenCount") === "number") {
        var cnt = spCall(root, "GetChildrenCount");
        for (var ci = cnt - 1; ci >= 0; ci--) {
          var child = spCall(root, "GetChildAt", ci);
          if (child && child !== vb && addrStr(child) !== addrStr(vb)) {
            try {
              var cn = child.GetFullName();
              if (typeof cn === "string" && cn.indexOf("VerticalBox ") === 0) {
                spCall(child, "RemoveFromParent");
              } else {
                var cvis = spGet(child, "Visibility");
                if (cvis === 0) {
                  spCall(child, "SetVisibility", 1);
                  ui.hiddenOrig.push({ obj: child, vis: 0 });
                }
              }
            } catch (eC) {}
          }
        }
      } else {
        // 无 GetChildrenCount 模拟环境下兜底读 Slots
        var slots = spGet(root, "Slots");
        if (slots && slots.length !== undefined) {
          for (var si = 0; si < slots.length; si++) {
            var sc = slots[si] ? spGet(slots[si], "Content") : null;
            if (sc && addrStr(sc) !== addrStr(vb)) {
              try {
                var scn = sc.GetFullName();
                if (typeof scn === "string" && scn.indexOf("VerticalBox ") === 0) spCall(sc, "RemoveFromParent");
              } catch (eS) {}
            }
          }
        }
      }
    } catch (eR) {}

    // 原子提交：挂到 page 的 CanvasPanel
    var rootSlot = null;
    try { rootSlot = spCall(root, "AddChildToCanvas", vb); } catch (eA) { rootSlot = null; }
    if (!rootSlot) return null; // 提交失败：pendingBuilds 中保留，下一轮清扫释放
    spTry(function () { spCall(rootSlot, "SetAnchors", { Minimum: { X: 0, Y: 0 }, Maximum: { X: 1, Y: 1 } }); });
    spTry(function () { spCall(rootSlot, "SetOffsets", { Left: 32, Top: 20, Right: 32, Bottom: 20 }); });
    spTry(function () { spCall(vb, "SetVisibility", 0); });

    // 绑定已有行按钮（按固定槽位行号闭包，点击时从 ui.currentList[rIdx] 动态取，且校验 ui 仍是当前活跃 ui）
    for (var bi = 0; bi < ui.rows.length; bi++) {
      if (!spBindRowButton(ui, bi)) {
        // 真正原子化：任一按钮绑定失败立即就地回滚已挂屏的 rootVB 与已绑委托，绝不留半成品在屏幕上
        spDisposeUiSafe(ui);
        for (var rj = S.pendingBuilds.length - 1; rj >= 0; rj--) {
          if (S.pendingBuilds[rj] === ui) S.pendingBuilds.splice(rj, 1);
        }
        return null;
      }
    }

    ui.committed = true;
    // 从 pendingBuilds 移除
    for (var pi = S.pendingBuilds.length - 1; pi >= 0; pi--) {
      if (S.pendingBuilds[pi] === ui) S.pendingBuilds.splice(pi, 1);
    }
    p.ui = ui;
    p.everRefreshed = false;
    p.memberSig = "";
    return ui;
  }

  function spBindRowButton(ui, rIdx) {
    var row = ui.rows[rIdx];
    if (!row || !row.btn) return true; // 无按钮（Button 类不可用）不强制
    if (row.cbId !== null && row.cbId !== undefined) return true; // 每按钮只绑一次
    if (typeof BindDelegateCallback !== "function") return true;
    var cbId = null;
    try {
      cbId = BindDelegateCallback(row.btn, "OnClicked", function () {
        spOpenSteamProfile(ui, rIdx);
      });
    } catch (e) { cbId = null; }
    if (typeof cbId === "number" && cbId >= 0) {
      row.cbId = cbId;
      ui.cbIds.push(cbId);
      S.stats.boundCount++;
      return true;
    }
    return false;
  }

  // 点击打开 Steam 资料页：1s 防连点、代次校验、行号映射、点击前实时复核 PlayerState 身份与 sid
  function spOpenSteamProfile(ui, rowIndex) {
    try {
      if (!ui || S.destroyed || !spAlive() || S.inLoadMap || S.mode !== "PAGE" || !S.page) return;
      if (S.page.ui !== ui || ui.gen !== S.page.gen || ui.disposed) return; // 旧页面表格拒绝打开
      var now = Date.now();
      if (now - ui.lastClickAt < 1000) return;
      var list = ui.currentList || [];
      if (rowIndex < 0 || rowIndex >= list.length) return;
      var p = list[rowIndex];
      if (!p || !p.sid) return;
      var sid = String(p.sid);
      if (!/^7656\d{13}$/.test(sid)) return;
      // 点击前复核该玩家对象仍有效且内存中的 SteamID 与快照一致，防对象复用串人
      if (p.ps) {
        if (!spSafeObj(p.ps)) return;
        var curSid = spSteamIdOfSafe(p.ps);
        if (!curSid || curSid !== sid) {
          spRefreshPageData(S.page, Date.now(), true);
          return; // 无法确认身份一致，拒绝打开错误资料
        }
      }
      ui.lastClickAt = now;
      var su = spGetSu();
      if (su) {
        spCall(su, "OpenURLInSteamBrowser", "https://steamcommunity.com/profiles/" + sid);
        spLog("open Steam overlay browser profile requested");
      }
    } catch (e) {}
  }

  // 写单个 cell 文本与自适应字号（文本不变直接跳过字号计算）
  function spWriteCell(row, ci, text) {
    var m = row.memo;
    if (m.texts[ci] === text && m.textOk[ci]) {
      // 若字体曾失败且未补成功，仅补该格字体
      if (!m.fonts[ci].ok) spApplyFont(row.cells[ci], m.fonts[ci].size || SP_FONT_BASE, m.fonts[ci]);
      return;
    }
    var sz = spFitFontSize(text, ci);
    var okT = spSetTextIfChanged(row.cells[ci], text, m, ci);
    if (m.fonts[ci].size !== sz || !m.fonts[ci].ok) {
      spApplyFont(row.cells[ci], sz, m.fonts[ci]);
    }
    if (!okT) { /* 下轮重试 */ }
  }

  function spApplyRowToPlayer(ui, rIdx, p, now) {
    var row = ui.rows[rIdx];
    if (!row) return;
    if (row.lastVis !== 0 || row.hidden) {
      try { spCall(row.border, "SetVisibility", 0); } catch (e) {}
      row.hidden = false; row.lastVis = 0;
    }
    // 背景色：本地高亮暖金；奇数行极淡斑马纹；偶数透明
    var bgKey = p.local ? "L" : ((rIdx % 2 === 1) ? "Z" : "N");
    if (row.lastBgKey !== bgKey) {
      if (bgKey === "L") spSetCol(row.border, 0.85, 0.55, 0.14, 0.28);
      else if (bgKey === "Z") spSetCol(row.border, 1, 1, 1, 0.04);
      else spSetCol(row.border, 0, 0, 0, 0);
      row.lastBgKey = bgKey;
    }
    var dispName = p.name;
    if (!dispName) dispName = p.local ? (S.localSteamName || "我") : "…";
    var t0 = dispName + (p.local ? "（你）" : "");
    var t1 = spDisplaySteamName(p.sid, p.local, now);
    var t2 = p.sid || "—";
    spWriteCell(row, 0, t0);
    spWriteCell(row, 1, t1);
    spWriteCell(row, 2, t2);
  }

  function spSetEmptyState(ui, text, visible) {
    if (!visible) {
      if (ui.empty && ui.emptyMemo && ui.emptyMemo.vis !== 1) {
        try { spCall(ui.empty, "SetVisibility", 1); ui.emptyMemo.vis = 1; } catch (e) {}
      }
      return;
    }
    var et = spCreateEmptyTB(ui);
    if (!et) return;
    var m = ui.emptyMemo;
    spSetTextIfChanged(et, text, m, 0);
    if (!m.fonts[0].ok) spApplyFont(et, 22, m.fonts[0]);
    if (m.vis !== 0) {
      try { spCall(et, "SetVisibility", 0); m.vis = 0; } catch (e2) {}
    }
  }


  // 只更新某个 sid 对应的行的 Steam 名单元格（网络回调专用，不重排其他行）
  function spRefreshSteamNameCellsForSid(sid) {
    if (!S.page || S.mode !== "PAGE" || !S.page.ui || S.page.ui.disposed) return;
    var p = S.page, ui = p.ui, now = Date.now();
    var list = ui.currentList || [];
    for (var i = 0; i < list.length && i < ui.rows.length; i++) {
      if (list[i] && list[i].sid === sid && !list[i].local) {
        spWriteCell(ui.rows[i], 1, spDisplaySteamName(sid, false, now));
      }
    }
  }

  // 页面数据刷新（玩家读取、按需补行、差异写入、网络入队；reuseSnap 非空时直接复用避免首开重复读快照）
  function spRefreshPageData(p, now, forceMembers, reuseSnap) {
    var t0 = Date.now();
    var ui = p.ui;
    if (!ui || ui.disposed || S.mode !== "PAGE" || S.page !== p) return { moreRowsPending: false };

    // 静态字体若因 Carbon 延迟未成功，仅补未成功项
    if (ui.staticMemos) {
      for (var si = 0; si < ui.staticMemos.length; si++) {
        var sm = ui.staticMemos[si];
        if (sm.m.fonts[0].size === 0 || !sm.m.fonts[0].ok) spApplyFont(sm.tb, sm.sz, sm.m.fonts[0]);
      }
    }
    if (ui.headerMemos) {
      for (var hi = 0; hi < ui.headerMemos.length; hi++) {
        var hm = ui.headerMemos[hi];
        if (!hm.fonts[0].ok) spApplyFont(hm.texts ? spGetHeaderTb(ui, hi) : null, 23, hm.fonts[0]);
      }
    }

    var snap = reuseSnap || spReadPlayerSnapshot(ui.mw || S.mw, p.room || (p.room = spFreshRoom()), now);
    var list = snap.ok ? snap.list : [];
    if (!snap.ok && snap.gsAddr === "") {
      // 暂时读不到 GameState：若本世界已有最近有效列表可短暂保留，否则显示空状态；跨世界已在上层清掉
      list = (p.room && p.room.gsAddr && p.room.lastList) ? p.room.lastList : [];
    }

    var shown = list.slice(0, SP_MAX_ROWS);
    // 重排判定：成员签名变化（含 sid 从有到无/从无到有、名字变化、顺序变化、人数变化）或强制
    var sig = spMemberSig(shown) + "#" + list.length;
    var membersChanged = forceMembers || (p.memberSig !== sig) || (ui.currentList.length !== shown.length);

    // 确保行数足够（按每拍最多 SP_BUILD_BATCH_ROWS 行增量补齐，防止 8~12 人房单拍超 250ms Budget）
    var wantRows = shown.length;
    var addedThisTick = 0;
    while (ui.rows.length < wantRows && addedThisTick < SP_BUILD_BATCH_ROWS) {
      if (!spCreateRowControls(ui.page, ui, ui.rows.length)) break;
      if (!spBindRowButton(ui, ui.rows.length - 1)) {
        // 绑定失败：隐藏该行并停止继续补行
        var badRow = ui.rows[ui.rows.length - 1];
        if (badRow && badRow.border) { try { spCall(badRow.border, "SetVisibility", 1); } catch (eB) {} }
        break;
      }
      addedThisTick++;
    }
    var moreRowsPending = ui.rows.length < wantRows;
    var activeCount = Math.min(wantRows, ui.rows.length);
    ui.currentList = shown.slice(0, activeCount); // 点击目标即时绑定到当前已建有效快照

    // 隐藏多余行（清点击目标对应关系由 currentList 已保证；隐藏行不会被点到）
    for (var r = 0; r < ui.rows.length; r++) {
      var row = ui.rows[r];
      if (r >= activeCount) {
        if (!row.hidden) {
          try { spCall(row.border, "SetVisibility", 1); } catch (e) {}
          row.hidden = true; row.lastVis = 1;
        }
        continue;
      }
      var pl = shown[r];
      if (membersChanged || row.hidden || row.memo.texts[0] === "") {
        spApplyRowToPlayer(ui, r, pl, now);
      } else {
        // 成员没变，但 Steam 名查询结果或本地名可能刚更新（兜底差异检查，文本不变则 0 写入）
        spWriteCell(row, 1, spDisplaySteamName(pl.sid, pl.local, now));
        if (!pl.local) spWriteCell(row, 2, pl.sid || "—");
      }
    }
    p.memberSig = moreRowsPending ? "" : sig;

    if (list.length === 0) {
      spSetEmptyState(ui, "正在读取房间玩家…", true);
    } else if (list.length > SP_MAX_ROWS) {
      spSetEmptyState(ui, "房间共 " + list.length + " 人，超过支持上限（仅显示并可点击前 12 人）", true);
    } else {
      spSetEmptyState(ui, "", false);
    }

    spEnqueueMissingNames(shown, now);
    var dt = Date.now() - t0;
    S.stats.lastRefreshMs = dt;
    if (p.everRefreshed) pushSample(S.stats.refreshMsSamples, dt);
    p.everRefreshed = true;
    return { moreRowsPending: moreRowsPending };
  }

  function spGetHeaderTb(ui, idx) {
    try {
      // headerMemos 顺序对应 hHB 下第 idx 个 SizeBox 的 TextBlock；为免遍历 Slots，直接在构建时存引用
      return ui.headerTbs ? ui.headerTbs[idx] : null;
    } catch (e) { return null; }
  }

  // ---------------- 页面生命周期与唯一调度器 ----------------
  function spSchedulePageTick(p, delayMs) {
    if (S.mode !== "PAGE" || S.page !== p || S.destroyed || !spAlive() || S.inLoadMap) return;
    if (p.timerId !== null) return; // 严格最多一个页面定时器
    var gen = p.gen;
    p.timerId = spSetTimeout(function () {
      if (S.destroyed || !spAlive()) return;
      if (S.mode !== "PAGE" || S.page !== p || p.gen !== gen) return; // 旧代次定时器不工作
      p.timerId = null; // 消费本次单次定时器
      p.wantFastTick = false;
      // Budget Interrupt 防死锁保护：在进入可能触发 250ms 引擎中断的 body 之前，先预预约默认 1s 续拍。
      // 若 body 内部退出/切页/刹车，spExitPageSync 会立刻清掉 p.timerId（保持关窗严格 0 定时器）；
      // 若 body 被 QuickJS Budget interrupt 强杀逃逸整个 try/catch，预预约的续拍会在 1s 后自动恢复清扫并继续渲染！
      spSchedulePageTick(p, p.nextDelayMs || PAGE_TICK_MS);
      try {
        spPageTickBody(p);
      } catch (e) {
        // 本拍异常已被单拍内即停机制限制为最多 1 次引擎异常；连续 2 拍异常即自刹休眠（远离引擎阈值 5）
        S.errStreak++;
        S.lastErrAt = Date.now();
        if (S.errStreak >= 2) {
          var savedPageObj = p.page, savedMwObj = S.mw;
          spLog("WARN: 2 consecutive engine/page errors, self-braking into sleep to protect Timer circuit breaker");
          spEnterSleep("error-brake", null);
          if (!S.autoBrakeRetried && savedPageObj && !S.inLoadMap) {
            S.autoBrakeRetried = true;
            S.brakeTimer = spSetTimeout(function () {
              S.brakeTimer = null;
              if (S.destroyed || !spAlive() || S.inLoadMap || S.mode !== "SLEEP") return;
              // 15s 冷静期后仅尝试一次恢复；若再失败会再次触发刹车且 autoBrakeRetried 已为 true 不再自动重试
              if (savedMwObj && spSafeObj(savedMwObj)) spSignalPageOpen(savedPageObj, savedMwObj, "BrakeRecoverOnce");
            }, 15000);
          }
          return;
        }
      }
      if (S.mode === "PAGE" && S.page === p && p.gen === gen && !S.inLoadMap) {
        if (p.wantFastTick) {
          // 需要立刻进入下一微拍（首帧填文本/字体或补齐 5~12 人剩余行）：把预设 1s 替换为 0ms
          if (p.timerId !== null) { spClearTimeout(p.timerId); p.timerId = null; }
          spSchedulePageTick(p, 0);
        } else if (p.timerId === null) {
          spSchedulePageTick(p, p.nextDelayMs || PAGE_TICK_MS);
        }
      }
    }, delayMs);
  }

  // 校验窗口/页面仍有效且正在显示；返回 true/false（false 时调用方应退出页面）
  // 从 page 沿 UWidget 原生 GetParent() 向上找宿主 ModHub_C 窗口（仅未缓存 mw 时用，零全局扫描）
  function spFindMwFromPage(pageObj) {
    var cur = pageObj;
    for (var i = 0; i < 5 && cur; i++) {
      try {
        var fn = cur.GetFullName();
        if (typeof fn === "string" && fn.indexOf("ModHub_C ") === 0) return cur;
        cur = spCall(cur, "GetParent");
      } catch (e) { return null; }
    }
    return null;
  }

  function spVerifyPageActive(p, now) {
    if (!spSafeObj(p.page)) return false; // page 自身已失效立即退出
    var mw = S.mw;
    if (!mw && S.modActor && spSafeObj(S.modActor)) {
      var wm = spGet(S.modActor, "Widget_ModHub");
      if (wm) { mw = wm; S.mw = mw; S.mwAddr = addrStr(mw); }
    }
    if (!mw) {
      var foundMw = spFindMwFromPage(p.page);
      if (foundMw) {
        S.mw = foundMw; S.mwAddr = addrStr(foundMw);
        var mb0 = spGet(foundMw, "ModBP");
        if (mb0) { S.modActor = mb0; S.modActorAddr = addrStr(mb0); }
        if (p.ui) p.ui.mw = foundMw;
        mw = foundMw;
      } else {
        return false; // 无有效窗口上下文：退出页面，等待下一次带窗口的事件通知，不读任何玩家
      }
    }
    if (!spSafeObj(mw)) return false;
    var mb = spGet(mw, "ModBP");
    if (!mb || !spSafeObj(mb)) return false;
    // 视口挂载确认：每 2s 或首次调用原生 C++ IsInViewport（预筛已通过，单次对已知窗口调用安全）
    if (!p.vpCheckAt || now - p.vpCheckAt >= 2000) {
      p.vpCheckAt = now;
      try {
        var iv = CallFunction(mw, "IsInViewport");
        S.stats.readByteCalls += 0;
        if (iv !== true) return false; // 非 true（false / undefined / ERR 字符串）均视为当前不在视口
      } catch (e) { return false; }
    }
    // 当前显示页确认：用原生 C++ PageContainer.GetChildrenCount/GetChildAt（不读 Slots 数组）
    var pc = spGet(mw, "PageContainer");
    if (pc) {
      try {
        var cc = CallFunction(pc, "GetChildrenCount");
        if (typeof cc === "number") {
          var found = false;
          for (var i = 0; i < cc && i < SP_PAGE_CHILD_SCAN_MAX; i++) {
            var ch = CallFunction(pc, "GetChildAt", i);
            if (ch && addrStr(ch) === p.pageAddr) { found = true; break; }
          }
          if (!found) {
            // 部分布局可能放在 PageScrollBox，再查一次
            var psb = spGet(mw, "PageScrollBox");
            if (psb) {
              var cc2 = CallFunction(psb, "GetChildrenCount");
              if (typeof cc2 === "number") {
                for (var j = 0; j < cc2 && j < SP_PAGE_CHILD_SCAN_MAX; j++) {
                  var ch2 = CallFunction(psb, "GetChildAt", j);
                  if (ch2 && addrStr(ch2) === p.pageAddr) { found = true; break; }
                }
              }
            }
          }
          if (!found) return false;
        }
      } catch (e2) { return false; }
    }
    return true;
  }

  function spPageTickBody(p) {
    var now = Date.now();
    spSweepLists(); // 先清扫上次未完成的半成品构建与待释放资源

    if (!spVerifyPageActive(p, now)) {
      spExitPageToHubOrSleep("page-inactive");
      return;
    }

    // 若 ui 存在但 rootVB 被外部从父级摘除（根容器变化），释放并允许重建
    if (p.ui && !p.ui.disposed && p.ui.rootVB) {
      var needRebuild = false;
      try {
        var parent = CallFunction(p.ui.rootVB, "GetParent");
        if (!parent || addrStr(parent) !== p.ui.rootAddr) needRebuild = true;
      } catch (e) { needRebuild = true; }
      if (needRebuild) {
        if (spDisposeUiSafe(p.ui)) p.ui = null;
        else { p.ui.gen = -1; p.ui = null; }
      }
    }

    if (!p.ui) {
      if (now < (p.nextBuildAt || 0)) return;
      var tB = Date.now();
      // 首次或重建：第 1 拍只取 1 次快照并建骨架 + 首批行 + 绑按钮；首帧写文本与字体拆到紧接着的 0ms 第 2 拍（各自独立 250ms Budget，且复用 snap 零重复读玩家）
      if (!p.room) p.room = spFreshRoom();
      var snap = spReadPlayerSnapshot(S.mw, p.room, now);
      var list = snap.ok ? snap.list : [];
      p.buildTriesInPage = (p.buildTriesInPage || 0) + 1;
      var ui = spBuildTableAtomic(p, list, now);
      if (!ui) {
        p.buildFails = (p.buildFails || 0) + 1;
        p.nextBuildAt = now + Math.min(8000, 1000 * p.buildFails); // 有限退避，不形成永久布尔锁
        if (p.buildFails >= 5) {
          p.nextBuildAt = now + 60000; // 连续失败拉长到 60s 一次（仅页面可见期调度器运行）
          if (!p.menuWarnLogged) { p.menuWarnLogged = true; spLog("WARN: table build failed repeatedly, backing off 60s while page open"); }
        }
        return;
      }
      var buildMs = Date.now() - tB;
      pushSample(S.stats.buildMsSamples, buildMs);
      S.stats.lastOpenBuildMs = buildMs;
      p.pendingInitSnap = snap;
      p.pendingBuildMs = buildMs;
      p.wantFastTick = true; // 立即进 0ms 第 2 拍填首帧文本、字体与启动查名
      S.errStreak = 0;
      return;
    }

    // 第 2 拍（或分批补行拍）：复用首拍快照填首帧数据，零二次 spReadPlayerSnapshot
    var reuseSnap = p.pendingInitSnap || null;
    p.pendingInitSnap = null;
    var isFirstFill = !p.everRefreshed;
    var refRes = spRefreshPageData(p, now, isFirstFill, reuseSnap);
    if (refRes && refRes.moreRowsPending) {
      p.wantFastTick = true;
      p.pendingInitSnap = reuseSnap; // 补齐 5~12 人剩余行期间继续复用本批快照，避免重复扫玩家
    }
    if (isFirstFill) {
      S.stats.lastOpenTotalMs = Date.now() - (p.createdAt || now);
      p.nextDelayMs = PAGE_TICK_MS;
      spStartNextDownload(Date.now());
      spLog("[PERF] open gen=" + p.gen + " shown=" + (p.ui ? p.ui.currentList.length : 0) +
        " ctrls=" + (p.ui ? p.ui.owned.length : 0) + " binds=" + (p.ui ? p.ui.cbIds.length : 0) +
        " buildMs=" + (p.pendingBuildMs || 0) + " totalOpenMs=" + S.stats.lastOpenTotalMs);
      S.errStreak = 0;
      return;
    }
    spCheckDownloadTimeouts(now);
    // 推进严格串行队列（正常由 80ms 短定时器推进，此处作兜底）
    if (!S.net.physicalBusy && S.net.queue.length > 0 && S.net.nextKickTimer === null) {
      spStartNextDownload(now);
      // 刚发起后立即刷一次「查询中…」状态（仅状态变化的格子会写）
      if (S.page === p && p.ui) spRefreshSteamNamePendingCells(now);
    }
    // 保存脏缓存（合并写入，间隔 >=5s）
    if (S.cacheDirty) spSaveCacheNow(false);
    // 页面可见期低频确认菜单中文未被外部刷回（3s 一次，只读 1 个 Text 字段）
    if (now - (p.lastMenuCheckAt || 0) >= 3000) {
      p.lastMenuCheckAt = now;
      spScheduleMenuFix(0);
    }
    S.errStreak = 0; // 完整成功无异常的一拍结束才清零连续异常计数
  }

  function spRefreshSteamNamePendingCells(now) {
    var p = S.page;
    if (!p || !p.ui) return;
    var list = p.ui.currentList || [];
    for (var i = 0; i < list.length && i < p.ui.rows.length; i++) {
      var it = list[i];
      if (it && !it.local && it.sid) spWriteCell(p.ui.rows[i], 1, spDisplaySteamName(it.sid, false, now));
    }
  }

  // 同步退出页面（立即作废代次、停定时器、断点击目标、清跨图引用；UI 释放进 pendingReleases 异步做）
  function spExitPageSync(targetMode) {
    var p = S.page;
    S.page = null; // 立即令所有闭包代次检查失效
    spCancelNextKick(); // 离开页面立即停掉队列短定时器，保证 HUB/SLEEP 0 定时器
    // 退出页面时同步取消刹车恢复定时器（新页面打开或手动关闭都以最新状态为准；仅 error-brake 路径在退出后重新排一次）
    if (S.brakeTimer !== null) { spClearTimeout(S.brakeTimer); S.brakeTimer = null; }
    if (p) {
      if (p.timerId !== null) { spClearTimeout(p.timerId); p.timerId = null; }
      if (p.ui) {
        // 同步先断点击与代次（纯 JS，零引擎调用，适合 Hook 回调内执行）；引擎释放放到 setTimeout(0) 离开 Hook 栈后做
        p.ui.currentList = [];
        p.ui.gen = -1;
        p.ui.logReleaseTarget = targetMode;
        S.pendingReleases.push(p.ui);
        p.ui = null;
      }
      p.room = null;
    }
    S.mode = targetMode; // "HUB" 或 "SLEEP"
    if (S.mode === "SLEEP") {
      S.menuFixGen++;
      if (S.menuFixTimer !== null) { spClearTimeout(S.menuFixTimer); S.menuFixTimer = null; }
      S.menuBt = null; S.menuBtMwAddr = "";
      // 休眠时不主动重试队列
      spClearNetQueue();
    }
    // 引擎释放与落盘统一交 setTimeout(0) 收尾（离开 Hook 回调栈后执行；同步逻辑已使页面与点击立即失效）
    spFlushReleasesSoon();
  }

  function spExitPageToHubOrSleep(reason) {
    var mwOk = false;
    try {
      if (S.mw && spSafeObj(S.mw) && spGet(S.mw, "ModBP")) {
        var iv = CallFunction(S.mw, "IsInViewport");
        mwOk = (iv === true);
      }
    } catch (e) { mwOk = false; }
    spExitPageSync(mwOk ? "HUB" : "SLEEP");
    if (S.mode === "HUB") {
      if (reason !== "hub-close") spScheduleMenuFix(120);
    } else {
      S.mw = null; S.mwAddr = ""; S.modActor = null; S.modActorAddr = "";
    }
  }

  function spEnterSleep(reason, selfAddrForGuard) {
    // 旧窗口/旧壳迟到关闭事件防护：若显式传入来源 selfAddr 且与当前窗口记录的 modActorAddr 不一致则忽略
    if (selfAddrForGuard && S.modActorAddr && selfAddrForGuard !== S.modActorAddr && S.mode !== "SLEEP") {
      S.stats.ignoredSignals++;
      return false;
    }
    spExitPageSync("SLEEP");
    S.mw = null; S.mwAddr = ""; S.modActor = null; S.modActorAddr = ""; S.shellAddr = S.shellAddr || "";
    S.stats.ignoredSignals += 0;
    return true;
  }

  // ---------------- 信号归一（所有 Hook 回调只调用这些轻量函数，幂等合并） ----------------
  function spResolveMwFromModActor(actorObj) {
    if (!actorObj) return null;
    var mw = spGet(actorObj, "Widget_ModHub");
    if (mw && addrStr(mw)) return mw;
    return null;
  }

  function spSignalHubOpen(mwCandidate, modActorCandidate, shellCandidate, source) {
    if (S.inLoadMap || S.destroyed || !spAlive()) return;
    if (shellCandidate) { var sa = addrStr(shellCandidate); if (sa) S.shellAddr = sa; }

    var mw = mwCandidate || null;
    if (!mw && modActorCandidate) mw = spResolveMwFromModActor(modActorCandidate);
    if (!mw && S.mw) mw = S.mw;
    if (!mw) {
      // 只收到壳 ModHubOpened 时，若无法从字段直接拿到 mw，不全局搜索，保持 SLEEP 等 On Hub Opened / Page 事件
      S.stats.ignoredSignals++;
      return;
    }

    var mwA = addrStr(mw);
    if (!mwA) return;
    var modActor = modActorCandidate || spGet(mw, "ModBP");
    var maAddr = addrStr(modActor);

    if (S.mode !== "SLEEP" && S.mwAddr === mwA) {
      // 同窗口重复打开信号幂等合并：不重置状态、不重建表、不重复排任务
      S.stats.ignoredSignals++;
      return;
    }

    // 切到新窗口或从休眠打开
    if (S.mode === "PAGE") spExitPageSync("HUB");
    else { S.mode = "HUB"; }
    S.mw = mw; S.mwAddr = mwA;
    if (modActor) { S.modActor = modActor; S.modActorAddr = maAddr; }
    S.menuBt = null; S.menuBtMwAddr = "";
    S.menuRetryCount = 0;
    S.menuFixGen++;
    spScheduleMenuFix(0);
  }

  function spSignalPageOpen(pageObj, mwCandidate, source) {
    if (S.inLoadMap || S.destroyed || !spAlive() || !pageObj) return;
    if (source !== "BrakeRecoverOnce" && (Date.now() - S.lastErrAt > 60000)) {
      // 仅在连续 60 秒无异常后才重置自动恢复预算；防「每次重开首拍必出 1 次 SEH」在长时间内累积撞满阈值 5
      S.autoBrakeRetried = false;
      S.errStreak = 0;
    }
    var pageAddr = addrStr(pageObj);
    if (!pageAddr) return;

    // 若同时传来 mwCandidate（如来自窗口）优先记录；否则优先沿 pageObj 父链反查其真实宿主 ModHub_C（防新窗口复用旧地址时误用旧引用）
    var mw = mwCandidate || spFindMwFromPage(pageObj) || S.mw || null;
    if (mw) {
      var mwA = addrStr(mw);
      var mb = spGet(mw, "ModBP");
      var mbA = addrStr(mb);
      // 注意：每次跨桥返回的 JS UObject 包装对象引用可能不同，必须按底层地址比对；同时比对 ModBP 地址以识别新窗口地址复用
      var winChanged = (S.mwAddr && S.mwAddr !== mwA) || (mbA && S.modActorAddr && S.modActorAddr !== mbA);
      if (winChanged && S.mode === "PAGE") {
        // 窗口已换成新窗口，旧页面不再适用
        spExitPageSync("HUB");
      }
      S.mw = mw; S.mwAddr = mwA;
      if (mb) { S.modActor = mb; S.modActorAddr = mbA; }
    }

    if (!spIsOurPageObj(pageObj)) {
      // 切到了其他 MOD 页面：若照妖镜正在打开则退出回 HUB；否则只按需修一次菜单
      S.stats.ignoredSignals++;
      if (S.mode === "PAGE") {
        spExitPageToHubOrSleep("switch-other-page");
      } else if (mw && S.mode === "SLEEP") {
        // 收到非本页 Page Open 说明 Hub 确实开着：进入 HUB（仅菜单修正一次，0 玩家读取）
        S.mode = "HUB";
        S.mw = mw; S.mwAddr = addrStr(mw);
        S.menuRetryCount = 0; S.menuFixGen++;
        spScheduleMenuFix(120);
      } else if (S.mode === "HUB") {
        S.menuRetryCount = 0;
        spScheduleMenuFix(120);
      }
      return;
    }

    // 目标页：同实例同窗口幂等合并
    if (S.mode === "PAGE" && S.page && S.page.pageAddr === pageAddr && S.page.mwAddr === (S.mwAddr || (mw ? addrStr(mw) : ""))) {
      S.stats.ignoredSignals++;
      return;
    }

    // 先退旧页（停旧定时器、释放旧 UI 引用），再建新一代次
    if (S.page) spExitPageSync(mw ? "HUB" : "SLEEP");
    S.mode = "PAGE";
    if (mw) { S.mw = mw; S.mwAddr = addrStr(mw); }
    if (!S.mwAddr || !S.mw) {
      // 尝试从缓存的 ModActor 取一次窗口字段（纯字段读，不扫描）
      if (S.modActor) {
        var w = spResolveMwFromModActor(S.modActor);
        if (w) { S.mw = w; S.mwAddr = addrStr(w); }
      }
    }

    var np = {
      gen: ++S.pageSeq, page: pageObj, pageAddr: pageAddr,
      mw: S.mw, mwAddr: S.mwAddr || (S.mw ? addrStr(S.mw) : ""),
      timerId: null, ui: null, room: spFreshRoom(),
      everRefreshed: false, memberSig: "", vpCheckAt: 0,
      attemptsBySid: {}, noRetry429: {}, queuedSeen: {},
      nextDelayMs: PAGE_TICK_MS, nextBuildAt: 0, buildFails: 0, buildTriesInPage: 0,
      lastMenuCheckAt: 0, createdAt: Date.now(), menuWarnLogged: false
    };
    S.page = np;
    S.menuRetryCount = 0;
    spScheduleMenuFix(0);
    spSchedulePageTick(np, 0); // 首次 0ms 立即工作，离开同步 Hook 栈后建表显示本地数据
  }

  function spSignalPageClose(pageObj, mwCandidate, source) {
    if (S.inLoadMap || S.destroyed || !spAlive()) return;
    if (S.mode !== "PAGE" || !S.page) return;
    var pa = pageObj ? addrStr(pageObj) : "";
    if (pa && pa !== S.page.pageAddr) {
      // 旧页面迟到的关闭通知：绝不关闭当前新页面
      S.stats.ignoredSignals++;
      return;
    }
    spExitPageToHubOrSleep("page-closed");
  }

  function spSignalShellClosed(shellObj) {
    // 壳 Actor ModHubClosed：若当前窗口与壳都不匹配且已休眠则忽略
    var sa = addrStr(shellObj);
    if (S.mode === "SLEEP") { S.stats.ignoredSignals++; return; }
    // 若记录了 shellAddr 且不一致（例如跨图后旧壳迟发事件），忽略
    if (S.shellAddr && sa && S.shellAddr !== sa) { S.stats.ignoredSignals++; return; }
    spEnterSleep("modhub-closed", S.modActorAddr ? S.modActorAddr : "");
    S.shellAddr = sa || S.shellAddr;
  }

  // ---------------- UFunction Hook 回调（极简、只识别目标/记状态/排后续工作） ----------------
  function spMkHookCb(handler, tag) {
    return function (selfObj, paramsArray) {
      if (S.destroyed || !spAlive() || S.inLoadMap) return;
      S.stats.hookHits++;
      try { handler(selfObj, paramsArray || []); } catch (e) { S.stats.ignoredSignals++; }
    };
  }

  var HOOK_TARGETS = [
    // 组 1：Hub 主控 Actor（全部零参数函数，移除带 UObject 参数易触发 safe_extract_hook_params AV 的 On Page Opened/Closed）
    { group: "hubActor", cls: CLS_MOD_ACTOR, fn: "On Hub Opened", critical: true, kind: "hubOpenActor" },
    { group: "hubActor", cls: CLS_MOD_ACTOR, fn: "On Hub Closed", critical: true, kind: "hubCloseActor" },
    { group: "hubActor", cls: CLS_MOD_ACTOR, fn: "OpenUI", critical: false, kind: "openUI" },
    { group: "hubActor", cls: CLS_MOD_ACTOR, fn: "CloseUI", critical: false, kind: "closeUI" },
    // 组 2：我们自己的页面类（零参数，self 直接就是 SteamPage_C 实例，实机验证零 AV）
    { group: "pageSelf", cls: CLS_STEAM_PAGE, fn: "HubPageOpened", critical: true, kind: "pageOpenSelf" },
    { group: "pageSelf", cls: CLS_STEAM_PAGE, fn: "HubPageClosed", critical: true, kind: "pageCloseSelf" },
    // 组 3：我们自己的壳 MOD Actor（零参数 IHubMod 接口）
    { group: "shellMod", cls: CLS_SHELL_ACTOR, fn: "ModHubOpened", critical: false, kind: "shellOpen" },
    { group: "shellMod", cls: CLS_SHELL_ACTOR, fn: "ModHubClosed", critical: false, kind: "shellClose" },
    // 组 4：窗口 Widget 的 Open Hub / Close Hub（零参数，覆盖 Esc 等仅走 Widget 的路径）
    { group: "hubWidget", cls: CLS_HUB_WIDGET, fn: "Open Hub", critical: false, kind: "widgetOpen" },
    { group: "hubWidget", cls: CLS_HUB_WIDGET, fn: "Close Hub", critical: false, kind: "widgetClose" }
  ];

  var hookCallbacks = {
    hubOpenActor: spMkHookCb(function (self) { spSignalHubOpen(null, self, null, "OnHubOpened"); }, "hubOpen"),
    hubCloseActor: spMkHookCb(function (self) {
      var sa = addrStr(self);
      if (S.mode === "SLEEP") { S.stats.ignoredSignals++; return; }
      spEnterSleep("OnHubClosed", sa);
    }, "hubClose"),
    pageOpenActor: spMkHookCb(function (self, params) {
      var page = params && params.length > 0 ? params[0] : null;
      var mw = self ? spResolveMwFromModActor(self) : null;
      spSignalPageOpen(page, mw, "OnPageOpened");
    }, "pageOpenActor"),
    pageCloseActor: spMkHookCb(function (self, params) {
      var page = params && params.length > 0 ? params[0] : null;
      spSignalPageClose(page, null, "OnPageClosed");
    }, "pageCloseActor"),
    openUI: spMkHookCb(function (self) { spSignalHubOpen(null, self, null, "OpenUI"); }, "openUI"),
    closeUI: spMkHookCb(function (self) { spEnterSleep("CloseUI", addrStr(self)); }, "closeUI"),
    pageOpenSelf: spMkHookCb(function (self) { spSignalPageOpen(self, null, "HubPageOpened"); }, "pageOpenSelf"),
    pageCloseSelf: spMkHookCb(function (self) { spSignalPageClose(self, null, "HubPageClosed"); }, "pageCloseSelf"),
    shellOpen: spMkHookCb(function (self) {
      var sa = addrStr(self);
      if (sa) S.shellAddr = sa;
      var mw = spResolveMwFromModActor(self) || S.mw;
      spSignalHubOpen(mw, null, self, "ShellModHubOpened");
    }, "shellOpen"),
    shellClose: spMkHookCb(function (self) { spSignalShellClosed(self); }, "shellClose"),
    widgetOpen: spMkHookCb(function (self) { spSignalHubOpen(self, null, null, "OpenHubWidget"); }, "widgetOpen"),
    widgetClose: spMkHookCb(function (self) { spEnterSleep("CloseHubWidget", ""); }, "widgetClose")
  };

  var hookRegisteredMap = {}; // key cls:fn -> true

  function spValidHookIds(ids) {
    if (!ids || typeof ids.length !== "number" || ids.length < 2) return false;
    var a = Number(ids[0]), b = Number(ids[1]);
    return isFinite(a) && isFinite(b) && a > 0 && b > 0;
  }

  function spRegisterOneTarget(t, clsLoadedMap) {
    var key = t.cls + ":" + t.fn;
    if (hookRegisteredMap[key]) return true;
    // 类级预筛：若该蓝图类尚未加载到内存，绝不调 RegisterHook 触发全对象表扫描和 400ms 卡顿
    if (clsLoadedMap && clsLoadedMap[t.cls] === false) return false;
    var ufn = spGetUFunction(t.cls, t.fn);
    if (!ufn) return false; // 函数对象尚不存在时不重复调 RegisterHook 刷屏
    S.stats.hookRegCalls++;
    var cb = hookCallbacks[t.kind];
    var ids = null;
    // 首选 HookUFunction(UFunction 对象)
    try {
      if (typeof HookUFunction === "function") ids = HookUFunction(ufn, null, cb);
    } catch (e1) { ids = null; }
    // 备选 RegisterHook(路径字符串)：仅当 UFunction 已存在但 HookUFunction 不可用/抛错时兜底
    if (!spValidHookIds(ids) && typeof RegisterHook === "function") {
      try { ids = RegisterHook(key, null, cb); } catch (e2) { ids = null; }
    }
    if (spValidHookIds(ids)) {
      hookRegisteredMap[key] = true;
      S.hookHandles.push({ kind: "ufn", ids: [ids[0], ids[1]] });
      S.hookGroups[t.group] = (S.hookGroups[t.group] || 0) + 1;
      return true;
    }
    return false;
  }

  function spCriticalHooksSatisfied() {
    // 关键唤醒能力判断：SteamPage_C 自身页面打开 + 关闭就绪，且 Hub 开关通道至少有其一
    var pageOpenOk = (S.hookGroups.pageSelf >= 1);
    var hubCloseOk = (S.hookGroups.hubActor >= 1) || (S.hookGroups.shellMod >= 1) || (S.hookGroups.hubWidget >= 1) || (S.hookGroups.pageSelf >= 1);
    var pageCloseOk = (S.hookGroups.pageSelf >= 2) || hookRegisteredMap[CLS_MOD_ACTOR + ":On Hub Closed"];
    return !!(pageOpenOk && hubCloseOk && pageCloseOk);
  }

  function spCanEverSucceed(t) {
    // 若类对象本身可找到或函数路径可解析，则该目标具备后续注册可能
    return true;
  }

  function spTryRegisterHooks(isRetry) {
    if (S.destroyed || !spAlive() || S.inLoadMap) return;
    S.hookRetryTimer = null;
    var now = Date.now();
    if (!S.hookFirstTryAt) S.hookFirstTryAt = now;

    // 先按涉及的 4 个蓝图类做一次轻量 StaticFindObject 预筛（最多 4 次，代替 24 次全表慢查）
    var clsLoadedMap = {};
    for (var ci = 0; ci < HOOK_TARGETS.length; ci++) {
      var cpath = HOOK_TARGETS[ci].cls;
      if (clsLoadedMap[cpath] === undefined) {
        clsLoadedMap[cpath] = !!spGetClass(cpath);
      }
    }
    for (var i = 0; i < HOOK_TARGETS.length; i++) {
      spRegisterOneTarget(HOOK_TARGETS[i], clsLoadedMap);
    }
    spEnsureLoadMapHooks();

    var criticalOk = spCriticalHooksSatisfied();
    if (criticalOk && !S.hooksReadyLogged) {
      S.hooksReadyLogged = true;
      var ufnCnt = 0, lmCnt = 0;
      for (var hi = 0; hi < S.hookHandles.length; hi++) {
        if (S.hookHandles[hi].kind === "ufn") ufnCnt++;
        else if (S.hookHandles[hi].kind === "loadmap") lmCnt++;
      }
      spLog("event hooks active (" + ufnCnt + " zero-param UFunction hooks + " + lmCnt + " LoadMap hooks); zero-interval scheduler armed");
    }

    if (criticalOk) {
      if (S.fallbackOn) spStopFallbackWatcher();
      return; // 关键事件通道已就绪：彻底停止重试定时器
    }

    // 有限重试：最多 12 次、总窗口 120 秒内、指数退避封顶 15s，绝不无限重试
    if (S.hookRetryCount < 12 && (now - S.hookFirstTryAt) < 120000) {
      S.hookRetryCount++;
      var delay = Math.min(15000, 2000 * Math.pow(1.5, S.hookRetryCount - 1));
      S.hookRetryTimer = spSetTimeout(function () {
        spTryRegisterHooks(true);
      }, Math.round(delay));
      return;
    }

    // 重试预算耗尽仍无完整关键事件通道：启用显式降级的低频唤醒器（明确报告非零轮询）
    if (!S.fallbackOn) spStartFallbackWatcher();
  }

  function spEnsureLoadMapHooks() {
    if (S.hookGroups.loadMap) return;
    try {
      if (typeof RegisterLoadMapPreHook === "function") {
        var preId = RegisterLoadMapPreHook(function () {
          if (!spAlive() || S.destroyed) return;
          spOnLoadMapPre();
        });
        if (typeof preId === "number" && preId > 0) {
          S.hookHandles.push({ kind: "loadmap", id: preId });
          S.hookGroups.loadMap = 1;
        }
      }
      if (typeof RegisterLoadMapPostHook === "function") {
        var postId = RegisterLoadMapPostHook(function () {
          if (!spAlive() || S.destroyed) return;
          spOnLoadMapPost();
        });
        if (typeof postId === "number" && postId > 0) {
          S.hookHandles.push({ kind: "loadmap", id: postId });
        }
      }
    } catch (e) {}
  }

  // ---------------- 切图保护（LoadMap Pre 硬停止，Post 只复位标志，绝不预热/扫描） ----------------
  function spOnLoadMapPre() {
    if (S.inLoadMap) return;
    S.inLoadMap = true;
    // 同步作废一切代次、停掉全部定时器（含 Hook 重试定时器、菜单修正定时器、降级 watcher、队列短定时器）
    if (S.hookRetryTimer !== null) { spClearTimeout(S.hookRetryTimer); S.hookRetryTimer = null; }
    if (S.fallbackOn) {
      S.fallbackResumeAfterMap = true;
      S.fallbackOn = false;
    }
    if (S.fallbackTimer !== null) { spClearTimeout(S.fallbackTimer); S.fallbackTimer = null; }
    S.mode = "SLEEP";
    spExitPageSync("SLEEP");
    S.mw = null; S.mwAddr = ""; S.modActor = null; S.modActorAddr = ""; S.shellAddr = "";
    S.carbonObj = null; S.fontTemplate = null; // 切图后字体缓存对象按需重取，避免跨图残留指针
    S.gpsObj = null; S.suObj = null;
    S.clsCache = {}; S.fnObjCache = {}; // 切图后清空类与函数指针缓存，避免残留旧蓝图地址
    // 本地 Steam 名保留纯字符串（与地图无关），但本地玩家对象地址不跨图保留
    spClearNetQueue();
    // 切图特殊处理：LoadMap 同步阻塞主线程期间 JS timer 不跑，若在 Pre 里只排 setTimeout(0)，释放会拖到第一人称首帧！
    // 因此 Pre 里立即取消收尾定时器并同步完成全部释放/解绑，确保切图后第一人称 0~10s 绝对 0 定时器、0 残留。
    if (S.releaseFlushTimer !== null) { spClearTimeout(S.releaseFlushTimer); S.releaseFlushTimer = null; }
    try { spSweepLists(); } catch (e) {}
  }

  function spOnLoadMapPost() {
    if (!spAlive() || S.destroyed) return;
    S.inLoadMap = false;
    S.mode = "SLEEP";
    S.mw = null; S.mwAddr = ""; S.modActor = null; S.modActorAddr = "";
    // 不预建、不扫窗口、不查名、不排定时器；仅当关键事件 Hook 缺失或切图前处于降级模式时，在 8s 静默期后恢复
    if (!spCriticalHooksSatisfied() && S.hookRetryTimer === null) {
      if (S.fallbackResumeAfterMap) {
        S.fallbackResumeAfterMap = false;
        S.hookRetryTimer = spSetTimeout(function () {
          S.hookRetryTimer = null;
          if (S.destroyed || !spAlive() || S.inLoadMap) return;
          if (!spCriticalHooksSatisfied() && !S.fallbackOn) spStartFallbackWatcher();
        }, 8000);
      } else if (S.hookRetryCount < 12) {
        S.hookRetryTimer = spSetTimeout(function () {
          spTryRegisterHooks(true);
        }, 8000);
      }
    } else {
      S.fallbackResumeAfterMap = false;
    }
  }

  // ---------------- 显式兼容降级唤醒器（仅当所有关键 Hook 均失败时激活；明确非零轮询） ----------------
  function spStartFallbackWatcher() {
    if (S.fallbackOn || S.inLoadMap || S.destroyed || !spAlive()) return;
    S.fallbackOn = true;
    spLog("WARN: event hooks unavailable after retries; activating LOW-FREQUENCY FALLBACK watcher (3s, NOT zero-poll)");
    var tick = function () {
      if (S.destroyed || !spAlive() || S.inLoadMap) { S.fallbackTimer = null; return; }
      S.fallbackTimer = null;
      try {
        spFallbackTickBody(Date.now());
      } catch (e) {}
      if (S.fallbackOn && !S.inLoadMap && S.destroyed === false && spAlive()) {
        S.fallbackTimer = spSetTimeout(tick, 3000);
      }
    };
    S.fallbackTimer = spSetTimeout(tick, 3000);
  }
  function spStopFallbackWatcher() {
    S.fallbackOn = false;
    if (S.fallbackTimer !== null) { spClearTimeout(S.fallbackTimer); S.fallbackTimer = null; }
  }
  function spFallbackTickBody(now) {
    // 若已有 PAGE 态调度器在跑，不重复做玩家读取（PAGE 调度器自会兜底退出）；只检查窗口是否还开着
    var actor = S.modActor;
    if (!spSafeObj(actor)) {
      actor = null;
      if (now - S.fallbackLastFindAt >= 15000) {
        S.fallbackLastFindAt = now;
        S.stats.findFirstCalls++;
        try { actor = FindFirstOf("Mod_ModHub_C"); } catch (e) { actor = null; }
      }
    }
    if (!actor || !spSafeObj(actor)) {
      if (S.mode !== "SLEEP") spEnterSleep("fallback-actor-lost", "");
      return;
    }
    S.modActor = actor; S.modActorAddr = addrStr(actor);
    var mw = spResolveMwFromModActor(actor);
    if (!mw || !spSafeObj(mw) || !spGet(mw, "ModBP")) {
      if (S.mode !== "SLEEP") spEnterSleep("fallback-mw-invalid", "");
      return;
    }
    try { if (CallFunction(mw, "IsInViewport") !== true) { if (S.mode !== "SLEEP") spEnterSleep("fallback-mw-not-in-vp", ""); return; } } catch (e) { return; }

    // 检查当前页是否为我们的页面（原生 C++ GetChildAt）
    var foundPage = null;
    var pc = spGet(mw, "PageContainer");
    if (pc) {
      try {
        var cc = CallFunction(pc, "GetChildrenCount");
        if (typeof cc === "number") {
          for (var i = 0; i < cc && i < SP_PAGE_CHILD_SCAN_MAX; i++) {
            var ch = CallFunction(pc, "GetChildAt", i);
            if (ch && spIsOurPageObj(ch)) { foundPage = ch; break; }
          }
        }
      } catch (e2) {}
    }
    if (foundPage) spSignalPageOpen(foundPage, mw, "Fallback");
    else if (S.mode === "PAGE") spExitPageToHubOrSleep("fallback-other-page");
    else spSignalHubOpen(mw, actor, null, "Fallback");
  }

  // ---------------- 清理与注销（供双开保险、测试收尾使用） ----------------
  function spCleanupAll() {
    // 若清理时本实例正处于页面打开状态，记录交接引用供新加载实例原地恢复（仅热重载/双开移交，正常启动无此项）
    if (S.mode === "PAGE" && S.page && S.page.page) {
      try {
        if (typeof globalThis !== "undefined") globalThis.__SteamPeekV2Handoff = { page: S.page.page, mw: S.mw || null };
      } catch (eh) {}
    }
    S.destroyed = true;
    S.inLoadMap = false;
    // 清所有定时器
    if (S.page && S.page.timerId !== null) spClearTimeout(S.page.timerId);
    if (S.brakeTimer !== null) { spClearTimeout(S.brakeTimer); S.brakeTimer = null; }
    if (S.releaseFlushTimer !== null) { spClearTimeout(S.releaseFlushTimer); S.releaseFlushTimer = null; }
    if (S.menuFixTimer !== null) spClearTimeout(S.menuFixTimer);
    if (S.hookRetryTimer !== null) spClearTimeout(S.hookRetryTimer);
    if (S.fallbackTimer !== null) spClearTimeout(S.fallbackTimer);
    spCancelNextKick();
    // 同步释放当前页 UI
    if (S.page && S.page.ui) {
      S.page.ui.currentList = [];
      try { spDisposeUi(S.page.ui); } catch (e) {}
      S.page.ui = null;
    }
    for (var i = 0; i < S.pendingBuilds.length; i++) { try { spDisposeUi(S.pendingBuilds[i]); } catch (e1) {} }
    for (var j = 0; j < S.pendingReleases.length; j++) { try { spDisposeUi(S.pendingReleases[j]); } catch (e2) {} }
    S.pendingBuilds.length = 0;
    S.pendingReleases.length = 0;
    S.page = null;
    // 注销全部 Hook
    if (typeof UnregisterHook === "function") {
      for (var k = 0; k < S.hookHandles.length; k++) {
        var h = S.hookHandles[k];
        try {
          if (h.kind === "ufn") { UnregisterHook(h.ids[0], h.ids[1]); S.stats.hookUnregCalls++; }
          else if (h.kind === "loadmap" && typeof UnregisterLoadMapHook === "function") UnregisterLoadMapHook(h.id);
        } catch (e3) {}
      }
    } else if (typeof UnregisterLoadMapHook === "function") {
      for (var m = 0; m < S.hookHandles.length; m++) {
        if (S.hookHandles[m].kind === "loadmap") { try { UnregisterLoadMapHook(S.hookHandles[m].id); } catch (e4) {} }
      }
    }
    S.hookHandles.length = 0;
    hookRegisteredMap = {};
  }

  // 只读统计接口：供获准后的一次性活机只读探针读取（绝不修改状态、不触碰引擎对象、不排定时器）
  function spGetStatsSnapshot() {
    var activeTimers = 0;
    if (S.page && S.page.timerId !== null) activeTimers++;
    if (S.menuFixTimer !== null) activeTimers++;
    if (S.hookRetryTimer !== null) activeTimers++;
    if (S.fallbackTimer !== null) activeTimers++;
    if (S.brakeTimer !== null) activeTimers++;
    if (S.releaseFlushTimer !== null) activeTimers++;
    if (S.net.nextKickTimer !== null) activeTimers++;
    var pendingRel = S.pendingReleases.length + S.pendingBuilds.length;
    var sCopy = {};
    for (var k in S.stats) {
      if (Object.prototype.hasOwnProperty.call(S.stats, k)) {
        var v = S.stats[k];
        sCopy[k] = (v && typeof v.length === "number" && typeof v !== "string") ? v.slice() : v;
      }
    }
    var ufnHookCount = 0, lmHookCount = 0;
    for (var hi = 0; hi < S.hookHandles.length; hi++) {
      if (S.hookHandles[hi].kind === "ufn") ufnHookCount++;
      else if (S.hookHandles[hi].kind === "loadmap") lmHookCount++;
    }
    return {
      version: VER, gen: myGen, mode: S.mode, inLoadMap: S.inLoadMap, fallbackOn: S.fallbackOn,
      activeTimers: activeTimers, pendingCleanups: pendingRel,
      ufunctionHooks: ufnHookCount, loadMapHooks: lmHookCount, hookGroups: {
        hubActor: S.hookGroups.hubActor, pageSelf: S.hookGroups.pageSelf, shellMod: S.hookGroups.shellMod, hubWidget: S.hookGroups.hubWidget, loadMap: S.hookGroups.loadMap || 0
      },
      physicalNetBusy: S.net.physicalBusy, queuedNet: S.net.queue.length, pauseRemote: S.net.pauseRemote,
      sourceCooldownUntil: S.net.sourceCooldownUntil, stats: sCopy
    };
  }

  try {
    if (typeof globalThis !== "undefined") {
      globalThis[CLEANUP_KEY] = spCleanupAll;
      globalThis.__SteamPeekStatsV2 = spGetStatsSnapshot;
    }
  } catch (e) {}

  // ---------------- 启动：注册事件 Hook（立即一次 + 有限重试），不启动任何常驻定时器 ----------------
  spTryRegisterHooks(false);

  // 热重载/双开移交：若前一个实例正在显示照妖镜，离开当前同步栈后立即原地恢复一张干净的表
  try {
    if (typeof globalThis !== "undefined" && globalThis.__SteamPeekV2Handoff) {
      var hd = globalThis.__SteamPeekV2Handoff;
      globalThis.__SteamPeekV2Handoff = null;
      if (hd && hd.page) {
        spSetTimeout(function () {
          if (S.destroyed || !spAlive() || S.mode !== "SLEEP" || S.inLoadMap) return;
          spSignalPageOpen(hd.page, hd.mw || null, "Handoff");
        }, 0);
      }
    }
  } catch (ehd) {}
})();
