// SteamPeek / 照妖镜 v1.0.0（社区发布版）— ModHub「1 照妖镜」页签：中文标题 + 玩家表格（昵称 / Steam 名 / SteamID）
// v5 root-cause fixes (proven by probe22/probe23 on live game):
//  - Old ModHub widgets and old SteamPage_C pages stay in memory (IsValid()=true) after switching maps/reopening!
//    Active ModHub widget has IsInViewport()==true AND ModBP != null; old ones have IsInViewport()==false & ModBP==null.
//  - Never use FindFirstOf("SteamPage_C") / FindFirstOf("ModHub_C") blindly:
//      * cache active ModHub_C widget (spMw); re-acquire via FindAllOf("ModHub_C") filtered by IsInViewport/ModBP only when stale (rate-limited).
//      * active page = CallFunction(spMw, "GetDisplayedPage") (verified working), fallback PageContainer.GetChildAt(0); build ONLY if class is SteamPage_C.
//  - MenuItem.UserMod can be null in menu items; match & validate cache via CurrentName (stable ASCII string set by ModHub), plus tie to spMw.
//  - Remove manual IsModRegistered/RegisterMod (ModHub's own SearchForMods already picks up our spawned actor, as seen in mission screenshot).
//  - Keep: at most one expensive search per tick, local Steam name via GetPlayerSteamName, disk cache steam_names.json,
//    fail backoff + global net cooldown (anti circuit-breaker), auto deferred spawn of SteamPeekNameList_C when missing (max 2 tries).

print("[SteamPeek] script v1.1.0 (blueprint-clean + instant-grid UI) loaded");

function spLog(s) { try { print("[SteamPeek] " + s); } catch (e) {} }
function spValid(o) {
  try { return !!(o && typeof o === "object" && o.IsValid && o.IsValid()); } catch (e) { return false; }
}
function spAddr(o) { try { return spValid(o) ? o.GetAddress() : 0; } catch (e) { return 0; } }
function spTextOf(tb) {
  try { if (!spValid(tb)) return ""; var v = CallFunction(tb, "GetText"); return (typeof v === "string") ? v : (v == null ? "" : String(v)); }
  catch (e) { return ""; }
}
function spSet(tb, s) {
  try { if (spValid(tb)) CallFunction(tb, "SetText", s); } catch (e) {}
}
function spBudget(ms, fn) {
  try { if (typeof __withExecBudget === "function") return __withExecBudget(ms, fn); } catch (e) {}
  return fn();
}
function spIsOurPageObj(o) {
  if (!spValid(o)) return false;
  try { var n = o.GetFullName(); return typeof n === "string" && n.indexOf("SteamPage_C ") === 0; } catch (e) { return false; }
}

// ---------- UClass cache for UMG ----------
var spClsTB = null, spClsVB = null, spClsHB = null;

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
var spLocalSteamId = "", spLocalSteamName = "";
function spInitLocalInfo() {
  if (spLocalSteamId && spLocalSteamName) return;
  try {
    var su = StaticFindObject("/Script/FSD.Default__FSDSteamUtils");
    if (su) {
      if (!spLocalSteamId) { var id = CallFunction(su, "GetPlayerSteamID"); if (id) spLocalSteamId = String(id); }
      if (!spLocalSteamName) { var nm = CallFunction(su, "GetPlayerSteamName"); if (typeof nm === "string" && nm) spLocalSteamName = nm; }
    }
  } catch (e) {}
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
    // fallback: write directly under ue4ss/mods root (always exists) when folder differs under MintCat import
    if (spNameFallbackPath && writeFile(spNameFallbackPath, txt)) {
      spNameFilePath = spNameFallbackPath;
      spCacheDirty = false;
    }
  } catch (e) {}
}
function spDecodeEntities(s) {
  return s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&#39;/g, "'").replace(/&amp;/g, "&");
}
// Parse regular Steam profile HTML (NOT ?xml=1 which gets HTTP 429 rate-limited).
// Verified on live teammates: <span class="actual_persona_name">...</span> returns names in ~0.45s~1.1s with status 200.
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
        var retryMs = is429 ? 300000 : 25000; // 429: cool down 5 min for this id; others: 25s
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

// ---------- active ModHub widget (spMw) detection ----------
var spMw = null, spLastFindMwAt = 0;
var spMwCooldownUntil = 0, spMwScanCursor = 0, spMwViewportCacheAt = 0, spMwLastInVp = false;
// Pure property prefilter (memory read only, NO ProcessEvent -> never throws SEH on half-destroyed widgets):
// keep candidates only when ModBP alive and Visibility is not Hidden(2)/Collapsed(1).
function spMwPrefilter(mw) {
  if (!spValid(mw)) return false;
  try { if (!spValid(GetProperty(mw, "ModBP"))) return false; } catch (e) { return false; }
  try {
    var vis = GetProperty(mw, "Visibility");
    if (vis === 2 || vis === 1 || vis === "Hidden" || vis === "Collapsed" || vis === 1) return false;
  } catch (e) {}
  return true;
}
function spMwIsActive(mw, checkVp) {
  if (!spMwPrefilter(mw)) return false;
  if (checkVp === false) return true;
  var now = Date.now();
  if (mw === spMw && (now - spMwViewportCacheAt) < 3000) return spMwLastInVp;
  if (now < spMwCooldownUntil) return false;
  try {
    var rv = CallFunction(mw, "IsInViewport");
    if (typeof rv !== "boolean") { spMwCooldownUntil = now + 15000; return false; }
    var ok = (rv === true);
    if (mw === spMw) { spMwViewportCacheAt = now; spMwLastInVp = ok; }
    return ok;
  } catch (e) {
    spMwCooldownUntil = Date.now() + 15000;
    return false;
  }
}
function spFindActiveMw() {
  var now = Date.now();
  if (now < spMwCooldownUntil) return null;
  var all = null;
  try { all = FindAllOf("ModHub_C"); } catch (e) { return null; }
  if (!all || all.length === undefined || all.length === 0) return null;
  var cands = [];
  for (var i = 0; i < all.length; i++) { if (spMwPrefilter(all[i])) cands.push(all[i]); }
  if (cands.length === 0) return null;
  // Cursor round-robin: at most 2 IsInViewport ProcessEvent probes per round (never >2 SEH in one round, far below breaker threshold 5).
  // On any thrown exception -> abort round immediately and cool down 15s.
  var tries = 0, idx = (spMwScanCursor % cands.length);
  while (tries < 2 && tries < cands.length) {
    var cand = cands[idx];
    tries++;
    var vpOk = false;
    try { var rv = CallFunction(cand, "IsInViewport");
      if (typeof rv !== "boolean") { spMwCooldownUntil = Date.now() + 15000; spMwScanCursor = idx + 1; return null; }
      vpOk = (rv === true);
    } catch (e) {
      spMwCooldownUntil = Date.now() + 15000;
      spMwScanCursor = idx + 1;
      spLog("candidate IsInViewport threw, cool down 15s");
      return null;
    }
    if (vpOk) {
      spMwScanCursor = 0;
      spMwViewportCacheAt = now; spMwLastInVp = true;
      return cand;
    }
    idx = (idx + 1) % cands.length;
    spMwScanCursor = idx;
  }
  return null;
}

// ---------- MenuItem title fixer (scan active mw's MenuItems directly via CurrentName; no fragile single-item cache) ----------
function spItemCurrentName(it) {
  try { var s = GetProperty(it, "CurrentName"); return (s === null || s === undefined) ? "" : String(s); } catch (e) { return ""; }
}
function spFixTitles(mw) {
  try {
    var ml = GetProperty(mw, "MenuItemList");
    var items = ml ? GetProperty(ml, "MenuItems") : null;
    if (items && items.length !== undefined) {
      for (var i = 0; i < items.length; i++) {
        var it = items[i];
        if (!spValid(it)) continue;
        var cn = spItemCurrentName(it);
        if (cn && (cn.indexOf("Steam Info") >= 0 || cn.indexOf("玩家 Steam") >= 0 || cn.indexOf("照妖镜") >= 0)) {
          if (cn !== "1 照妖镜") { try { SetProperty(it, "CurrentName", "1 照妖镜"); } catch (e) {} }
          var tb = GetProperty(it, "ButtonText");
          if (spValid(tb) && spTextOf(tb) !== "1 照妖镜") spSet(tb, "1 照妖镜");
        }
      }
    }
  } catch (e) {}
}


// ---------- v1.1.0 UI engine (fixed-width columns, prebuilt instant mount, local highlight, nickname fallback) ----------
var spClsSizeBox = null, spClsBorder = null;
function spEnsureWidgetClassesV110() {
  try {
    if (!spClsTB) spClsTB = StaticFindObject("/Script/UMG.TextBlock");
    if (!spClsVB) spClsVB = StaticFindObject("/Script/UMG.VerticalBox");
    if (!spClsHB) spClsHB = StaticFindObject("/Script/UMG.HorizontalBox");
    if (!spClsSizeBox) spClsSizeBox = StaticFindObject("/Script/UMG.SizeBox");
    if (!spClsBorder) spClsBorder = StaticFindObject("/Script/UMG.Border");
  } catch (e) {}
  return !!(spClsTB && spClsVB && spClsHB && spClsSizeBox && spClsBorder);
}

var spFont = null;
function spEnsureFont(mw) {
  if (spFont) return spFont;
  try {
    var ml = GetProperty(mw, "MenuItemList");
    var items = ml ? GetProperty(ml, "MenuItems") : null;
    if (items && items.length) { spFont = GetProperty(GetProperty(items[0], "ButtonText"), "Font"); }
  } catch (e) {}
  return spFont;
}
function spNewRaw(cls, outer) {
  if (!spValid(cls)) return null;
  try { var o = NewUObject(cls, outer); if (o && o.AddToRoot) o.AddToRoot(); return spValid(o) ? o : null; } catch (e) { return null; }
}
function spApplyFont(tb, size) {
  if (spFont) { try { var f = spFont; f.Size = size; CallFunction(tb, "SetFont", f); } catch (e) {} }
}
function spSetCol(border, r, g, b, a) {
  if (!spValid(border)) return;
  try { CallFunction(border, "SetBrushColor", { R: r, G: g, B: b, A: a }); } catch (e) {}
}

var SP_COL_W = [300, 320, 290]; // 三列固定宽度（Slate 单位）
var SP_ROW_H_PAD = 5;           // 行上下间距

// 在指定行容器内建 3 个固定宽 SizeBox + TextBlock
function spMakeFixedCells(hb, parentOuter, fontSize, outOwned, isHeader) {
  var cells = [];
  var titles = isHeader ? ["房间内昵称", "Steam 名", "SteamID"] : ["", "", ""];
  for (var i = 0; i < 3; i++) {
    var sb = spNewRaw(spClsSizeBox, parentOuter);
    var tb = spNewRaw(spClsTB, parentOuter);
    if (!sb || !tb) continue;
    outOwned.push(sb); outOwned.push(tb);
    try { CallFunction(sb, "SetWidthOverride", SP_COL_W[i]); } catch (e) {}
    try { CallFunction(sb, "SetMinDesiredWidth", SP_COL_W[i]); } catch (e) {}
    try { CallFunction(hb, "AddChildToHorizontalBox", sb); } catch (e) {}
    try { CallFunction(sb, "AddChildToHorizontalBox", tb); } catch (e) {}
    // 兼容 SizeBox 不支持 AddChildToHorizontalBox 的情况（不同 UPanelWidget 内容添加接口差异兜底）
    try {
      var hasTb = false;
      var cc = CallFunction(sb, "GetChildrenCount");
      if (typeof cc === "number" && cc > 0) hasTb = true;
      if (!hasTb) CallFunction(sb, "AddChild", tb);
    } catch (e) {}
    spApplyFont(tb, fontSize);
    if (titles[i]) spSet(tb, titles[i]);
    cells.push(tb);
  }
  return cells;
}

// 通过 CanvasPanel 根把任何 widget 加到 VerticalBox（提供内容添加兼容兜底）
function spAddToVB(vb, w) {
  if (!spValid(vb) || !spValid(w)) return null;
  try { var s = CallFunction(vb, "AddChildToVerticalBox", w); if (s) return s; } catch (e) {}
  try { return CallFunction(vb, "AddChild", w); } catch (e) {}
  return null;
}

// 在每个 SteamPage_C 根画布上只建一次表格，存按地址索引的缓存
var spUiByAddr = {};
function spIsBuiltOn(sp) {
  if (!spValid(sp)) return null;
  var a = spAddr(sp);
  if (!a) return null;
  var ui = spUiByAddr[a];
  if (!ui) return null;
  if (!spValid(ui.rootVB)) return null;
  return ui;
}

function spBuildOnPage(sp, mw) {
  if (!spEnsureWidgetClassesV110()) return null;
  var exist = spIsBuiltOn(sp);
  if (exist) return exist;
  spEnsureFont(mw);
  var wt = GetProperty(sp, "WidgetTree");
  var root = wt ? GetProperty(wt, "RootWidget") : null;
  if (!spValid(root)) return null;

  // 安全兜底：把根画布原有的蓝图子控件（如残留啤酒控件）收起（只 SetVisibility，绝不清容器、绝不碰 PageContainer）
  try {
    var cnt = CallFunction(root, "GetChildrenCount");
    if (typeof cnt === "number") {
      for (var i = 0; i < cnt; i++) {
        var ch = CallFunction(root, "GetChildAt", i);
        if (spValid(ch)) { try { CallFunction(ch, "SetVisibility", 1); } catch (e) {} }
      }
    }
  } catch (e) {}

  var owned = [];
  var vb = spNewRaw(spClsVB, sp);
  if (!vb) return null;
  owned.push(vb);
  try {
    var slot = CallFunction(root, "AddChildToCanvas", vb);
    if (slot) {
      CallFunction(slot, "SetAnchors", { Minimum: { X: 0, Y: 0 }, Maximum: { X: 1, Y: 1 } });
      CallFunction(slot, "SetOffsets", { Left: 32, Top: 20, Right: 32, Bottom: 20 });
    }
  } catch (e) {}

  // 标题行（左标题 + 右侧小提示）
  var titleHB = spNewRaw(spClsHB, sp); owned.push(titleHB);
  var ts = spAddToVB(vb, titleHB);
  try { if (ts) CallFunction(ts, "SetPadding", { Left: 0, Top: 0, Right: 0, Bottom: 10 }); } catch (e) {}
  var titleTB = spNewRaw(spClsTB, sp); owned.push(titleTB);
  try { CallFunction(titleHB, "AddChildToHorizontalBox", titleTB); } catch (e) {}
  spSet(titleTB, "照妖镜"); spApplyFont(titleTB, 34);
  var tipTB = spNewRaw(spClsTB, sp); owned.push(tipTB);
  try { CallFunction(titleHB, "AddChildToHorizontalBox", tipTB); } catch (e) {}
  spSet(tipTB, "    游戏昵称可改 · Steam 名与 ID 实时对照"); spApplyFont(tipTB, 18);

  // 表头（深暖金底色 Border + 3 固定列）
  var hBorder = spNewRaw(spClsBorder, sp); owned.push(hBorder);
  spSetCol(hBorder, 0.20, 0.15, 0.07, 0.92);
  var hbSlot = spAddToVB(vb, hBorder);
  try { if (hbSlot) CallFunction(hbSlot, "SetPadding", { Left: 0, Top: 0, Right: 0, Bottom: 8 }); } catch (e) {}
  var hHB = spNewRaw(spClsHB, sp); owned.push(hHB);
  try { CallFunction(hBorder, "AddChildToHorizontalBox", hHB); } catch (e) {}
  try {
    var hcc = CallFunction(hBorder, "GetChildrenCount");
    if (!hcc || hcc === 0) CallFunction(hBorder, "AddChild", hHB);
  } catch (e) {}
  var hCells = spMakeFixedCells(hHB, sp, 23, owned, true);

  // 预建 12 行（Border 包 HorizontalBox，方便整行底色高亮）
  var rows = [];
  for (var r = 0; r < 12; r++) {
    var rBorder = spNewRaw(spClsBorder, sp);
    if (!rBorder) continue;
    owned.push(rBorder);
    spSetCol(rBorder, 0, 0, 0, 0);
    var rs = spAddToVB(vb, rBorder);
    try { if (rs) CallFunction(rs, "SetPadding", { Left: 0, Top: SP_ROW_H_PAD, Right: 0, Bottom: SP_ROW_H_PAD }); } catch (e) {}
    var rHB = spNewRaw(spClsHB, sp); owned.push(rHB);
    try { CallFunction(rBorder, "AddChildToHorizontalBox", rHB); } catch (e) {}
    try {
      var rcc = CallFunction(rBorder, "GetChildrenCount");
      if (!rcc || rcc === 0) CallFunction(rBorder, "AddChild", rHB);
    } catch (e) {}
    var cells = spMakeFixedCells(rHB, sp, 24, owned, false);
    try { CallFunction(rBorder, "SetVisibility", 1); } catch (e) {}
    rows.push({ border: rBorder, hb: rHB, cells: cells, hidden: true, lastLocal: null, last: ["", "", ""] });
  }

  var emptyTB = spNewRaw(spClsTB, sp); owned.push(emptyTB);
  spAddToVB(vb, emptyTB);
  spSet(emptyTB, "正在读取房间玩家…"); spApplyFont(emptyTB, 22);
  try { CallFunction(emptyTB, "SetVisibility", 1); } catch (e) {}

  try { CallFunction(vb, "SetVisibility", 0); } catch (e) {}
  var ui = { page: sp, pageAddr: spAddr(sp), root: root, rootVB: vb, headerCells: hCells, rows: rows, empty: emptyTB, lastRefresh: 0, owned: owned };
  spUiByAddr[spAddr(sp)] = ui;
  spLog("v1.1.0 grid prebuilt on SteamPage addr=" + spAddr(sp));
  return ui;
}

function spReleaseUiCache() {
  for (var k in spUiByAddr) {
    if (spUiByAddr.hasOwnProperty(k)) {
      var ui = spUiByAddr[k];
      if (!ui || !spValid(ui.page) || !spValid(ui.rootVB)) {
        if (ui && ui.owned) {
          for (var i = 0; i < ui.owned.length; i++) {
            try { if (ui.owned[i] && ui.owned[i].RemoveFromRoot) ui.owned[i].RemoveFromRoot(); } catch (e) {}
          }
        }
        delete spUiByAddr[k];
      }
    }
  }
}

// 刷新指定已建表页的数据（500ms 节流，force=true 立即刷；只 SetText 变化的格子）
function spRefreshPage(ui, force) {
  if (!ui || !spValid(ui.page) || !spValid(ui.rootVB)) return;
  var now = Date.now();
  if (!force && now - ui.lastRefresh < 500) return;
  ui.lastRefresh = now;

  spInitLocalInfo();
  var players = [];
  var gs = spGetCurrentGameState();
  if (spValid(gs)) {
    try { var arr = GetProperty(gs, "PlayerArray"); if (arr && arr.length !== undefined) players = arr; } catch (e) {}
  }
  var list = [];
  for (var j = 0; j < players.length; j++) {
    var ps = players[j];
    if (!spValid(ps)) continue;
    var name = "";
    try { var nv = CallFunction(ps, "GetPlayerName"); name = (typeof nv === "string" && nv !== "None") ? nv : ""; } catch (e) { name = ""; }
    var sid = spSteamIdOf(ps);
    var sidStr = sid ? sid.toString() : "";
    var local = (sidStr !== "" && sidStr === spLocalSteamId);
    list.push({ name: name, local: local, sid: sidStr });
  }
  list.sort(function (a, b) { return (a.local ? 0 : 1) - (b.local ? 0 : 1); });
  for (var k = 0; k < list.length; k++) { if (list[k].sid) spRequestName(list[k].sid); }

  var showEmpty = (list.length === 0);
  try { CallFunction(ui.empty, "SetVisibility", showEmpty ? 0 : 1); } catch (e) {}

  for (var r = 0; r < ui.rows.length; r++) {
    var row = ui.rows[r];
    if (!row || !spValid(row.border)) continue;
    var p = list[r];
    if (!p) {
      if (!row.hidden) { try { CallFunction(row.border, "SetVisibility", 1); } catch (e) {} row.hidden = true; }
      continue;
    }
    if (row.hidden) { try { CallFunction(row.border, "SetVisibility", 0); } catch (e) {} row.hidden = false; }

    // 本地行暖金高亮底色 / 普通行极淡斑马纹
    if (row.lastLocal !== p.local) {
      if (p.local) spSetCol(row.border, 0.85, 0.55, 0.14, 0.28);
      else if (r % 2 === 1) spSetCol(row.border, 1, 1, 1, 0.04);
      else spSetCol(row.border, 0, 0, 0, 0);
      row.lastLocal = p.local;
    }

    var dispName = p.name;
    if (!dispName) dispName = p.local ? (spLocalSteamName || "我") : "…";
    var n1 = dispName + (p.local ? "（你）" : "");
    var n2 = (p.sid || p.local) ? spDisplaySteamName(p) : "—";
    var n3 = p.sid || (p.local && spLocalSteamId ? spLocalSteamId : "—");
    if (row.last[0] !== n1 && row.cells[0]) { spSet(row.cells[0], n1); row.last[0] = n1; }
    if (row.last[1] !== n2 && row.cells[1]) { spSet(row.cells[1], n2); row.last[1] = n2; }
    if (row.last[2] !== n3 && row.cells[2]) { spSet(row.cells[2], n3); row.last[2] = n3; }
  }
}

// ---------- game state & current page (native UMG only, never blueprint GetDisplayedPage) ----------
var spGps = null, spModActor = null, spLastFindModActorAt = 0;
function spGetCurrentGameState() {
  try {
    if (!spValid(spGps)) spGps = StaticFindObject("/Script/Engine.Default__GameplayStatics");
    if (!spValid(spGps)) return null;
    var ctx = null;
    if (spMwIsActive(spMw, false)) ctx = GetProperty(spMw, "ModBP");
    if (!spValid(ctx) && spValid(spModActor)) ctx = spModActor;
    if (!spValid(ctx)) return null;
    var gs = CallFunction(spGps, "GetGameState", ctx);
    if (spValid(gs)) return gs;
  } catch (e) {}
  return null;
}
function spGetCurrentPageFromMw(mw) {
  if (!spMwIsActive(mw, false)) return null;
  try {
    var pc = GetProperty(mw, "PageContainer");
    if (spValid(pc)) {
      var cnt = CallFunction(pc, "GetChildrenCount");
      if (typeof cnt === "number" && cnt > 0) {
        var c0 = CallFunction(pc, "GetChildAt", 0);
        if (spIsOurPageObj(c0)) return c0;
      }
    }
  } catch (e) {}
  return null;
}

// ---------- v1.0.2 active window job (anti-SEH cap + 15s cooldown kept intact) ----------
var spModHubActor = null;
function spJobActiveMw(now) {
  if (now < spMwCooldownUntil) return;
  if (spMwIsActive(spMw, false)) {
    if (now - spMwViewportCacheAt > 3000) { spMwIsActive(spMw, true); }
    return;
  }
  if (now - spLastFindMwAt < 600) return;
  spLastFindMwAt = now;
  var found = spFindActiveMw();
  if (spValid(found)) {
    var changed = spAddr(found) !== spAddr(spMw);
    spMw = found;
    try { var mb = GetProperty(spMw, "ModBP"); if (spValid(mb)) spModHubActor = mb; } catch (e) {}
    if (changed) spLog("active ModHub widget acquired addr=" + spAddr(spMw));
  }
}
function spJobModActor(now) {
  if (spValid(spModActor)) return;
  if (now - spLastFindModActorAt < 4000) return;
  spLastFindModActorAt = now;
  try { var f = FindFirstOf("SteamPeekNameList_C"); if (spValid(f)) spModActor = f; } catch (e) {}
}

// ---------- main tick (150ms fast response, no 2s build throttle) ----------
var spBeat = 0, spTickLoggedErr = 0, spLastCurPageAddr = null, spLastTitleFixAt = 0;
function spTickInner() {
  var now = Date.now();
  spBeat++;

  if (!spMwIsActive(spMw, false)) { spJobActiveMw(now); }

  if (spMwIsActive(spMw, false)) {
    if (now - spLastTitleFixAt > 1200) { spLastTitleFixAt = now; spFixTitles(spMw); }
    var cur = spGetCurrentPageFromMw(spMw);
    if (spValid(cur)) {
      var ui = spIsBuiltOn(cur);
      if (!ui) ui = spBuildOnPage(cur, spMw);
      var a = spAddr(cur);
      if (ui && a !== spLastCurPageAddr) {
        spLastCurPageAddr = a;
        spRefreshPage(ui, true);
      } else if (ui) {
        spRefreshPage(ui, false);
      }
    } else {
      spLastCurPageAddr = null;
    }
  }

  if (spBeat % 10 === 0) { spJobModActor(now); spReleaseUiCache(); }
  if (spBeat % 8 === 0) { spInitLocalInfo(); spSaveNameCache(); }
}

spInitLocalInfo();
spLoadNameCache();
spLog("local steam id=" + spLocalSteamId + " name=" + spLocalSteamName);
setInterval(function () {
  try { spBudget(200, spTickInner); }
  catch (e) { spTickLoggedErr++; if (spTickLoggedErr <= 5) spLog("tick interrupted/err #" + spTickLoggedErr + ": " + String(e)); }
}, 400);
spLog("v1.1.0 scheduled (clean no-prebuild-scan, 400ms tick, low ProcessEvent)");
