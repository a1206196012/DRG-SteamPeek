// SteamPeek / 照妖镜 v1.1.4 — 独立中文字体版（不依赖 ModHub CN 汉化包，同时兼容 ModHub CN）
// v1.1.4 改动：所有自建 TextBlock 与左侧菜单按钮字体显式指定为游戏主包自带的 Carbon 复合字体（/Game/Art/Fonts/Carbon.Carbon，1. Regular），
//   不再抄菜单按钮 Inter 字体（实机验证无 B2 时 Inter 中文全空白、Carbon 1. Regular 中英文数字全显；SetFont 下 FontObject=null / FontFace 均不渲染）。
//   菜单按钮先设字体再设中文名、保留原字号、幂等不重复 SetFont；Carbon 暂不可用时延迟重试不残留残缺菜单名。
// 新增与改进：
//  1) 名字/SteamID 超长自动缩放字号完整显示（绝不截断、不加省略号）：SP_COL_W=[380,420,280]，基准 24 号、下限 11 号，中英按不同字宽权重估算。
//  2) SteamID 列改为淡蓝色透明底按钮，点击调官方 UFSDSteamUtils.OpenURLInSteamBrowser 在 Steam 覆盖层内置浏览器新标签页打开个人资料。
//     使用引擎官方 BindDelegateCallback 绑定 OnClicked，解绑用 UnbindDelegateCallback；行复用时按当前行最新数据取 SteamID，1s 防连点。
//  3) 纯内存判活守卫 spSafeObj（Flags 销毁位 0x02000000/0x04000000 + 路径 .None 检查）：半销毁旧窗口不再调 IsInViewport/GetPlayerName，清零隐藏 SEH。
//  4) 新窗口菜单名立即改「1 照妖镜」（首次不等 2.5s 节流）。
// 底座沿用 v1.1.2-r2：直接一次性快建表、Widget_ModHub 纯字段快路径、纯 Slots 判当前页、无 spBudget 无布尔锁、GetGameState 失败 15s 冷却。

(function () {
  var GEN_KEY = "__SteamPeekGen";
  var myGen = 1;
  try {
    if (typeof globalThis !== "undefined") {
      myGen = (globalThis[GEN_KEY] || 0) + 1;
      globalThis[GEN_KEY] = myGen;
    }
  } catch (e) {}
  function spAlive() {
    try { return typeof globalThis === "undefined" || globalThis[GEN_KEY] === myGen; } catch (e) { return true; }
  }

  print("[SteamPeek] script v1.1.4 (standalone Carbon CJK font, no ModHub CN required, compatible with ModHub CN) loaded");

  function spLog(s) { try { print("[SteamPeek] " + s); } catch (e) {} }
  function spValid(o) {
    try { return !!(o && typeof o === "object" && o.IsValid && o.IsValid()); } catch (e) { return false; }
  }
  function spAddr(o) { try { return spValid(o) ? o.GetAddress() : 0; } catch (e) { return 0; } }
  function spSame(a, b) { var x = spAddr(a), y = spAddr(b); return !!x && String(x) === String(y); }
  function spGet(o, prop) {
    try { return spValid(o) ? GetProperty(o, prop) : null; } catch (e) { return null; }
  }
  function spSet(tb, s) {
    try { if (spValid(tb)) CallFunction(tb, "SetText", s); } catch (e) {}
  }

  // Pure-memory safety gate: never call ProcessEvent on half-destroyed / .None Outer-chain UObjects
  function spSafeObj(o) {
    if (!spValid(o)) return false;
    try {
      var base = o.GetAddress();
      if (!base) return false;
      var b3 = ReadByte(BigInt(base) + BigInt(0xb)); // Flags byte 3: RF_BeginDestroyed(0x02) | RF_FinishDestroyed(0x04)
      if ((b3 & 0x06) !== 0) return false;
    } catch (e) {
      return false; // memory unreadable -> never ProcessEvent it
    }
    try {
      var fn = o.GetFullName();
      if (typeof fn === "string") {
        var spIdx = fn.indexOf(" ");
        var path = spIdx >= 0 ? fn.substring(spIdx + 1) : fn;
        if (path.indexOf(".None") >= 0) return false;
      }
    } catch (e2) {}
    return true;
  }

  function spIsOurPageObj(o) {
    if (!spValid(o)) return false;
    try { var n = o.GetFullName(); return typeof n === "string" && n.indexOf("SteamPage_C ") === 0; } catch (e) { return false; }
  }
  function spIsOurVBox(o) {
    if (!spValid(o)) return false;
    try { var n = o.GetFullName(); return typeof n === "string" && n.indexOf("VerticalBox ") === 0; } catch (e) { return false; }
  }

  // ---------- UClass cache for UMG ----------
  var spClsTB = null, spClsVB = null, spClsHB = null;
  var spClsSizeBox = null, spClsBorder = null, spClsBtn = null;
  function spEnsureWidgetClasses() {
    try {
      if (!spClsTB) spClsTB = StaticFindObject("/Script/UMG.TextBlock");
      if (!spClsVB) spClsVB = StaticFindObject("/Script/UMG.VerticalBox");
      if (!spClsHB) spClsHB = StaticFindObject("/Script/UMG.HorizontalBox");
      if (!spClsSizeBox) spClsSizeBox = StaticFindObject("/Script/UMG.SizeBox");
      if (!spClsBorder) spClsBorder = StaticFindObject("/Script/UMG.Border");
      if (!spClsBtn) spClsBtn = StaticFindObject("/Script/UMG.Button");
    } catch (e) {}
    return !!(spClsTB && spClsVB && spClsHB && spClsSizeBox && spClsBorder && spClsBtn);
  }

  // ---------- memory: SteamID ----------
  function spU64(addr) {
    var v = BigInt(0);
    for (var i = 0; i < 8; i++) { var b = ReadByte(addr + BigInt(i)); v = v | (BigInt(b & 255) << BigInt(8 * i)); }
    return v;
  }
  function spSteamIdOf(ps) {
    try {
      if (!spValid(ps)) return null;
      var base = BigInt(ps.GetAddress());
      var LO = BigInt("76561197960265728"), HI = BigInt("76561202255233023");
      var q1 = spU64(base + BigInt(0x258));
      if (q1 > BigInt(65536) && q1 < BigInt("140737488355328")) { var s1 = spU64(q1 + BigInt(0x18)); if (s1 >= LO && s1 <= HI) return s1; }
      var q2 = spU64(base + BigInt(0x260));
      if (q2 > BigInt(65536) && q2 < BigInt("140737488355328")) { var s2 = spU64(q2 + BigInt(0x28)); if (s2 >= LO && s2 <= HI) return s2; }
    } catch (e) {}
    return null;
  }

  // ---------- local steam info ----------
  var spLocalSteamId = "", spLocalSteamName = "", spLocalPsAddr = "";
  var spLocalNextTry = 0, spLocalNameNextTry = 0;
  var spGps = null, spModActor = null, spMw = null;

  function spGetLocalPc() {
    var pc = spValid(spModActor) ? spGet(spModActor, "LocalPlayer") : null;
    if (spValid(pc)) return pc;
    if (spValid(spMw)) {
      var mb = spGet(spMw, "ModBP");
      if (spValid(mb)) { pc = spGet(mb, "LocalPlayer"); if (spValid(pc)) return pc; }
    }
    var ctx = spValid(spModActor) ? spModActor : null;
    if (!ctx && spValid(spMw)) ctx = spGet(spMw, "ModBP");
    if (spValid(ctx)) {
      try {
        if (!spValid(spGps)) spGps = StaticFindObject("/Script/Engine.Default__GameplayStatics");
        if (spValid(spGps)) { var c = CallFunction(spGps, "GetPlayerController", ctx, 0); if (spValid(c)) return c; }
      } catch (e) {}
    }
    return null;
  }
  function spJobLocalInfo(now) {
    if (spLocalSteamId && spLocalSteamName && spLocalPsAddr) return;
    if (now < spLocalNextTry) return;
    var pc = spGetLocalPc();
    var ps = spValid(pc) ? spGet(pc, "PlayerState") : null;
    if (!spValid(ps)) { spLocalNextTry = now + 800; return; }
    var psa = spAddr(ps);
    if (psa) spLocalPsAddr = String(psa);
    if (!spLocalSteamId) {
      var sid = spSteamIdOf(ps);
      if (sid) { spLocalSteamId = sid.toString(); spLog("local steam id ready " + spLocalSteamId); }
    }
    if (!spLocalSteamName && now >= spLocalNameNextTry) {
      try {
        var su = StaticFindObject("/Script/FSD.Default__FSDSteamUtils");
        if (su) {
          var nm = CallFunction(su, "GetPlayerSteamName");
          if (typeof nm === "string" && nm && nm !== "None" && nm.indexOf("ERR") !== 0) spLocalSteamName = nm;
        }
      } catch (e) {}
      if (!spLocalSteamName) spLocalNameNextTry = now + 8000;
    }
    spLocalNextTry = now + (spLocalSteamId ? 8000 : 2000);
  }

  // ---------- steam name: disk cache + async fetch + backoff ----------
  var spNameCache = {};
  var spCacheDirty = false, spLastSaveAt = 0, spNameFilePath = "", spNameFallbackPath = "";
  var spNextNetTry = 0;

  function spLoadNameCache() {
    try {
      var md = getModsDirectory();
      if (typeof md !== "string" || !md) return;
      var p1 = md + "/SteamPeek/steam_names.json";
      var p2 = md + "/steampeek_names.json";
      spNameFilePath = p1;
      spNameFallbackPath = p2;
      var s = readFile(p1);
      if (!(typeof s === "string" && s.length > 0)) {
        var s2 = readFile(p2);
        if (typeof s2 === "string" && s2.length > 0) { s = s2; spNameFilePath = p2; }
      }
      if (typeof s === "string" && s.length > 0) {
        var obj = JSON.parse(s);
        var n = 0;
        if (obj && typeof obj === "object") {
          for (var k in obj) {
            if (obj.hasOwnProperty(k) && obj[k] && typeof obj[k].name === "string" && obj[k].name) {
              spNameCache[k] = { state: "ok", name: obj[k].name, at: Number(obj[k].at) || 0 };
              n++;
            }
          }
        }
        spLog("loaded " + n + " cached names from disk");
      }
    } catch (e) { spLog("load cache err " + e); }
  }
  function spSaveNameCache() {
    if (!spCacheDirty || !spNameFilePath) return;
    var now = Date.now();
    if (now - spLastSaveAt < 4000) return;
    spLastSaveAt = now;
    try {
      var out = {};
      for (var k in spNameCache) {
        var r = spNameCache[k];
        if (r && r.name) out[k] = { name: r.name, at: r.at };
      }
      var txt = JSON.stringify(out);
      if (writeFile(spNameFilePath, txt)) { spCacheDirty = false; return; }
      if (spNameFallbackPath && writeFile(spNameFallbackPath, txt)) {
        spNameFilePath = spNameFallbackPath;
        spCacheDirty = false;
      }
    } catch (e) {}
  }
  function spDecodeEntities(s) {
    return s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&#39;/g, "'").replace(/&amp;/g, "&");
  }
  function spParseSteamHtml(html) {
    if (typeof html !== "string" || !html) return null;
    var m = html.match(/<span[^>]*class="[^"]*actual_persona_name[^"]*"[^>]*>([\s\S]*?)<\/span>/);
    if (m && m[1]) {
      var n1 = spDecodeEntities(m[1].replace(/^\s+|\s+$/g, ""));
      if (n1 && n1 !== "Error" && n1.length < 128) return n1;
    }
    var t = html.match(/<title>\s*Steam Community\s*::\s*([\s\S]*?)\s*<\/title>/);
    if (t && t[1]) {
      var n2 = spDecodeEntities(t[1].replace(/^\s+|\s+$/g, ""));
      if (n2 && n2 !== "Error" && n2.length < 128) return n2;
    }
    return null;
  }
  function spRequestName(id) {
    if (!id || id === spLocalSteamId) return;
    var now = Date.now();
    var r = spNameCache[id];
    if (r) {
      if (r.state === "pending" && now - (r.startedAt || r.at) < 30000) return;
      if (r.state === "ok" && now - r.at < 3600000) return;
      if (r.state === "fail" && now - r.at < (r.retryMs || 25000)) return;
    }
    if (now < spNextNetTry) return;
    spNameCache[id] = { state: "pending", name: (r && r.name) ? r.name : "", at: r ? r.at : 0, startedAt: now, retryMs: 25000 };
    try {
      var p = fetch("https://steamcommunity.com/profiles/" + id + "/");
      if (p && typeof p.then === "function") {
        p.then(function (res) {
          var ok = false, name = "", why = "", is429 = false;
          try {
            if (res && res.status === 200 && typeof res.body === "string") {
              name = spParseSteamHtml(res.body) || "";
              if (name) ok = true; else why = "no-name-in-html";
            } else {
              is429 = !!(res && res.status === 429);
              why = res ? ("status=" + res.status) : "no-res";
            }
          } catch (e) { why = "parse-err"; }
          var old = spNameCache[id];
          var keepName = name || (old && old.name) || "";
          var retryMs = is429 ? 300000 : 25000;
          spNameCache[id] = { state: ok ? "ok" : "fail", name: keepName, at: Date.now(), retryMs: retryMs };
          if (ok) { spNextNetTry = 0; spCacheDirty = true; }
          else { spNextNetTry = Date.now() + (is429 ? 60000 : 20000); }
          spLog("name " + id + " -> " + (ok ? name : ("FAIL " + why)));
        }, function (err) {
          var old = spNameCache[id];
          spNameCache[id] = { state: "fail", name: (old && old.name) || "", at: Date.now(), retryMs: 25000 };
          spNextNetTry = Date.now() + 20000;
          spLog("name " + id + " REJECT " + String(err).substring(0, 80));
        });
      } else {
        spNameCache[id] = { state: "fail", name: (r && r.name) || "", at: now, retryMs: 25000 };
        spNextNetTry = now + 20000;
      }
    } catch (e) {
      spNameCache[id] = { state: "fail", name: (r && r.name) || "", at: now, retryMs: 25000 };
      spNextNetTry = now + 20000;
    }
  }
  function spDisplaySteamName(p) {
    if (p.local && spLocalSteamName) return spLocalSteamName;
    var e = p.sid ? spNameCache[p.sid] : null;
    if (e && e.name) return e.name;
    if (e && e.state === "fail") return "—";
    return "…";
  }

  // ---------- active ModHub widget detection ----------
  var spMwVpCheckAt = 0, spLastFindModAt = 0, spLastFindAllMwAt = 0, spMwScanCursor = 0;

  function spIsInViewportTrue(o) {
    if (!spSafeObj(o)) return false; // guard: never call IsInViewport on half-destroyed/.None objects
    try { return CallFunction(o, "IsInViewport") === true; } catch (e) { return false; }
  }

  function spResolveActiveMw(now) {
    if (spMw) {
      if (!spSafeObj(spMw)) { spMw = null; }
      else if (now - spMwVpCheckAt >= 1500) {
        spMwVpCheckAt = now;
        if (!spIsInViewportTrue(spMw)) { spMw = null; }
      }
      if (spMw) return { mw: spMw, didHeavyScan: false };
    }

    if (spSafeObj(spModActor)) {
      var cand0 = spGet(spModActor, "Widget_ModHub");
      if (spValid(cand0) && spIsInViewportTrue(cand0)) {
        spMw = cand0; spMwVpCheckAt = now;
        return { mw: spMw, didHeavyScan: false };
      }
    }

    if (now - spLastFindModAt >= 3000) {
      spLastFindModAt = now;
      try {
        var f = FindFirstOf("Mod_ModHub_C");
        if (spSafeObj(f)) {
          spModActor = f;
          var cand1 = spGet(spModActor, "Widget_ModHub");
          if (spValid(cand1) && spIsInViewportTrue(cand1)) {
            spMw = cand1; spMwVpCheckAt = now;
            return { mw: spMw, didHeavyScan: false };
          }
        }
      } catch (e) {}
    }

    if (now - spLastFindAllMwAt >= 2500) {
      spLastFindAllMwAt = now;
      var found = null;
      try {
        var all = FindAllOf("ModHub_C");
        if (all && all.length !== undefined && all.length > 0) {
          var probes = 0, n = all.length;
          var idx = ((spMwScanCursor % n) + n) % n;
          while (probes < 6 && probes < n) {
            var m = all[idx];
            idx = (idx + 1) % n;
            if (spValid(m)) {
              probes++;
              if (spIsInViewportTrue(m)) { found = m; break; }
            }
          }
          spMwScanCursor = idx % n;
        }
      } catch (e) {}
      if (spValid(found)) {
        spMw = found; spMwVpCheckAt = now;
        try { var mb = spGet(found, "ModBP"); if (spSafeObj(mb)) spModActor = mb; } catch (e) {}
      }
      return { mw: found, didHeavyScan: true };
    }
    return { mw: null, didHeavyScan: false };
  }

  // ---------- pure Slots helpers ----------
  function spSlotContents(container) {
    var out = [];
    if (!spValid(container)) return out;
    try {
      var s = GetProperty(container, "Slots");
      if (s && s.length !== undefined) {
        for (var i = 0; i < s.length; i++) {
          if (!s[i]) continue;
          var c = spGet(s[i], "Content");
          if (spValid(c)) out.push(c);
        }
      }
    } catch (e) {}
    return out;
  }
  function spHasChild(container, child) {
    if (!spValid(container) || !spValid(child)) return false;
    var kids = spSlotContents(container);
    for (var i = 0; i < kids.length; i++) { if (spSame(kids[i], child)) return true; }
    return false;
  }

  function spGetCurrentPageFromMw(mw) {
    if (!spValid(mw)) return null;
    var pc = spGet(mw, "PageContainer");
    if (spValid(pc)) {
      var kids = spSlotContents(pc);
      for (var i = 0; i < kids.length; i++) { if (spIsOurPageObj(kids[i])) return kids[i]; }
    }
    var psb = spGet(mw, "PageScrollBox");
    if (spValid(psb)) {
      var k2 = spSlotContents(psb);
      for (var j = 0; j < k2.length; j++) { if (spIsOurPageObj(k2[j])) return k2[j]; }
    }
    return null;
  }

  // ---------- MenuItem title (immediate on new window, then 2.5s throttle) ----------
  var spMenuBtMwAddr = "", spMenuBt = null, spLastTitleSetAt = 0;
  function spFixTitles(mw, now) {
    var mwA = String(spAddr(mw));
    var needFind = !spValid(spMenuBt) || spMenuBtMwAddr !== mwA;
    if (!needFind && now - spLastTitleSetAt < 2500) return;
    spLastTitleSetAt = now;
    if (needFind) {
      spMenuBt = null;
      try {
        var ml = spGet(mw, "MenuItemList");
        var items = ml ? spGet(ml, "MenuItems") : null;
        if (items && items.length !== undefined) {
          for (var i = 0; i < items.length; i++) {
            var it = items[i];
            if (!spValid(it)) continue;
            var cn = spGet(it, "CurrentName");
            cn = (cn === null || cn === undefined) ? "" : String(cn);
            var cnLow = cn.toLowerCase();
            if (cn && (cn.indexOf("Steam Info") >= 0 || cn.indexOf("照妖镜") >= 0 || cn.indexOf("玩家 Steam") >= 0 || cn.indexOf("Steam 信息") >= 0 || cnLow.indexOf("steaminfo") >= 0)) {
              var bt = spGet(it, "ButtonText");
              if (spValid(bt)) { spMenuBt = bt; spMenuBtMwAddr = mwA; }
              break;
            }
          }
        }
      } catch (e) {}
    }
    if (spValid(spMenuBt)) {
      if (!spGetCarbonObj(now)) { spLastTitleSetAt = 0; return; } // 字体未就绪先保留原名，下拍重试，绝不只剩 "1"
      spApplyMenuFont(spMenuBt); // 先设中文字体（保留原字号、幂等），再写中文名
      spSet(spMenuBt, "1 照妖镜");
    }
  }

  // ---------- v1.1.4 auto-fit text scale (NO truncation, NO ellipsis, full text preserved) ----------
  var SP_COL_W = [380, 420, 280]; // 三列宽度（前两列加宽利用右侧空白）
  var SP_FONT_BASE = 24;          // 正常基准字号
  var SP_FONT_MIN = 10;           // 最小保底字号（极限长度也能装下，绝不抬字号超宽）
  var SP_COL_PAD = 24;            // 每格左右留白预留

  function spTextUnits(s) {
    if (typeof s !== "string" || !s) return 0;
    var u = 0;
    for (var i = 0; i < s.length; i++) {
      var c = s.charCodeAt(i);
      if (c >= 0xD800 && c <= 0xDBFF && i + 1 < s.length) { u += 1.0; i++; continue; } // surrogate pair (emoji etc.)
      if (c === 0x20) u += 0.42;                       // space
      else if (c < 0x2E80) u += 0.58;                  // ASCII letters/digits/punct & Latin
      else u += 1.0;                                   // CJK / fullwidth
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

  // ---------- v1.1.4 standalone CJK font: game-builtin Carbon composite font (no ModHub CN required) ----------
  var SP_CARBON_PATH = "/Game/Art/Fonts/Carbon.Carbon";
  var SP_CJK_TYPEFACE = "1. Regular";
  var spCarbonObj = null, spFontObjNextTry = 0, spFontBaseTemplate = null;

  function spGetCarbonObj(now) {
    if (spValid(spCarbonObj)) return spCarbonObj;
    var t = now || Date.now();
    if (t < spFontObjNextTry) return null;
    spFontObjNextTry = t + 1000; // 未找到时 1s 节流重试（StaticFindObject 很轻量）
    try {
      var o = StaticFindObject(SP_CARBON_PATH);
      if (spValid(o)) spCarbonObj = o;
    } catch (e) {}
    return spCarbonObj;
  }

  function spFontTemplate(tb) {
    if (spFontBaseTemplate) return spFontBaseTemplate;
    var base = tb ? spGet(tb, "Font") : null;
    if (!base || typeof base !== "object") {
      base = {
        FontMaterial: null,
        OutlineSettings: { OutlineSize: 0, bSeparateFillAlpha: false, bApplyOutlineToDropShadows: false, OutlineMaterial: null, OutlineColor: { R: 0, G: 0, B: 0, A: 1 } },
        LetterSpacing: 0
      };
    }
    spFontBaseTemplate = base;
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
  function spNewRaw(cls, outer) {
    if (!spValid(cls)) return null;
    try { var o = NewUObject(cls, outer); if (o && o.AddToRoot) { try { o.AddToRoot(); } catch (e) {} } return spValid(o) ? o : null; } catch (e) { return null; }
  }
  function spDestroyOwned(o) {
    if (!spValid(o)) return;
    try { CallFunction(o, "RemoveFromParent"); } catch (e) {}
    try { if (o.RemoveFromRoot) o.RemoveFromRoot(); } catch (e) {}
  }
  // 返回 true 表示已成功设置 Carbon 字体；false 表示 Carbon 未就绪/设置失败（调用方不更新缓存，下拍重试）
  function spApplyFont(tb, size) {
    if (!spValid(tb)) return false;
    var co = spGetCarbonObj();
    if (!co) return false;
    try {
      CallFunction(tb, "SetFont", spBuildFont(spFontTemplate(tb), size, co));
      return true;
    } catch (e) {}
    return false;
  }

  // 左侧菜单按钮专用：保留菜单自身字号（如 14），仅在字体不是 Carbon 时才 SetFont（兼容 ModHub CN，幂等零开销）
  function spApplyMenuFont(tb) {
    if (!spValid(tb)) return false;
    var co = spGetCarbonObj();
    if (!co) return false;
    try {
      var cur = spGet(tb, "Font");
      if (cur && cur.FontObject && spSame(cur.FontObject, co) && cur.TypefaceFontName === SP_CJK_TYPEFACE) return true;
      var sz = (cur && typeof cur.Size === "number" && cur.Size > 0) ? cur.Size : 14;
      var base = cur || spFontTemplate(tb);
      CallFunction(tb, "SetFont", spBuildFont(base, sz, co));
      return true;
    } catch (e) {}
    return false;
  }
  function spSetCol(border, r, g, b, a) {
    if (!spValid(border)) return;
    try { CallFunction(border, "SetBrushColor", { R: r, G: g, B: b, A: a }); } catch (e) {}
  }
  function spSetTextColor(tb, r, g, b, a) {
    if (!spValid(tb)) return;
    try {
      CallFunction(tb, "SetColorAndOpacity", { SpecifiedColor: { R: r, G: g, B: b, A: a }, ColorUseRule: 0 });
    } catch (e) {}
  }

  var SP_ROW_H_PAD = 5;
  var SP_LINK_R = 0.45, SP_LINK_G = 0.78, SP_LINK_B = 1.0; // 淡蓝色 SteamID 链接字

  function spAddToVB(vb, w) {
    if (!spValid(vb) || !spValid(w)) return null;
    try { return CallFunction(vb, "AddChildToVerticalBox", w); } catch (e) {}
    return null;
  }

  // Build 3 fixed-width columns; col 2 (SteamID) in data rows is a transparent-background clickable button wrapping blue TextBlock
  function spMakeFixedCells(hb, parentOuter, fontSize, outOwned, isHeader, rowIndex, ui) {
    var cells = [], btns = [];
    var titles = isHeader ? ["房间内昵称", "Steam 名", "SteamID"] : ["", "", ""];
    for (var i = 0; i < 3; i++) {
      var sb = spNewRaw(spClsSizeBox, parentOuter);
      var tb = spNewRaw(spClsTB, parentOuter);
      if (!sb || !tb) {
        if (sb) spDestroyOwned(sb);
        if (tb) spDestroyOwned(tb);
        continue;
      }
      outOwned.push(sb); outOwned.push(tb);
      try { CallFunction(sb, "SetWidthOverride", SP_COL_W[i]); } catch (e) {}
      try { CallFunction(sb, "SetMinDesiredWidth", SP_COL_W[i]); } catch (e) {}
      try { CallFunction(hb, "AddChildToHorizontalBox", sb); } catch (e) {}

      if (!isHeader && i === 2) {
        // SteamID data cell: transparent button -> TextBlock
        var btn = spNewRaw(spClsBtn, parentOuter);
        if (btn) {
          outOwned.push(btn);
          try { CallFunction(btn, "SetBackgroundColor", { R: 1, G: 1, B: 1, A: 0 }); } catch (e) {}
          try { CallFunction(sb, "SetContent", btn); } catch (e) {}
          try { CallFunction(btn, "SetContent", tb); } catch (e) {}
          spSetTextColor(tb, SP_LINK_R, SP_LINK_G, SP_LINK_B, 1);
          spApplyFont(tb, fontSize);
          if (ui && typeof BindDelegateCallback === "function") {
            try {
              var cbId = BindDelegateCallback(btn, "OnClicked", (function (rIdx) {
                return function (thisObj, params) {
                  try { spOpenSteamProfile(ui, rIdx); } catch (e) {}
                };
              })(rowIndex));
              if (typeof cbId === "number" && cbId >= 0) ui.cbIds.push(cbId);
            } catch (e) { spLog("bind OnClicked err " + String(e).substring(0, 80)); }
          }
          btns.push(btn);
        } else {
          // fallback if Button class missing: plain blue text without click
          try { CallFunction(sb, "SetContent", tb); } catch (e) {}
          spSetTextColor(tb, SP_LINK_R, SP_LINK_G, SP_LINK_B, 1);
          spApplyFont(tb, fontSize);
          btns.push(null);
        }
      } else {
        try { CallFunction(sb, "SetContent", tb); } catch (e) {}
        spApplyFont(tb, fontSize);
        if (titles[i]) spSet(tb, titles[i]);
        btns.push(null);
      }
      cells.push(tb);
    }
    return { cells: cells, btns: btns };
  }

  // Open Steam profile in official Steam overlay built-in browser (anti double-click, strict SteamID format)
  function spOpenSteamProfile(ui, rowIndex) {
    if (!ui) return;
    var now = Date.now();
    if (now - ui.lastClickAt < 1000) return;
    var p = ui.currentList && ui.currentList[rowIndex];
    var sid = p && p.sid ? String(p.sid) : "";
    if (!/^7656\d{13}$/.test(sid)) return;
    ui.lastClickAt = now;
    try {
      var su = StaticFindObject("/Script/FSD.Default__FSDSteamUtils");
      if (su) {
        CallFunction(su, "OpenURLInSteamBrowser", "https://steamcommunity.com/profiles/" + sid);
        spLog("open Steam overlay browser profile sid=" + sid);
      }
    } catch (e) { spLog("OpenURLInSteamBrowser err " + String(e).substring(0, 80)); }
  }

  var spUiByAddr = {};
  function spBuildFullTable(sp, root, mw) {
    if (!spEnsureWidgetClasses()) return null;
    var wt = GetProperty(sp, "WidgetTree");
    root = wt ? GetProperty(wt, "RootWidget") : root;
    if (!spValid(root)) return null;

    try {
      var origKids = spSlotContents(root);
      for (var i = 0; i < origKids.length; i++) {
        if (spIsOurVBox(origKids[i])) spDestroyOwned(origKids[i]);
        else { try { CallFunction(origKids[i], "SetVisibility", 1); } catch (e) {} }
      }
    } catch (e) {}

    var owned = [], cbIds = [];
    var ui = { page: sp, pageAddr: spAddr(sp), root: root, rootAddr: spAddr(root), rootVB: null, rows: [], empty: null, lastRefresh: 0, lastMountCheck: Date.now(), owned: owned, cbIds: cbIds, currentList: [], lastClickAt: 0 };
    try {
      var vb = spNewRaw(spClsVB, sp);
      if (!vb) return null;
      owned.push(vb);
      ui.rootVB = vb;
      var slot = CallFunction(root, "AddChildToCanvas", vb);
      if (slot) {
        CallFunction(slot, "SetAnchors", { Minimum: { X: 0, Y: 0 }, Maximum: { X: 1, Y: 1 } });
        CallFunction(slot, "SetOffsets", { Left: 32, Top: 20, Right: 32, Bottom: 20 });
      }

      var titleHB = spNewRaw(spClsHB, sp); owned.push(titleHB);
      var ts = spAddToVB(vb, titleHB);
      try { if (ts) CallFunction(ts, "SetPadding", { Left: 0, Top: 0, Right: 0, Bottom: 10 }); } catch (e) {}
      var titleTB = spNewRaw(spClsTB, sp); owned.push(titleTB);
      try { CallFunction(titleHB, "AddChildToHorizontalBox", titleTB); } catch (e) {}
      spApplyFont(titleTB, 34); spSet(titleTB, "照妖镜");
      var tipTB = spNewRaw(spClsTB, sp); owned.push(tipTB);
      try { CallFunction(titleHB, "AddChildToHorizontalBox", tipTB); } catch (e) {}
      spApplyFont(tipTB, 18); spSet(tipTB, "    游戏昵称可改 · Steam 名与 ID 实时对照（点击 SteamID 打开资料页）");

      var hBorder = spNewRaw(spClsBorder, sp); owned.push(hBorder);
      spSetCol(hBorder, 0.20, 0.15, 0.07, 0.92);
      var hbSlot = spAddToVB(vb, hBorder);
      try { if (hbSlot) CallFunction(hbSlot, "SetPadding", { Left: 0, Top: 0, Right: 0, Bottom: 8 }); } catch (e) {}
      var hHB = spNewRaw(spClsHB, sp); owned.push(hHB);
      try { CallFunction(hBorder, "SetContent", hHB); } catch (e) {}
      var hPack = spMakeFixedCells(hHB, sp, 23, owned, true, -1, null);

      var rows = [];
      for (var r = 0; r < 12; r++) {
        var rBorder = spNewRaw(spClsBorder, sp);
        if (!rBorder) continue;
        owned.push(rBorder);
        spSetCol(rBorder, 0, 0, 0, 0);
        var rs = spAddToVB(vb, rBorder);
        try { if (rs) CallFunction(rs, "SetPadding", { Left: 0, Top: SP_ROW_H_PAD, Right: 0, Bottom: SP_ROW_H_PAD }); } catch (e) {}
        var rHB = spNewRaw(spClsHB, sp); owned.push(rHB);
        try { CallFunction(rBorder, "SetContent", rHB); } catch (e) {}
        var pack = spMakeFixedCells(rHB, sp, SP_FONT_BASE, owned, false, r, ui);
        try { CallFunction(rBorder, "SetVisibility", 1); } catch (e) {}
        rows.push({ border: rBorder, cells: pack.cells, btns: pack.btns, hidden: true, lastLocal: null, last: ["", "", ""], lastSize: [0, 0, 0] });
      }

      var emptyTB = spNewRaw(spClsTB, sp); owned.push(emptyTB);
      spAddToVB(vb, emptyTB);
      spApplyFont(emptyTB, 22); spSet(emptyTB, "正在读取房间玩家…");
      try { CallFunction(emptyTB, "SetVisibility", 1); } catch (e) {}

      try { CallFunction(vb, "SetVisibility", 0); } catch (e) {}
      ui.rows = rows;
      ui.empty = emptyTB;
      ui.staticFonts = [{ tb: titleTB, sz: 34 }, { tb: tipTB, sz: 18 }, { tb: hPack.cells[0], sz: 23 }, { tb: hPack.cells[1], sz: 23 }, { tb: hPack.cells[2], sz: 23 }, { tb: emptyTB, sz: 22 }];
      ui.staticFontOk = true;
      for (var sfi = 0; sfi < ui.staticFonts.length; sfi++) { if (!spApplyFont(ui.staticFonts[sfi].tb, ui.staticFonts[sfi].sz)) ui.staticFontOk = false; }
      spUiByAddr[ui.pageAddr] = ui;
      spLog("v1.1.4 grid prebuilt on SteamPage addr=" + ui.pageAddr + " buttons=" + cbIds.length);
      return ui;
    } catch (e) {
      for (var c = 0; c < cbIds.length; c++) { try { UnbindDelegateCallback(cbIds[c]); } catch (e2) {} }
      for (var d = owned.length - 1; d >= 0; d--) spDestroyOwned(owned[d]);
      return null;
    }
  }

  var spNextBuildTryByPage = {};
  function spReleaseUi(ui) {
    if (!ui) return;
    if (ui.cbIds) {
      for (var c = 0; c < ui.cbIds.length; c++) {
        try { UnbindDelegateCallback(ui.cbIds[c]); } catch (e) {}
      }
      ui.cbIds.length = 0;
    }
    if (ui.owned) {
      for (var i = 0; i < ui.owned.length; i++) spDestroyOwned(ui.owned[i]);
    }
  }

  function spEnsureTableOnPage(sp, mw, now, t0) {
    if (!spValid(sp)) return null;
    var wt = spGet(sp, "WidgetTree");
    var root = wt ? spGet(wt, "RootWidget") : null;
    if (!spValid(root)) return null;
    var a = spAddr(sp);
    var ui = spUiByAddr[a] || null;

    if (ui) {
      if (!spValid(ui.rootVB)) {
        spReleaseUi(ui);
        delete spUiByAddr[a];
        ui = null;
      } else {
        if (now - ui.lastMountCheck >= 2000) {
          ui.lastMountCheck = now;
          if (!spHasChild(root, ui.rootVB)) {
            spReleaseUi(ui);
            delete spUiByAddr[a];
            ui = null;
          } else {
            var vis = spGet(ui.rootVB, "Visibility");
            if (vis !== 0) { try { CallFunction(ui.rootVB, "SetVisibility", 0); } catch (e) {} }
            return ui;
          }
        } else {
          return ui;
        }
      }
    }

    var nextTry = spNextBuildTryByPage[a] || 0;
    if (now < nextTry) return null;
    if (Date.now() - t0 > 80) return null;
    var fresh = spBuildFullTable(sp, root, mw);
    if (!fresh) spNextBuildTryByPage[a] = now + 1500;
    return fresh;
  }

  function spReleaseStaleCaches() {
    for (var k in spUiByAddr) {
      if (spUiByAddr.hasOwnProperty(k)) {
        var ui = spUiByAddr[k];
        if (!ui || !spValid(ui.page) || !spValid(ui.rootVB)) {
          spReleaseUi(ui);
          delete spUiByAddr[k];
        }
      }
    }
  }

  // ---------- game state & refresh ----------
  var spGpsForGS = null, spGsCooldownUntil = 0, spCachedPs = [];
  function spGetCurrentPlayers(mw, now) {
    if (now < spGsCooldownUntil) return spCachedPs;
    try {
      if (!spValid(spGpsForGS)) spGpsForGS = StaticFindObject("/Script/Engine.Default__GameplayStatics");
      if (!spValid(spGpsForGS) || !spSafeObj(mw)) return spCachedPs;
      var gs = CallFunction(spGpsForGS, "GetGameState", mw);
      if (!spValid(gs)) {
        spGsCooldownUntil = now + 15000;
        return spCachedPs;
      }
      var arr = spGet(gs, "PlayerArray");
      if (arr && arr.length !== undefined) {
        spCachedPs = arr;
        return spCachedPs;
      }
      return [];
    } catch (e) {
      spGsCooldownUntil = now + 15000;
      return spCachedPs;
    }
  }

  function spRefreshPage(ui, force) {
    if (!ui || !spValid(ui.page) || !spValid(ui.rootVB)) return;
    var now = Date.now();
    if (!force && now - ui.lastRefresh < 500) return;
    ui.lastRefresh = now;
    if (!ui.staticFontOk && ui.staticFonts) {
      var allFontOk = true;
      for (var sfi = 0; sfi < ui.staticFonts.length; sfi++) { if (!spApplyFont(ui.staticFonts[sfi].tb, ui.staticFonts[sfi].sz)) allFontOk = false; }
      ui.staticFontOk = allFontOk;
    }
    if (!ui.rowsFontOk) {
      var allRowsFontOk = true;
      for (var rf = 0; rf < ui.rows.length; rf++) {
        var rrow = ui.rows[rf];
        if (!rrow || !rrow.cells) continue;
        for (var rfc = 0; rfc < 3; rfc++) {
          if (rrow.lastSize[rfc] === 0) {
            if (spApplyFont(rrow.cells[rfc], SP_FONT_BASE)) rrow.lastSize[rfc] = SP_FONT_BASE;
            else allRowsFontOk = false;
          }
        }
      }
      ui.rowsFontOk = allRowsFontOk;
    }

    var players = spGetCurrentPlayers(ui.mw || spMw, now);
    var list = [];
    for (var j = 0; j < players.length; j++) {
      var ps = players[j];
      if (!spSafeObj(ps)) continue; // skip half-destroyed PlayerStates (avoids GetPlayerName SEH)
      var name = "";
      try { var nv = CallFunction(ps, "GetPlayerName"); if (typeof nv === "string" && nv !== "None" && nv.indexOf("ERR") !== 0) name = nv; } catch (e) { name = ""; }
      var sid = spSteamIdOf(ps);
      var sidStr = sid ? sid.toString() : "";
      var local = (spLocalPsAddr !== "" && String(spAddr(ps)) === spLocalPsAddr) || (sidStr !== "" && sidStr === spLocalSteamId);
      list.push({ name: name, local: local, sid: sidStr });
    }
    list.sort(function (a, b) { return (a.local ? 0 : 1) - (b.local ? 0 : 1); });
    ui.currentList = list; // click handler resolves sid dynamically per current row data
    for (var k = 0; k < list.length; k++) { if (list[k].sid && !list[k].local) spRequestName(list[k].sid); }

    try { CallFunction(ui.empty, "SetVisibility", list.length === 0 ? 0 : 1); } catch (e) {}

    for (var r = 0; r < ui.rows.length; r++) {
      var row = ui.rows[r];
      if (!row || !spValid(row.border)) continue;
      var p = list[r];
      if (!p) {
        if (!row.hidden) { try { CallFunction(row.border, "SetVisibility", 1); } catch (e) {} row.hidden = true; }
        continue;
      }
      if (row.hidden) { try { CallFunction(row.border, "SetVisibility", 0); } catch (e) {} row.hidden = false; }

      if (row.lastLocal !== p.local) {
        if (p.local) spSetCol(row.border, 0.85, 0.55, 0.14, 0.28);
        else if (r % 2 === 1) spSetCol(row.border, 1, 1, 1, 0.04);
        else spSetCol(row.border, 0, 0, 0, 0);
        row.lastLocal = p.local;
      }

      var dispName = p.name;
      if (!dispName) dispName = p.local ? (spLocalSteamName || "我") : "…";
      var texts = [
        dispName + (p.local ? "（你）" : ""),
        (p.sid || p.local) ? spDisplaySteamName(p) : "—",
        p.sid || (p.local && spLocalSteamId ? spLocalSteamId : "—")
      ];
      for (var ci = 0; ci < 3; ci++) {
        if (row.cells.length !== 3 || !spValid(row.cells[ci])) continue;
        var sText = texts[ci];
        if (row.last[ci] !== sText) { spSet(row.cells[ci], sText); row.last[ci] = sText; }
        // auto-fit font size to keep FULL text inside its own column (only call SetFont when size tier changes)
        var wantSize = spFitFontSize(sText, ci);
        if (row.lastSize[ci] !== wantSize) { if (spApplyFont(row.cells[ci], wantSize)) row.lastSize[ci] = wantSize; }
      }
    }
  }

  // ---------- main scheduler ----------
  var spLastCleanupAt = 0, spLastSaveCheckAt = 0, spLastErrLogAt = 0, spLastCurPageAddr = "";

  function spTick(now) {
    var r = spResolveActiveMw(now);
    if (r.didHeavyScan) return;

    var mw = r.mw;
    if (!spValid(mw)) {
      if (now - spLastCleanupAt >= 10000) { spLastCleanupAt = now; spReleaseStaleCaches(); }
      if (now - spLastSaveCheckAt >= 8000) { spLastSaveCheckAt = now; spSaveNameCache(); }
      return;
    }
    try { var mb = spGet(mw, "ModBP"); if (spSafeObj(mb)) spModActor = mb; } catch (e) {}

    spJobLocalInfo(now);
    spFixTitles(mw, now);

    var cur = spGetCurrentPageFromMw(mw);
    if (spValid(cur)) {
      var ui = spEnsureTableOnPage(cur, mw, now, now);
      if (ui) {
        ui.mw = mw;
        var ca = String(spAddr(cur));
        if (ca !== spLastCurPageAddr || ui.lastRefresh === 0) {
          spLastCurPageAddr = ca;
          spRefreshPage(ui, true);
        } else {
          spRefreshPage(ui, false);
        }
      }
    } else {
      spLastCurPageAddr = "";
    }

    if (now - spLastCleanupAt >= 10000) { spLastCleanupAt = now; spReleaseStaleCaches(); }
    if (now - spLastSaveCheckAt >= 8000) { spLastSaveCheckAt = now; spSaveNameCache(); }
  }

  spLoadNameCache();
  setInterval(function () {
    if (!spAlive()) return;
    try {
      spTick(Date.now());
    } catch (e) {
      var now = Date.now();
      if (now - spLastErrLogAt > 10000) {
        spLastErrLogAt = now;
        spLog("tick err (continues next tick): " + String(e).substring(0, 120));
      }
    }
  }, 400);
  spLog("v1.1.4 scheduled (standalone Carbon CJK font, no ModHub CN needed, auto-fit, clickable SteamID, safeObj guard)");
})();
