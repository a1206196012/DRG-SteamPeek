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

print("[SteamPeek] script v1.0.2 (mw-probe-cap2-cooldown15s) loaded");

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
function spEnsureWidgetClasses() {
  if (spClsTB && spClsVB && spClsHB) return true;
  try {
    if (!spClsTB) spClsTB = StaticFindObject("/Script/UMG.TextBlock");
    if (!spClsVB) spClsVB = StaticFindObject("/Script/UMG.VerticalBox");
    if (!spClsHB) spClsHB = StaticFindObject("/Script/UMG.HorizontalBox");
  } catch (e) {}
  return !!(spClsTB && spClsVB && spClsHB);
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
        var tb = GetProperty(it, "ButtonText");
        if (!spValid(tb)) continue;
        if (cn) {
          if (cn.indexOf("Steam Info") >= 0 || cn.indexOf("玩家 Steam") >= 0 || cn.indexOf("照妖镜") >= 0) {
            if (cn !== "1 照妖镜") { try { SetProperty(it, "CurrentName", "1 照妖镜"); } catch (e) {} }
            if (spTextOf(tb) !== "1 照妖镜") spSet(tb, "1 照妖镜");
          }
        } else {
          var t0 = spTextOf(tb);
          if (t0 === "1 Steam Info" || t0 === "1 照妖镜") {
            try { SetProperty(it, "CurrentName", "1 照妖镜"); } catch (e) {}
            spSet(tb, "1 照妖镜");
          }
        }
      }
    }
    var tabs = GetProperty(mw, "PageTabWidgets");
    if (tabs && tabs.length !== undefined) {
      for (var j = 0; j < tabs.length; j++) {
        var tb3 = GetProperty(tabs[j], "ButtonText");
        if (!spValid(tb3)) continue;
        var txt3 = spTextOf(tb3);
        if (txt3 === "Steam Info" || txt3 === "玩家 Steam 信息" || txt3 === "照妖镜") spSet(tb3, "照妖镜");
      }
    }
  } catch (e) {}
}

// ---------- UI build ----------
var spPage = null, spPageAddr = null, spBuilt = false, spUI = null, spFont = null;
function spEnsureFont(mw) {
  if (spFont) return spFont;
  try {
    var ml = GetProperty(mw, "MenuItemList");
    var items = ml ? GetProperty(ml, "MenuItems") : null;
    if (items && items.length) { spFont = GetProperty(GetProperty(items[0], "ButtonText"), "Font"); }
  } catch (e) {}
  return spFont;
}
function spNewWidget(cls, outer) {
  if (!spValid(cls)) return null;
  try { var o = NewUObject(cls, outer); if (o && o.AddToRoot) o.AddToRoot(); return spValid(o) ? o : null; } catch (e) { return null; }
}
function spStyle(tb, size) {
  if (spFont) { try { var f = spFont; f.Size = size; CallFunction(tb, "SetFont", f); } catch (e) {} }
}
function spMakeTB(parent, text, size) {
  var tb = spNewWidget(spClsTB, spPage);
  if (!tb) return null;
  try { CallFunction(parent, "AddChildToVerticalBox", tb); } catch (e) {}
  if (text !== null) spSet(tb, text);
  spStyle(tb, size);
  return tb;
}
function spMakeRow(vb) {
  var hb = spNewWidget(spClsHB, spPage);
  if (!hb) return null;
  try { CallFunction(vb, "AddChildToVerticalBox", hb); } catch (e) {}
  var cells = [];
  for (var i = 0; i < 3; i++) {
    var tb = spNewWidget(spClsTB, spPage);
    if (!tb) continue;
    try { CallFunction(hb, "AddChildToHorizontalBox", tb); } catch (e) {}
    spStyle(tb, 22);
    try { CallFunction(tb, "SetMinDesiredWidth", i === 0 ? 240 : 280); } catch (e) {}
    cells.push(tb);
  }
  try { CallFunction(hb, "SetVisibility", 1); } catch (e) {}
  return { hb: hb, cells: cells, hidden: true, last: ["", "", ""] };
}
function spBuild(sp, mw) {
  if (!spEnsureWidgetClasses()) return false;
  spEnsureFont(mw);
  var wt = GetProperty(sp, "WidgetTree");
  var root = GetProperty(wt, "RootWidget");
  if (!spValid(root)) return false;
  var cnt = CallFunction(root, "GetChildrenCount");
  if (typeof cnt === "number") {
    for (var i = 0; i < cnt; i++) {
      var ch = CallFunction(root, "GetChildAt", i);
      if (spValid(ch)) { try { CallFunction(ch, "SetVisibility", 1); } catch (e) {} }
    }
  }
  var vb = spNewWidget(spClsVB, sp);
  if (!vb) return false;
  var slot = CallFunction(root, "AddChildToCanvas", vb);
  try { CallFunction(slot, "SetAnchors", { Minimum: { X: 0, Y: 0 }, Maximum: { X: 1, Y: 1 } }); } catch (e) {}
  try { CallFunction(slot, "SetOffsets", { Left: 36, Top: 20, Right: 36, Bottom: 20 }); } catch (e) {}
  var title = spMakeTB(vb, "照妖镜", 32);
  var header = spMakeRow(vb);
  if (header) {
    spSet(header.cells[0], "房间内昵称");
    spSet(header.cells[1], "Steam 名");
    spSet(header.cells[2], "SteamID");
    try { CallFunction(header.hb, "SetVisibility", 0); } catch (e) {}
    header.hidden = false;
    header.last = ["房间内昵称", "Steam 名", "SteamID"];
  }
  var rows = [];
  for (var r = 0; r < 12; r++) { var row = spMakeRow(vb); if (row) rows.push(row); }
  var empty = spMakeTB(vb, "等待玩家数据…", 20);
  spUI = { vb: vb, title: title, header: header, rows: rows, empty: empty, last: 0 };
  return true;
}

var spGps = null;
// Always query CURRENT world's GameState via GameplayStatics.GetGameState (never cache FSDGameState across maps;
// loading sublevels leave stale GameState objects with IsValid()==true and empty PlayerArray).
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

function spRefreshUI(force) {
  if (!spBuilt || !spUI || !spValid(spPage)) return;
  var now = Date.now();
  if (!force && now - spUI.last < 1000) return;
  spUI.last = now;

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
    try { name = String(CallFunction(ps, "GetPlayerName")); } catch (e) { name = ""; }
    var sid = spSteamIdOf(ps);
    var sidStr = sid ? sid.toString() : "";
    var local = (sidStr !== "" && sidStr === spLocalSteamId);
    list.push({ name: name, local: local, sid: sidStr });
  }
  list.sort(function (a, b) { return (a.local ? 0 : 1) - (b.local ? 0 : 1); });

  for (var k = 0; k < list.length; k++) { if (list[k].sid) spRequestName(list[k].sid); }

  try { if (spValid(spUI.empty)) CallFunction(spUI.empty, "SetVisibility", list.length ? 1 : 0); } catch (e) {}
  for (var r = 0; r < spUI.rows.length; r++) {
    var row = spUI.rows[r];
    if (!spValid(row.hb)) continue;
    var p = list[r];
    if (!p) {
      if (!row.hidden) { try { CallFunction(row.hb, "SetVisibility", 1); } catch (e) {} row.hidden = true; }
      continue;
    }
    if (row.hidden) { try { CallFunction(row.hb, "SetVisibility", 0); } catch (e) {} row.hidden = false; }
    var n1 = p.name + (p.local ? "（你）" : "");
    var n2 = (p.sid || spLocalSteamId) ? spDisplaySteamName(p) : "—";
    var n3 = p.sid || "—";
    if (row.last[0] !== n1) { spSet(row.cells[0], n1); row.last[0] = n1; }
    if (row.last[1] !== n2) { spSet(row.cells[1], n2); row.last[1] = n2; }
    if (row.last[2] !== n3) { spSet(row.cells[2], n3); row.last[2] = n3; }
  }
}

// ---------- current displayed SteamPage from spMw ----------
// NEVER call blueprint GetDisplayedPage() (crashes inside ProcessEvent on cross-map stale internals -> Timer circuit breaker).
// Only use native UMG PageContainer GetChildrenCount / GetChildAt(0).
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

// ---------- world actor self-heal (spawn only, no manual RegisterMod) ----------
var spModActor = null, spModHubActor = null;
var spLastFindModActorAt = 0, spSpawnFailCount = 0, spSpawnDisabled = false;
function spDoSpawn(ctxActor) { spSpawnDisabled = true; spLog("spawn disabled in v8-safe build (never spawns actors)"); }

// ---------- round-robin maintenance jobs (each <= 1 expensive find) ----------
var spLastBuildTryAt = 0;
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
    // grab ModBP (the real Mod_ModHub_C instance) for WorldContext
    try { var mb = GetProperty(spMw, "ModBP"); if (spValid(mb)) spModHubActor = mb; } catch (e) {}
    if (changed) spLog("active ModHub widget acquired addr=" + spAddr(spMw));
  }
}
function spJobPage(now) {
  if (!spMwIsActive(spMw, false)) { spBuilt = false; return; }
  var cur = spGetCurrentPageFromMw(spMw);
  if (!spValid(cur)) return; // our page is not currently displayed -> do nothing (never touch other pages)
  var addr = spAddr(cur);
  spPage = cur;
  if (!spBuilt || addr !== spPageAddr || !spUI || !spValid(spUI.vb)) {
    if (now - spLastBuildTryAt < 2000) return; // throttle failed rebuilds to avoid piling widgets
    spLastBuildTryAt = now;
    spBuilt = false; spUI = null;
    spEnsureFont(spMw);
    if (spBuild(spPage, spMw)) {
      spPageAddr = addr;
      spBuilt = true;
      spLog("page UI built (v1.0.2) on active page at " + addr);
      spRefreshUI(true);
    } else {
      spLog("page UI build failed (v8.1) at " + addr);
    }
  } else {
    spRefreshUI(false);
  }
}
function spJobModActor(now) {
  if (spValid(spModActor)) return;
  spModActor = null;
  if (now - spLastFindModActorAt < 4000) return;
  spLastFindModActorAt = now;
  var found = null;
  try { found = FindFirstOf("SteamPeekNameList_C"); } catch (e) {}
  if (spValid(found)) spModActor = found;
  // v8-safe: NEVER spawns actors; native InitCave asset handles task spawning officially.
}

// ---------- main tick ----------
var spBeat = 0, spTickLoggedErr = 0;
function spTickInner() {
  var now = Date.now();
  spBeat++;

  // light work on cached active objects (0ms, zero FindFirstOf/FindAllOf here)
  if (spMwIsActive(spMw, false)) {
    spFixTitles(spMw);
    spJobPage(now); // page build/refresh uses pure 0ms UMG calls, self-throttled
  }

  // slow jobs: each slot does at most ONE FindFirstOf/FindAllOf (and only when cache invalid)
  var slot = spBeat % 3;
  if (slot === 1) spJobActiveMw(now);
  else if (slot === 2) spJobModActor(now);
  // slot === 0: no slow job this tick (pure breather)

  if (spBeat % 5 === 0) { spInitLocalInfo(); spSaveNameCache(); }
}

spInitLocalInfo();
spLoadNameCache();
spLog("local steam id=" + spLocalSteamId + " name=" + spLocalSteamName);
setInterval(function () {
  try { spBudget(300, spTickInner); }
  catch (e) { spTickLoggedErr++; if (spTickLoggedErr <= 5) spLog("tick interrupted/err #" + spTickLoggedErr + ": " + String(e)); }
}, 300);
spLog("v1.0.2 scheduled (mw cap2/cooldown15s, pure-prop prefilter)");
