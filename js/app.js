/* 公開型GIS メインスクリプト
 * レイヤーは data フォルダに置くだけで自動登録されます。表示設定は管理画面(admin.html)で変更します。
 * (このファイルは基本的に触らなくて大丈夫です)
 */
(function () {
  'use strict';

  // ================= ユーティリティ =================
  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  // 全角→半角、ハイフン類の統一、空白除去(検索用)
  function normalize(s) {
    return String(s == null ? '' : s).normalize('NFKC')
      .replace(/[‐‑‒–—―−ー－]/g, '-').replace(/\s+/g, '').toLowerCase();
  }
  function isEmpty(v) { return v === null || v === undefined || v === ''; }

  var conf = { map: {}, valueMaps: {}, layers: [] };

  // ================= 地図 =================
  var map = L.map('map', { preferCanvas: true, zoomSnap: 1, wheelPxPerZoomLevel: 90 });
  L.control.scale({ imperial: false, position: 'bottomleft' }).addTo(map);

  var ATTR = '<a href="https://maps.gsi.go.jp/development/ichiran.html" target="_blank" rel="noopener">国土地理院</a>';
  var bases = [
    { id: 'std', name: '地理院地図(標準)',
      layer: L.tileLayer('https://cyberjapandata.gsi.go.jp/xyz/std/{z}/{x}/{y}.png',
        { attribution: ATTR, maxNativeZoom: 18, maxZoom: 22, minZoom: 2 }) },
    { id: 'photo', name: '航空写真(地理院シームレス)',
      layer: L.tileLayer('https://cyberjapandata.gsi.go.jp/xyz/seamlessphoto/{z}/{x}/{y}.jpg',
        { attribution: ATTR, maxNativeZoom: 18, maxZoom: 22, minZoom: 2 }) }
  ];
  function setBase(id) {
    bases.forEach(function (b) {
      if (b.id === id) { if (!map.hasLayer(b.layer)) b.layer.addTo(map); b.layer.bringToBack(); }
      else if (map.hasLayer(b.layer)) map.removeLayer(b.layer);
    });
    try { localStorage.setItem('gis_base', id); } catch (e) {}
  }

  // ================= 範囲指定読み込み(Range) =================
  var wholeCache = {};
  var pending = 0;
  function updateLoading() { statusEl.className = pending > 0 ? 'loading' : ''; }

  // パックファイルの一部だけをダウンロードする(GitHub Pagesは対応)
  function fetchBytes(url, off, len) {
    if (wholeCache[url]) return Promise.resolve(wholeCache[url].subarray(off, off + len));
    pending++; updateLoading();
    return fetch(url, { headers: { Range: 'bytes=' + off + '-' + (off + len - 1) } })
      .then(function (r) {
        if (r.status === 206) return r.arrayBuffer().then(function (b) { return new Uint8Array(b); });
        if (r.status === 200) { // Range非対応サーバー: 全体を受け取って使い回す
          return r.arrayBuffer().then(function (b) {
            var u = new Uint8Array(b); wholeCache[url] = u; return u.subarray(off, off + len);
          });
        }
        throw new Error(url + ' (' + r.status + ')');
      })
      .then(function (u) { pending--; updateLoading(); return u; },
        function (e) { pending--; updateLoading(); throw e; });
  }
  var decoder = new TextDecoder('utf-8');
  function parseBytes(u8) { return JSON.parse(decoder.decode(u8)); }
  function dirOf(url) { return url.replace(/[^\/]*$/, ''); }

  // ================= 図形の判定(クリック位置の検索用) =================
  function bboxOf(c, b) {
    b = b || [1e9, 1e9, -1e9, -1e9];
    if (typeof c[0] === 'number') {
      if (c[0] < b[0]) b[0] = c[0]; if (c[1] < b[1]) b[1] = c[1];
      if (c[0] > b[2]) b[2] = c[0]; if (c[1] > b[3]) b[3] = c[1];
    } else { for (var i = 0; i < c.length; i++) bboxOf(c[i], b); }
    return b;
  }
  // 外接矩形をキャッシュ(ダウンロード時に混ざらないよう enumerable:false)
  function fbox(f) {
    if (!f._bb) Object.defineProperty(f, '_bb', { value: bboxOf(f.geometry.coordinates), enumerable: false });
    return f._bb;
  }
  function inRing(x, y, ring) {
    var inside = false;
    for (var i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      var xi = ring[i][0], yi = ring[i][1], xj = ring[j][0], yj = ring[j][1];
      if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  }
  function inPolygon(x, y, rings) {
    if (!inRing(x, y, rings[0])) return false;
    for (var i = 1; i < rings.length; i++) if (inRing(x, y, rings[i])) return false;
    return true;
  }
  function segDist(p, a, b) {
    var dx = b.x - a.x, dy = b.y - a.y, t = 0;
    var l2 = dx * dx + dy * dy;
    if (l2 > 0) { t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2; t = Math.max(0, Math.min(1, t)); }
    var qx = a.x + t * dx - p.x, qy = a.y + t * dy - p.y;
    return Math.sqrt(qx * qx + qy * qy);
  }
  function lineHit(p, line, tol) {
    var prev = null;
    for (var i = 0; i < line.length; i++) {
      var q = map.latLngToLayerPoint([line[i][1], line[i][0]]);
      if (prev && segDist(p, prev, q) <= tol) return true;
      prev = q;
    }
    return false;
  }
  function hitTest(f, ll) {
    var g = f.geometry; if (!g) return false;
    var bb = fbox(f), x = ll.lng, y = ll.lat, t = g.type;
    if (t === 'Polygon' || t === 'MultiPolygon') {
      if (x < bb[0] || x > bb[2] || y < bb[1] || y > bb[3]) return false;
      if (t === 'Polygon') return inPolygon(x, y, g.coordinates);
      return g.coordinates.some(function (p) { return inPolygon(x, y, p); });
    }
    var p = map.latLngToLayerPoint(ll);
    if (t === 'Point') return map.latLngToLayerPoint([g.coordinates[1], g.coordinates[0]]).distanceTo(p) <= 12;
    if (t === 'MultiPoint') return g.coordinates.some(function (c) { return map.latLngToLayerPoint([c[1], c[0]]).distanceTo(p) <= 12; });
    if (t === 'LineString') return lineHit(p, g.coordinates, 8);
    if (t === 'MultiLineString') return g.coordinates.some(function (l) { return lineHit(p, l, 8); });
    return false;
  }

  // ================= スタイル =================
  function makeStyle(cfg, props, op) {
    var s = cfg.style || {};
    var fill = s.fillColor || s.color || '#3388ff';
    if (cfg.styleBy && props) {
      var c = (cfg.styleBy.colors || {})[String(props[cfg.styleBy.field])];
      fill = c || cfg.styleBy.default || fill;
    }
    var color = s.color || fill;
    if (s.invisible) return { interactive: false, stroke: false, fill: false, opacity: 0, fillOpacity: 0 };
    return {
      interactive: false,
      color: color, weight: s.weight != null ? s.weight : 1,
      opacity: (s.opacity != null ? s.opacity : 1) * op,
      fill: s.fill !== false, fillColor: fill,
      fillOpacity: (s.fillOpacity != null ? s.fillOpacity : 0.2) * op
    };
  }
  function makeGeoJSON(st, data) {
    var cfg = st.cfg;
    return L.geoJSON(data, {
      style: function (f) { return makeStyle(cfg, f.properties, st.opacity); },
      pointToLayer: function (f, ll) {
        var o = makeStyle(cfg, f.properties, st.opacity);
        o.radius = (cfg.style && cfg.style.invisible) ? 1 : ((cfg.style && cfg.style.radius) || 6);
        o.weight = (cfg.style && cfg.style.invisible) ? 0 : (cfg.style && cfg.style.weight != null ? cfg.style.weight : 1.5);
        o.fillOpacity = (cfg.style && cfg.style.invisible) ? 0 : 0.85 * st.opacity;
        return L.circleMarker(ll, o);
      }
    });
  }

  // ================= レイヤーの状態 =================
  var states = [];
  var kindOf = { tile: 'raster', tiles: 'tiles' };

  function setHint(st, text) {
    st.hintText = text || '';
    if (st.group) {   // まとめて表示: 中のレイヤーの案内を重複なしで1か所に出す
      var el = st.group.hintEl, seen = {}, list = [];
      if (!el) return;
      var many = st.group.members.length > 1;
      st.group.members.forEach(function (s) {
        var tx = s.hintText ? (many ? s.cfg.name + ': ' : '') + s.hintText : '';
        if (tx && !seen[tx]) { seen[tx] = true; list.push(tx); }
      });
      el.textContent = list.join(' / ');
      el.hidden = !list.length;
      return;
    }
    if (!st.hint) return;
    if (text) { st.hint.textContent = text; st.hint.hidden = false; } else st.hint.hidden = true;
  }
  function minZoomOf(st) { return st.cfg.minZoom || 0; }
  function zoomOk(st) { return map.getZoom() >= minZoomOf(st); }

  // 描画順(設定ファイルで後ろに書いたレイヤーほど上)
  var reorderTimer = null;
  function scheduleReorder() {
    clearTimeout(reorderTimer);
    reorderTimer = setTimeout(function () {
      states.forEach(function (st) {
        if (st.kind === 'raster') return;
        if (st.kind === 'geojson' && st.layer && map.hasLayer(st.layer)) st.layer.bringToFront();
        if (st.kind === 'tiles') st.tiles.forEach(function (t) { if (t.onMap) t.layer.bringToFront(); });
      });
      highlight.bringToFront();
    }, 0);
  }

  // ---------- geojson(1ファイル)----------
  function loadData(st) {
    if (st.promise) return st.promise;
    st.promise = fetch(st.cfg.file).then(function (r) {
      if (!r.ok) throw new Error(st.cfg.file + ' が読み込めません');
      return r.json();
    }).then(function (gj) {
      st.geojson = gj;
      st.layer = makeGeoJSON(st, gj);
      return st;
    }).catch(function (e) { console.error(e); st.error = true; setHint(st, '読み込み失敗: ' + e.message); return st; });
    return st.promise;
  }

  // ---------- tiles(分割データ)----------
  function loadIndex(st) {
    if (st.indexPromise) return st.indexPromise;
    st.indexPromise = fetch(st.cfg.index).then(function (r) {
      if (!r.ok) throw new Error(st.cfg.index + ' が読み込めません');
      return r.json();
    }).then(function (idx) { st.index = idx; st.base = dirOf(st.cfg.index); return st; })
      .catch(function (e) { console.error(e); setHint(st, '読み込み失敗: ' + e.message); return st; });
    return st.indexPromise;
  }
  function neededKeys(st, b, extra) {
    var c = st.index.cell, e = extra == null ? c * 0.5 : extra;
    var x0 = Math.floor((b.getWest() - e) / c), x1 = Math.floor((b.getEast() + e) / c);
    var y0 = Math.floor((b.getSouth() - e) / c), y1 = Math.floor((b.getNorth() + e) / c);
    var keys = [];
    if ((x1 - x0 + 1) * (y1 - y0 + 1) > 5000) return { keys: keys, tooMany: true };
    for (var x = x0; x <= x1; x++) for (var y = y0; y <= y1; y++) {
      var k = x + '_' + y; if (st.index.tiles[k]) keys.push(k);
    }
    return { keys: keys, tooMany: keys.length > (st.cfg.maxTiles || 80) };
  }
  function loadTile(st, key) {
    var t = st.tiles.get(key);
    if (t) { t.used = Date.now(); return t.promise; }
    var info = st.index.tiles[key];
    t = { key: key, onMap: false, used: Date.now(), features: null, layer: null };
    t.promise = fetchBytes(st.base + st.index.packs[info[0]], info[1], info[2]).then(function (u8) {
      t.features = parseBytes(u8);
      t.layer = makeGeoJSON(st, t.features);
      return t;
    }).catch(function (e) { console.error(e); st.tiles.delete(key); throw e; });
    st.tiles.set(key, t);
    return t.promise;
  }
  function removeTiles(st) {
    st.needed = {};
    st.tiles.forEach(function (t) { if (t.onMap) { map.removeLayer(t.layer); t.onMap = false; } });
  }
  function evictTiles(st) {
    if (st.tiles.size <= 150) return;
    var arr = [];
    st.tiles.forEach(function (t, k) { if (!t.onMap && !st.needed[k] && t.layer) arr.push(t); });
    arr.sort(function (a, b) { return a.used - b.used; });
    for (var i = 0; arr.length && st.tiles.size > 110 && i < arr.length; i++) st.tiles.delete(arr[i].key);
  }
  function updateTiles(st) {
    return loadIndex(st).then(function () {
      if (!st.index) return;
      if (!st.visible || !zoomOk(st)) {
        removeTiles(st);
        setHint(st, st.visible ? 'ズーム' + minZoomOf(st) + '以上で表示されます' : null);
        return;
      }
      var r = neededKeys(st, map.getBounds());
      if (r.tooMany) { removeTiles(st); setHint(st, '表示範囲が広すぎます。拡大してください'); return; }
      setHint(st, null);
      st.needed = {};
      r.keys.forEach(function (k) { st.needed[k] = true; });
      st.tiles.forEach(function (t, k) {
        if (!st.needed[k] && t.onMap) { map.removeLayer(t.layer); t.onMap = false; }
      });
      return Promise.all(r.keys.map(function (k) {
        return loadTile(st, k).then(function (t) {
          if (st.needed[k] && st.visible && !t.onMap) { t.layer.addTo(map); t.onMap = true; scheduleReorder(); }
        }, function () {});
      })).then(function () { evictTiles(st); updateLabels(); });
    });
  }

  // ---------- 共通の同期 ----------
  function sync(st) {
    if (st.kind === 'raster') {
      var want = st.visible && zoomOk(st);
      setHint(st, st.visible && !want ? 'ズーム' + minZoomOf(st) + '以上で表示されます' : null);
      if (want && !map.hasLayer(st.layer)) st.layer.addTo(map);
      if (!want && map.hasLayer(st.layer)) map.removeLayer(st.layer);
      return Promise.resolve();
    }
    if (st.kind === 'tiles') return updateTiles(st);
    var w = st.visible && zoomOk(st);
    setHint(st, st.visible && !w ? 'ズーム' + minZoomOf(st) + '以上で表示されます' : null);
    if (w) {
      return loadData(st).then(function () {
        if (st.layer && st.visible && zoomOk(st) && !map.hasLayer(st.layer)) { st.layer.addTo(map); scheduleReorder(); updateLabels(); }
      });
    }
    if (st.layer && map.hasLayer(st.layer)) map.removeLayer(st.layer);
    return Promise.resolve();
  }
  function syncAll() { return Promise.all(states.map(sync)); }

  function setOpacity(st, v) {
    st.opacity = v;
    if (st.kind === 'raster') { st.layer.setOpacity(v); return; }
    var fn = function (f) { return makeStyle(st.cfg, f.properties, v); };
    if (st.kind === 'geojson' && st.layer) st.layer.setStyle(fn);
    if (st.kind === 'tiles') st.tiles.forEach(function (t) { if (t.layer) t.layer.setStyle(fn); });
  }

  // ---------- ラベル(画面内・拡大時のみ。軽量化のため件数に上限)----------
  var MAX_LABELS = 400;
  function eachFeatureLayer(st, fn) {
    if (st.kind === 'geojson' && st.layer && map.hasLayer(st.layer)) st.layer.eachLayer(fn);
    else if (st.kind === 'tiles') st.tiles.forEach(function (t) { if (t.onMap) t.layer.eachLayer(fn); });
  }
  function updateLabels() {
    var z = map.getZoom(), b = map.getBounds(), count = 0;
    states.forEach(function (st) {
      var cfg = st.cfg;
      if (!cfg.labelField) return;
      var on = z >= (cfg.labelMinZoom || 18);
      eachFeatureLayer(st, function (l) {
        var show = false;
        if (on && count < MAX_LABELS) {
          var inView = l.getBounds ? b.intersects(l.getBounds()) : b.contains(l.getLatLng());
          var text = l.feature.properties && l.feature.properties[cfg.labelField];
          if (inView && !isEmpty(text)) {
            show = true; count++;
            if (!l.getTooltip()) {
              var span = document.createElement('span');
              span.textContent = String(text);   // 文字として扱う(HTMLとして解釈させない)
              l.bindTooltip(span, { permanent: true, direction: 'center', className: 'parcel-label', interactive: false });
            }
          }
        }
        if (!show && l.getTooltip()) l.unbindTooltip();
      });
    });
  }

  // ================= ポップアップ(config.json の popup 設定で組み立て) =================
  function valueMap(m) { return typeof m === 'string' ? (conf.valueMaps || {})[m] : m; }
  var pdfFiles = null;   // 公開サイトにあるPDFの一覧(manifest.json の pdfFiles)
  function popupSection(st, f) {
    return GIS.popupSectionHtml(st.cfg, f.properties || {}, conf.valueMaps, { files: pdfFiles });
  }

  var highlight = L.geoJSON(null, {
    style: { color: '#e03131', weight: 3, fillColor: '#ffe066', fillOpacity: 0.3, interactive: false },
    pointToLayer: function (f, ll) { return L.circleMarker(ll, { radius: 10, color: '#e03131', weight: 3, fillOpacity: 0.3, interactive: false }); },
    interactive: false
  }).addTo(map);
  var marker = null;

  function featuresOf(st) {
    if (st.kind === 'geojson') return (st.layer && map.hasLayer(st.layer) && st.geojson) ? st.geojson.features : [];
    if (st.kind === 'tiles') {
      var arr = [];
      st.tiles.forEach(function (t) { if (t.onMap && t.features) arr.push(t.features); });
      return arr;
    }
    return [];
  }
  function findHits(st, ll, max) {
    var hits = [];
    var lists = st.kind === 'geojson' ? [featuresOf(st)] : featuresOf(st);
    for (var i = 0; i < lists.length && hits.length < max; i++) {
      var list = lists[i];
      for (var j = 0; j < list.length && hits.length < max; j++) {
        if (hitTest(list[j], ll)) hits.push(list[j]);
      }
    }
    return hits;
  }
  // 指定位置の情報をまとめて表示(上にあるレイヤーから順に)
  function showInfoAt(ll) {
    var html = '', all = [], seen = {};
    for (var i = states.length - 1; i >= 0; i--) {
      var st = states[i], pc = st.cfg.popup || {};
      if (st.kind === 'raster' || pc.enabled === false || !st.visible) continue;
      findHits(st, ll, pc.maxFeatures || 1).forEach(function (f) {
        // 同じ項目・同じ値のセクションが重なる場合(地番一覧と地番図など)は1つだけ出す
        var sig = (pc.fields || []).map(function (x) { var k = typeof x === 'string' ? x : x.key; return k + '=' + ((f.properties || {})[k] != null ? (f.properties || {})[k] : ''); }).join('|');
        if (sig && seen[sig]) { all.push(f); return; }
        if (sig) seen[sig] = true;
        html += popupSection(st, f);
        if (st.cfg.popup && st.cfg.popup.highlight === false) return;
        all.push(f);
      });
    }
    highlight.clearLayers();
    if (!html) { map.closePopup(); return false; }
    if (all.length) { highlight.addData({ type: 'FeatureCollection', features: all }); highlight.bringToFront(); }
    L.popup({ maxWidth: 320, maxHeight: 320, className: 'gis-popup' }).setLatLng(ll).setContent(html).openOn(map);
    return true;
  }
  map.on('click', function (e) {
    $('search-results').hidden = true;
    if (measuring) { addMeasurePoint(e.latlng); return; }
    showInfoAt(e.latlng);
  });

  // ================= 計測(距離・面積、目安) =================
  var measuring = false, mPts = [], mLine = null, mPoly = null, mMarks = [];
  function fmtDist(m) { return m >= 1000 ? (m / 1000).toFixed(2) + ' km' : m.toFixed(1) + ' m'; }
  function fmtArea(a) { return a >= 10000 ? (a / 10000).toFixed(2) + ' ha' : a.toFixed(1) + ' ㎡'; }
  function measureText() {
    if (!mPts.length) return '地図をタップして点を追加';
    var d = 0;
    for (var i = 1; i < mPts.length; i++) d += mPts[i - 1].distanceTo(mPts[i]);
    var s = '距離 ' + fmtDist(d);
    if (mPts.length >= 3) {  // 面積は平面近似(目安)
      var lat0 = mPts[0].lat * Math.PI / 180, kx = 111320 * Math.cos(lat0), ky = 110540, a = 0;
      for (var j = 0; j < mPts.length; j++) {
        var p = mPts[j], q = mPts[(j + 1) % mPts.length];
        a += (p.lng * kx) * (q.lat * ky) - (q.lng * kx) * (p.lat * ky);
      }
      s += ' / 面積 ' + fmtArea(Math.abs(a) / 2);
    }
    return s + '(目安)';
  }
  function drawMeasure() {
    if (mLine) { map.removeLayer(mLine); mLine = null; }
    if (mPoly) { map.removeLayer(mPoly); mPoly = null; }
    mMarks.forEach(function (m) { map.removeLayer(m); }); mMarks = [];
    if (mPts.length >= 3) mPoly = L.polygon(mPts, { color: '#e8590c', weight: 2, fillOpacity: .12 }).addTo(map);
    if (mPts.length >= 2) mLine = L.polyline(mPts, { color: '#e8590c', weight: 3 }).addTo(map);
    mPts.forEach(function (p) { mMarks.push(L.circleMarker(p, { radius: 5, color: '#e8590c', fillColor: '#fff', fillOpacity: 1 }).addTo(map)); });
    $('measure-text').textContent = measureText();
  }
  function addMeasurePoint(ll) { mPts.push(ll); drawMeasure(); }
  function setMeasuring(on) {
    measuring = on;
    $('measure-bar').hidden = !on;
    $('btn-measure').classList.toggle('on', on);
    if (!on) { mPts = []; drawMeasure(); }
    else { map.closePopup(); $('measure-text').textContent = measureText(); }
  }
  $('btn-measure').addEventListener('click', function () { setMeasuring(!measuring); });
  // QRコードで共有(今のURLをそのまま符号化)
  $('btn-share').addEventListener('click', function () {
    updateHash();
    try {
      var qr = qrcode(0, 'M');
      qr.addData(location.href);
      qr.make();
      $('share-qr').innerHTML = qr.createSvgTag({ cellSize: 6, margin: 12, scalable: true });
    } catch (e) { $('share-qr').textContent = location.href; }
    $('share-url').value = location.href;
    $('share-copy').textContent = 'コピー';
    $('share-modal').hidden = false;
  });
  $('share-copy').addEventListener('click', function () {
    var inp = $('share-url');
    inp.select();
    var done = function () { $('share-copy').textContent = 'コピーしました'; };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(inp.value).then(done, function () { document.execCommand('copy'); done(); });
    else { document.execCommand('copy'); done(); }
  });
  $('share-close').addEventListener('click', function () { $('share-modal').hidden = true; });
  $('share-modal').addEventListener('click', function (e) { if (e.target === this) this.hidden = true; });
  $('measure-close').addEventListener('click', function () { setMeasuring(false); });
  $('measure-clear').addEventListener('click', function () { mPts = []; drawMeasure(); });
  map.on('popupclose', function () { highlight.clearLayers(); });

  // ================= ダウンロード =================
  function saveJSON(obj, filename) {
    var blob = new Blob([JSON.stringify(obj)], { type: 'application/geo+json' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = filename;
    document.body.appendChild(a); a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  }
  function dlBase(st) { return (st.cfg.download && st.cfg.download.filename) || GIS.safeName(String(st.cfg.id).split('/').pop()) || 'layer'; }
  function downloadWhole(st) {
    loadData(st).then(function () {
      if (!st.geojson) return;
      saveJSON(st.geojson, dlBase(st) + '.geojson');
    });
  }
  function downloadView(st) {
    if (!zoomOk(st)) { alert('ズーム' + minZoomOf(st) + '以上に拡大してから実行してください。'); return; }
    loadIndex(st).then(function () {
      var b = map.getBounds();
      var r = neededKeys(st, b, 0);
      if (r.tooMany) { alert('表示範囲が広すぎます。拡大してから実行してください。'); return; }
      Promise.all(r.keys.map(function (k) { return loadTile(st, k); })).then(function (ts) {
        var out = [];
        ts.forEach(function (t) {
          t.features.forEach(function (f) {
            var bb = fbox(f);
            if (bb[2] >= b.getWest() && bb[0] <= b.getEast() && bb[3] >= b.getSouth() && bb[1] <= b.getNorth()) out.push(f);
          });
        });
        if (!out.length) { alert('表示範囲にデータがありません。'); return; }
        saveJSON({ type: 'FeatureCollection', name: dlBase(st), features: out }, dlBase(st) + '_view.geojson');
      }).catch(function () { alert('データの取得に失敗しました。'); });
    });
  }

  // ================= パネルUI(カテゴリ階層つき) =================
  var stById = {};
  var groupBoxes = [];
  var treeRoot = null;

  function descendants(node) {
    var out = [];
    node.items.forEach(function (it) {
      if (it.kind === 'layer') out.push(stById[it.cfg.id]); else out = out.concat(descendants(it.node));
    });
    return out;
  }
  function refreshGroups() {
    groupBoxes.forEach(function (g) {
      var ds = descendants(g.node);
      var on = ds.filter(function (s) { return s.visible; }).length;
      g.cb.checked = ds.length > 0 && on === ds.length;
      g.cb.indeterminate = on > 0 && on < ds.length;
    });
  }
  // 表示/非表示の切り替え(まとめて表示のカテゴリに入っているレイヤーは、カテゴリ全体を切り替える)
  function setVisible(st, v, noSync) {
    var list = st.group ? st.group.members : [st];
    list.forEach(function (s) {
      s.visible = v;
      if (s.checkbox) s.checkbox.checked = v;
      if (!noSync) sync(s);
    });
  }
  function afterVisibilityChange() { refreshGroups(); updateHash(); }
  // 共有URL: #map=ズーム/緯度/経度&layers=表示中レイヤーID,… をURLに残す
  var hashReady = false;
  function updateHash() {
    if (!hashReady || printOn) return;
    var c = map.getCenter();
    var ids = states.filter(function (s) { return s.visible; }).map(function (s) { return s.cfg.id; });
    var h = '#map=' + map.getZoom() + '/' + c.lat.toFixed(6) + '/' + c.lng.toFixed(6) +
      '&layers=' + ids.map(encodeURIComponent).join(',');
    try { history.replaceState(null, '', h); } catch (e) {}
  }
  function parseHash() {
    var out = {};
    try {
      (location.hash || '').slice(1).split('&').forEach(function (kv) {
        var i = kv.indexOf('='); if (i < 0) return;
        out[kv.slice(0, i)] = kv.slice(i + 1);
      });
      if (out.map) {
        var p = out.map.split('/').map(Number);
        if (p.length === 3 && p.every(isFinite) && p[0] >= 0 && p[0] <= 22 && Math.abs(p[1]) <= 85 && Math.abs(p[2]) <= 180) out.view = { zoom: p[0], lat: p[1], lng: p[2] };
      }
      if (out.layers != null) out.layerIds = out.layers.split(',').filter(Boolean).map(function (s) { try { return decodeURIComponent(s); } catch (e) { return s; } });
    } catch (e) {}
    return out;
  }

  function legendItemsOf(cfg) {
    var items = cfg.legend;
    if ((!items || !items.length) && cfg.styleBy && cfg.styleBy.colors && cfg.styleBy.legend !== false) {
      var lb = cfg.styleBy.labels || {};
      items = Object.keys(cfg.styleBy.colors).map(function (k) { return { label: lb[k] != null ? lb[k] : k, color: cfg.styleBy.colors[k] }; });
    }
    return items || [];
  }
  function legendHtml(items) {
    if (!items.length) return '';
    return '<ul class="legend">' + items.map(function (l) {
      return '<li><span class="swatch" style="background:' + esc(l.color) + ';border-color:' + esc(l.color) + '"></span>' + esc(l.label) + '</li>';
    }).join('') + '</ul>';
  }
  // ダウンロードボタン(label を付けると「⬇ 名前: …」のように表示)
  function dlButtons(st, label) {
    var dl = st.cfg.download || {};
    if (dl.enabled !== true || st.kind === 'raster') return [];
    var pre = label ? label + ' ' : '';
    var out = [];
    function btn(text, fn) { var b = document.createElement('button'); b.type = 'button'; b.className = 'dl-btn'; b.textContent = '⬇ ' + pre + text; b.addEventListener('click', fn); out.push(b); }
    function link(text, href, dlAttr) {
      var a = document.createElement('a'); a.className = 'dl-btn'; a.href = href; a.textContent = '⬇ ' + pre + text;
      if (dlAttr) a.setAttribute('download', ''); else { a.target = '_blank'; a.rel = 'noopener'; }
      out.push(a);
    }
    if (st.kind === 'tiles') {
      btn('表示範囲をGeoJSON保存', function () { downloadView(st); });
      if (dl.fullUrl) link('全体をダウンロード', dl.fullUrl, false);
    } else if (dl.fullUrl) link('GeoJSONダウンロード', dl.fullUrl, true);
    else btn('GeoJSONダウンロード', function () { downloadWhole(st); });
    return out;
  }
  function appendRow(item, cls, els) {
    if (!els.length) return;
    var row = document.createElement('div'); row.className = cls;
    els.forEach(function (e) { row.appendChild(e); });
    item.appendChild(row);
  }

  function makeLayerItem(st) {
    var cfg = st.cfg;
    var item = document.createElement('div');
    item.className = 'layer-item';
    var color = (cfg.style && (cfg.style.fillColor || cfg.style.color)) || '#999';
    var upd = (cfg.updatedLabel && conf.showUpdated !== false) ? '<div class="upd">データ時点: ' + esc(cfg.updatedLabel) + '</div>' : '';
    if (cfg.source) upd += '<div class="upd">出典: ' + esc(cfg.source) + '</div>';
    if (cfg.description) upd += '<div class="upd group-desc">' + esc(cfg.description) + '</div>';
    item.innerHTML =
      '<label><input type="checkbox"' + (st.visible ? ' checked' : '') + '>' +
      '<span class="swatch" style="border-color:' + esc(color) + ';background:' + esc((cfg.style && cfg.style.fillColor) || 'transparent') + '"></span>' +
      '<span>' + esc(cfg.name) + '</span></label>' + upd +
      '<input type="range" min="0.1" max="1" step="0.1" value="' + st.opacity + '" aria-label="透明度">' +
      '<div class="hint" hidden></div>' + legendHtml(legendItemsOf(cfg));
    var cb = item.querySelector('input[type=checkbox]');
    var rg = item.querySelector('input[type=range]');
    st.hint = item.querySelector('.hint');
    st.checkbox = cb;
    rg.hidden = !st.visible;
    cb.addEventListener('change', function () { rg.hidden = !cb.checked; setVisible(st, cb.checked); afterVisibilityChange(); if (cb.checked) notesOnSelect([st]); });
    rg.addEventListener('input', function () { setOpacity(st, parseFloat(rg.value)); });
    appendRow(item, 'dl-row', dlButtons(st));
    return item;
  }

  // まとめて表示するカテゴリ: 中のレイヤーを1つの項目として扱う(個別には選べない)
  function makeGroupItem(n, members) {
    var g = { node: n, members: members, hintEl: null };
    members.forEach(function (s) { s.group = g; s.checkbox = null; });
    var item = document.createElement('div');
    item.className = 'layer-item group-item';
    var label = document.createElement('label');
    var cb = document.createElement('input'); cb.type = 'checkbox';
    var ico = document.createElement('span'); ico.className = 'group-ico'; ico.textContent = '▤';
    var nm = document.createElement('span'); nm.textContent = n.title;
    label.appendChild(cb); label.appendChild(ico); label.appendChild(nm);
    item.appendChild(label);
    if (n.description) { var d = document.createElement('div'); d.className = 'upd group-desc'; d.textContent = n.description; item.appendChild(d); }
    // データ更新日・出典(中のレイヤーをまとめて)
    var upds = [], srcs = [];
    members.forEach(function (s) {
      var u = s.cfg.updatedLabel && conf.showUpdated !== false ? String(s.cfg.updatedLabel) : '';
      if (u && upds.indexOf(u) < 0) upds.push(u);
      if (s.cfg.source && srcs.indexOf(s.cfg.source) < 0) srcs.push(String(s.cfg.source));
    });
    [['データ時点: ', upds], ['出典: ', srcs]].forEach(function (p) {
      if (!p[1].length) return;
      var e = document.createElement('div'); e.className = 'upd'; e.textContent = p[0] + p[1].join('、'); item.appendChild(e);
    });
    var rg = document.createElement('input'); rg.type = 'range'; rg.min = '0.1'; rg.max = '1'; rg.step = '0.1'; rg.value = '1'; rg.setAttribute('aria-label', '透明度');
    rg.addEventListener('input', function () { members.forEach(function (s) { setOpacity(s, parseFloat(rg.value)); }); });
    item.appendChild(rg);
    var hint = document.createElement('div'); hint.className = 'hint'; hint.hidden = true;
    item.appendChild(hint);
    g.hintEl = hint;
    // 凡例: 色分けのあるレイヤーはその凡例、ないレイヤーは「色 + レイヤー名」
    var items = [];
    members.forEach(function (s) {
      var li = legendItemsOf(s.cfg);
      if (li.length) { items = items.concat(li); return; }
      var stl = s.cfg.style || {};
      if (stl.invisible) return;
      items.push({ label: s.cfg.name, color: GIS.safeColor(stl.fillColor || stl.color) || '#999999' });
    });
    if (items.length) item.insertAdjacentHTML('beforeend', legendHtml(items));
    var dls = [];
    members.forEach(function (s) { dls = dls.concat(dlButtons(s, members.length > 1 ? s.cfg.name : '')); });
    appendRow(item, 'dl-row', dls);
    rg.hidden = !members[0].visible;
    cb.addEventListener('change', function () { rg.hidden = !cb.checked; setVisible(members[0], cb.checked); afterVisibilityChange(); if (cb.checked) notesOnSelect(members); });
    groupBoxes.push({ cb: cb, node: n });
    return item;
  }

  function renderNode(node, box) {
    node.items.forEach(function (it) {
      if (it.kind === 'layer') { box.appendChild(makeLayerItem(stById[it.cfg.id])); return; }
      var n = it.node;
      var members = descendants(n);
      if (!members.length) return; // 中身が空のカテゴリは出さない
      if (n.mode === 'group') { box.appendChild(makeGroupItem(n, members)); return; }
      var wrap = document.createElement('div'); wrap.className = 'cat';
      var head = document.createElement('div'); head.className = 'cat-head';
      var arrow = document.createElement('button'); arrow.type = 'button'; arrow.className = 'cat-arrow'; arrow.setAttribute('aria-label', '開閉');
      var cb = document.createElement('input'); cb.type = 'checkbox'; cb.setAttribute('aria-label', n.title + ' をまとめて表示');
      var title = document.createElement('span'); title.className = 'cat-title'; title.textContent = n.title;
      head.appendChild(arrow); head.appendChild(cb); head.appendChild(title);
      var body = document.createElement('div'); body.className = 'cat-body';
      function setOpen(o) { body.hidden = !o; arrow.textContent = o ? '▾' : '▸'; }
      setOpen(n.open);
      arrow.addEventListener('click', function () { setOpen(body.hidden); });
      title.addEventListener('click', function () { setOpen(body.hidden); });
      cb.addEventListener('change', function () {
        var ds = descendants(n);
        ds.forEach(function (s) { setVisible(s, cb.checked); });
        afterVisibilityChange();
        if (cb.checked) notesOnSelect(ds);
      });
      groupBoxes.push({ cb: cb, node: n });
      wrap.appendChild(head); wrap.appendChild(body);
      box.appendChild(wrap);
      renderNode(n, body);
    });
  }

  function buildPanel() {
    var baseBox = $('base-list');
    var saved = null;
    try { saved = localStorage.getItem('gis_base'); } catch (e) {}
    var startBase = bases.some(function (b) { return b.id === saved; }) ? saved : 'std';
    bases.forEach(function (b) {
      var label = document.createElement('label');
      label.innerHTML = '<input type="radio" name="base" value="' + b.id + '"' + (b.id === startBase ? ' checked' : '') + '> ' + esc(b.name);
      label.firstChild.addEventListener('change', function () { setBase(b.id); });
      baseBox.appendChild(label);
    });
    setBase(startBase);
    renderNode(treeRoot, $('layer-list'));
    refreshGroups();
  }

  // ================= 注意事項(利用規約ページのタブと連動) =================
  var noteTabs = [];        // 公開中のタブ(利用規約・注意事項)
  var docVars = {};
  var skipNotes = {};       // 「このタブを閉じるまで表示しない」にした注意事項(sessionStorage が使えないときの記録)
  function notesOf(list) {
    var ids = list.filter(Boolean).map(function (s) { return s.cfg.id; });
    return GIS.notesForLayers(noteTabs, ids);
  }
  function activeNotes() { return notesOf(states.filter(function (s) { return s.visible; })); }
  function isSkipped(id) { if (skipNotes[id]) return true; try { return sessionStorage.getItem('gis_note_skip_' + id) === '1'; } catch (e) { return false; } }
  function setSkipped(id) { skipNotes[id] = true; try { sessionStorage.setItem('gis_note_skip_' + id, '1'); } catch (e) {} }

  // 利用者がレイヤーを選んで表示したときだけ、そのレイヤーの注意事項を画面中央に表示する
  // (最初から表示されているレイヤーや、検索で自動的に表示されたレイヤーでは表示しない)
  function notesOnSelect(list) {
    if (printOn) return;
    var ns = notesOf(list).filter(function (t) { return !isSkipped(t.id); });
    if (ns.length) openNotes(ns[0].id, ns);
  }

  // 注意事項のウィンドウ(地図の上に表示。関係する注意事項が複数あるときはタブで切り替え)
  var lastFocus = null;
  // opts.plain: 案内帯のポップアップなど、注意事項ではない文章を出すとき(「表示しない」・利用規約へのリンクを出さない)
  function openNotes(id, list, opts) {
    opts = opts || {};
    if (!list || !list.length) list = noteTabs.filter(function (t) { return t.id === id; });
    $('nm-skip').parentNode.hidden = !!opts.plain;
    $('nm-open').hidden = !!opts.plain;
    document.querySelector('#note-modal .nm-icon').textContent = opts.plain ? 'ℹ' : '⚠';
    $('nm-ok').textContent = opts.plain ? '閉じる' : '確認しました';
    var tabsBox = $('nm-tabs');
    tabsBox.innerHTML = '';
    function show(t) {
      $('nm-title').textContent = t.title;
      var names = t.layers.map(function (lid) { return stById[lid] ? stById[lid].cfg.name : null; }).filter(Boolean);
      $('nm-layers').textContent = names.length ? '対象: ' + names.join('、') : '';
      $('nm-layers').hidden = !names.length;
      $('nm-body').innerHTML = GIS.renderDoc(t.body, GIS.docVars(conf, t)) + (opts.plain ? '' : GIS.noteContactHtml(t));
      $('nm-body').scrollTop = 0;
      $('nm-open').href = 'terms.html#' + encodeURIComponent(t.id);
      Array.prototype.forEach.call(tabsBox.children, function (b) { b.setAttribute('aria-selected', b.getAttribute('data-id') === t.id ? 'true' : 'false'); });
    }
    if (list.length > 1) {
      list.forEach(function (t) {
        var b = document.createElement('button');
        b.type = 'button'; b.setAttribute('role', 'tab'); b.setAttribute('data-id', t.id); b.textContent = t.title;
        b.addEventListener('click', function () { show(t); });
        tabsBox.appendChild(b);
      });
    }
    tabsBox.hidden = list.length < 2;
    var cur = list.filter(function (t) { return t.id === id; })[0] || list[0];
    if (!cur) return;
    lastFocus = document.activeElement;
    shownList = list;
    $('nm-skip').checked = false;
    $('note-modal').hidden = false;
    show(cur);
    $('nm-ok').focus();
  }
  var shownList = [];
  function closeNotes() {
    if ($('nm-skip').checked) shownList.forEach(function (t) { setSkipped(t.id); });
    $('note-modal').hidden = true;
    if (lastFocus && lastFocus.focus) try { lastFocus.focus(); } catch (e) {}
  }
  $('nm-close').addEventListener('click', closeNotes);
  $('nm-ok').addEventListener('click', closeNotes);
  $('note-modal').addEventListener('click', function (e) { if (e.target === $('note-modal')) closeNotes(); });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && !$('note-modal').hidden) closeNotes(); });

  function setPanel(open) { $('panel').hidden = !open; $('panel-backdrop').hidden = !open; }
  $('btn-layers').addEventListener('click', function () { setPanel($('panel').hidden); });
  $('panel-close').addEventListener('click', function () { setPanel(false); });
  $('panel-backdrop').addEventListener('click', function () { setPanel(false); });
  // 初回だけ使い方ガイドを表示する
  try {
    if (!localStorage.getItem('gis_guide_done')) {
      $('guide').hidden = false;
      $('guide-close').addEventListener('click', function () {
        $('guide').hidden = true;
        try { localStorage.setItem('gis_guide_done', '1'); } catch (e) {}
      });
    }
  } catch (e) {}

  // ================= 現在地 =================
  var locMarker = null;
  $('btn-locate').addEventListener('click', function () { map.locate({ setView: true, maxZoom: 18 }); });
  map.on('locationfound', function (e) {
    if (locMarker) map.removeLayer(locMarker);
    locMarker = L.circleMarker(e.latlng, { radius: 8, color: '#fff', weight: 3, fillColor: '#1c7ed6', fillOpacity: 1, interactive: false }).addTo(map);
  });
  map.on('locationerror', function () { alert('現在地を取得できませんでした。ブラウザの位置情報許可を確認してください。'); });

  // ================= 検索 =================
  var resultsEl = $('search-results');
  function showMessage(text) { resultsEl.innerHTML = '<li class="msg">' + esc(text) + '</li>'; resultsEl.hidden = false; }

  // ---- 分割検索データ(大字ごと)----
  function shardStates() { return states.filter(function (s) { return s.cfg.search && s.cfg.search.index; }); }
  function loadSearchIndex(st) {
    if (st.searchIndexPromise) return st.searchIndexPromise;
    st.searchIndexPromise = fetch(st.cfg.search.index).then(function (r) {
      if (!r.ok) throw new Error(st.cfg.search.index + ' が読み込めません');
      return r.json();
    })
      .then(function (idx) { if (!idx || !idx.shards) throw new Error('検索データの形式が不正です'); st.searchIndex = idx; st.searchBase = dirOf(st.cfg.search.index); st.shardCache = {}; return st; })
      .catch(function (e) { console.error(e); return st; });
    return st.searchIndexPromise;
  }
  function loadShard(st, code) {
    if (st.shardCache[code]) return st.shardCache[code].promise;
    var info = st.searchIndex.shards[code];
    var entry = {};
    entry.promise = fetchBytes(st.searchBase + st.searchIndex.packs[info[0]], info[1], info[2]).then(function (u8) {
      entry.rows = parseBytes(u8);
      entry.norm = entry.rows.map(function (r) { return normalize(r[0]); });
      return entry;
    });
    st.shardCache[code] = entry;
    return entry.promise;
  }
  function groupName(st, code) {
    var m = valueMap(st.cfg.search.groupMap);
    return (m && m[code]) ? m[code] : '大字コード' + code;
  }
  function hasGroupName(st, code) {
    var m = valueMap(st.cfg.search.groupMap);
    return !!(m && m[code]);
  }
  // 検索欄の案内(「大字名 地番」で絞り込めること)を表示する。例の大字名は、対応表に登録された名称から選ぶ
  var searchExample = '今市 1117-18';
  function exampleText() { return searchExample; }
  function setupSearchHint() {
    var ss = shardStates();
    if (!ss.length) return Promise.resolve();
    var st = ss[0];
    return loadSearchIndex(st).then(function () {
      if (!st.searchIndex) return;
      var names = Object.keys(st.searchIndex.shards).filter(function (c) { return hasGroupName(st, c); })
        .map(function (c) { return groupName(st, c); }).sort(function (a, b) { return a.localeCompare(b, 'ja'); });
      // 例: 管理画面の「検索欄の例」があればそれを使い、なければ対応表の最初の大字名で作る
      var custom = String(conf.searchExample || '').trim();
      searchExample = custom || ((names.length ? names[0] : '大字名') + ' 1117-18');
      $('search-input').setAttribute('placeholder', '地番を検索(例: ' + searchExample + ')');
      var hint = $('search-hint');
      hint.innerHTML = '地番や住所で検索できます。<b>地番と住所は違う番号</b>です(住所の番号で地番は探せません)。<br><b>大字名と地番をスペースで区切る</b>と、大字を絞り込めます。例: <b>' + esc(searchExample) + '</b>';
      hint.hidden = false;
      syncSearchBox();
    });
  }

  function displayText(st, hit) {
    var tpl = (st.cfg.search && st.cfg.search.display) || '{label}';
    var props = hit.f ? hit.f.properties : { label: hit.label, group: hit.group };
    return tpl.replace(/\{([^}]+)\}/g, function (m, k) { return props && props[k] != null ? props[k] : ''; });
  }

  var searchSeq = 0;
  function doSearch(query) {
    var seq = ++searchSeq;
    var raw = query.normalize('NFKC').trim();
    var mParcel = raw.match(/^([^\d\s]+?)\s*([\d][\d\-]*)$/);  // 「今市1117-18」形式
    if (mParcel && !/(丁目|番地|号)$/.test(mParcel[1])) raw = mParcel[1] + ' ' + mParcel[2];
    var terms = raw.split(/\s+/).map(normalize).filter(Boolean);
    if (!terms.length) { resultsEl.hidden = true; return; }
    var targets = states.filter(function (st) { return st.cfg.search && (st.cfg.search.index || st.cfg.search.fields); });
    if (!targets.length) { showMessage('検索対象のレイヤーが設定されていません'); return; }
    showMessage('検索中…');
    var joined = terms.join('');
    var jobs = targets.map(function (st) {
      var sc = st.cfg.search;
      if (sc.index) { // 分割検索データ
        return loadSearchIndex(st).then(function () {
          if (!st.searchIndex) return [];
          var codes = Object.keys(st.searchIndex.shards);
          var lt = terms;                                  // 地番として探す語
          // 「大字名 地番」: 数字とハイフン以外を含む語を、大字名として扱い、その大字だけに絞る
          var gt = terms.filter(function (t) { return /[^0-9\-]/.test(t); });
          if (gt.length) {
            var matched = codes.filter(function (c) {
              var nm = normalize(groupName(st, c));
              return gt.every(function (t) { return nm.indexOf(t) >= 0; });
            });
            if (matched.length) { codes = matched; lt = terms.filter(function (t) { return gt.indexOf(t) < 0; }); }
          }
          var ltJoin = lt.join('');
          return Promise.all(codes.map(function (c) { return loadShard(st, c).then(function (e) { return { c: c, e: e }; }); }))
            .then(function (list) {
              var hits = [];
              list.forEach(function (it) {
                var gname = groupName(st, it.c);
                for (var i = 0; i < it.e.norm.length && hits.length < 3000; i++) {
                  var n = it.e.norm[i], ok = true;
                  for (var t = 0; t < lt.length; t++) if (n.indexOf(lt[t]) < 0) { ok = false; break; }
                  if (ok) {
                    var r = it.e.rows[i];
                    hits.push({ st: st, label: r[0], lon: r[1], lat: r[2], group: gname, code: it.c, key: n,
                      exact: n === ltJoin, rank: n === ltJoin ? 0 : (ltJoin && n.indexOf(ltJoin) === 0 ? 1 : 2) });
                  }
                }
              });
              return hits;
            });
        });
      }
      return loadData(st).then(function () { // 通常のgeojson内検索
        if (!st.geojson) return [];
        if (!st.index2) {
          st.index2 = st.geojson.features.map(function (f) {
            return normalize(sc.fields.map(function (k) { return f.properties && f.properties[k]; }).join(''));
          });
        }
        var hits = [];
        for (var i = 0; i < st.index2.length && hits.length < 500; i++) {
          var ok = true;
          for (var t = 0; t < terms.length; t++) if (st.index2[i].indexOf(terms[t]) < 0) { ok = false; break; }
          if (ok) hits.push({ st: st, f: st.geojson.features[i], exact: st.index2[i] === joined });
        }
        return hits;
      });
    });
    // 住所検索(国土地理院のAPI)。地番らしい入力(数字・ハイフン中心、「大字名 地番」)は送らない
    var qn = query.normalize('NFKC').trim();
    var parcelLike = /^[\d\-\s]+$/.test(qn) || /^\S+\s+[\d\-]+$/.test(qn);
    var addrJob = parcelLike ? Promise.resolve([]) : fetch('https://msearch.gsi.go.jp/address-search/AddressSearch?q=' + encodeURIComponent(query))
      .then(function (r) { return r.ok ? r.json() : []; })
      .then(function (list) {
        var ctr = map.getCenter();
        return (Array.isArray(list) ? list : []).map(function (x) {
          var c = (x.geometry && x.geometry.coordinates) || [];
          return { address: true, title: String((x.properties && x.properties.title) || ''), lon: c[0], lat: c[1], rank: 9,
            dist: Math.abs(c[1] - ctr.lat) + Math.abs(c[0] - ctr.lng) };
        }).filter(function (h) { return isFinite(h.lon) && isFinite(h.lat) && h.title && h.dist < 1.0; })  // 表示範囲の近くだけ(全国の同名住所を出さない)
          .sort(function (a, b) { return a.dist - b.dist; }).slice(0, 5);
      }).catch(function () { return []; });
    Promise.all(jobs.concat([addrJob])).then(function (lists) {
      if (seq !== searchSeq) return;  // 古い検索結果は捨てる
      var hits = [].concat.apply([], lists);
      if (!hits.length) {
        showMessage('該当するものが見つかりません。' + (shardStates().length ? '大字名と地番はスペースで区切って入力してください(例: ' + exampleText() + ')' : ''));
        return;
      }
      var coll = new Intl.Collator('ja', { numeric: true });
      hits.sort(function (a, b) {   // 完全一致 → 前方一致 → 部分一致。同じ順位は、大字名順 → 地番順
        var ra = a.rank != null ? a.rank : (a.exact ? 0 : 2), rb = b.rank != null ? b.rank : (b.exact ? 0 : 2);
        if (ra !== rb) return ra - rb;
        if (a.group !== b.group) return coll.compare(String(a.group || ''), String(b.group || ''));
        return coll.compare(String(a.key || ''), String(b.key || ''));
      });
      resultsEl.innerHTML = '';
      var parcelHits = hits.filter(function (h) { return !h.address; });
      var addrHits = hits.filter(function (h) { return h.address; });
      parcelHits.slice(0, addrHits.length ? 25 : 30).concat(addrHits).forEach(function (h) {
        var li = document.createElement('li');
        if (h.address) li.innerHTML = esc(h.title) + '<small>住所</small>';
        else if (h.group != null) li.innerHTML = '<span class="hit-group">' + esc(h.group) + '</span>' + esc(h.label) + '<small>' + esc(h.st.cfg.name) + '</small>';   // 大字名は必ず表示
        else li.innerHTML = esc(displayText(h.st, h)) + '<small>' + esc(h.st.cfg.name) + '</small>';
        li.addEventListener('click', function () { goTo(h); });
        resultsEl.appendChild(li);
      });
      if (hits.length > 30) {
        var more = document.createElement('li'); more.className = 'msg';
        more.textContent = (hits.length >= 3000 ? '3000件以上' : hits.length + '件') + '該当しました。' + (shardStates().length ? '「大字名 地番」のように、大字名を付けて絞り込んでください(例: ' + exampleText() + ')。' : '条件を追加して絞り込んでください。');
        resultsEl.appendChild(more);
      }
      resultsEl.hidden = false;
    }).catch(function (e) { console.error(e); showMessage('検索に失敗しました'); });
  }

  function goTo(h) {
    resultsEl.hidden = true;
    $('search-hint').hidden = true;  // 選んだら案内は消して地図を見やすくする
    var sc = h.address ? {} : (h.st.cfg.search || {});
    // 関連レイヤーを自動でONにする
    var ids = h.address ? [] : [h.st.cfg.id].concat(sc.showLayers || []);
    states.forEach(function (s) {
      if (ids.indexOf(s.cfg.id) >= 0 && !s.visible) setVisible(s, true, true);
    });
    afterVisibilityChange();
    var ll, zoom = sc.zoom || 19;
    if (h.f) {
      var b = L.geoJSON(h.f).getBounds();
      ll = b.getCenter();
      if (b.getSouthWest().equals(b.getNorthEast())) map.setView(ll, zoom, { animate: false });
      else map.fitBounds(b, { maxZoom: zoom, padding: [60, 60], animate: false });
    } else {
      ll = L.latLng(h.lat, h.lon);
      map.setView(ll, zoom, { animate: false });
    }
    if (marker) map.removeLayer(marker);
    marker = L.circleMarker(ll, { radius: 7, color: '#e03131', weight: 3, fillOpacity: 0.2, interactive: false }).addTo(map);
    syncAll().then(function () { showInfoAt(ll); });
  }

  $('search-form').addEventListener('submit', function (e) {
    e.preventDefault();
    var sel = resultsEl.querySelector('li.sel');
    if (sel && !resultsEl.hidden) { sel.click(); return; }  // キーボードで選んだ候補を優先
    doSearch($('search-input').value); $('search-input').blur();
  });
  // 検索候補を上下キーで選べるようにする
  $('search-input').addEventListener('keydown', function (e) {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    var items = Array.prototype.filter.call(resultsEl.children, function (li) { return !li.classList.contains('msg'); });
    if (!items.length || resultsEl.hidden) return;
    e.preventDefault();
    var cur = items.indexOf(resultsEl.querySelector('li.sel'));
    var next = e.key === 'ArrowDown' ? Math.min(cur + 1, items.length - 1) : Math.max(cur - 1, 0);
    items.forEach(function (li) { li.classList.remove('sel'); });
    items[next].classList.add('sel');
    items[next].scrollIntoView({ block: 'nearest' });
  });
  $('search-input').addEventListener('input', function () {
    if (!this.value) { resultsEl.hidden = true; if (marker) { map.removeLayer(marker); marker = null; } }
  });

  // ================= ステータス表示 =================
  var statusEl = $('status');
  function showStatus(ll) {
    statusEl.textContent = 'Z' + map.getZoom() + '  ' + ll.lat.toFixed(6) + ', ' + ll.lng.toFixed(6);
  }
  map.on('mousemove', function (e) { showStatus(e.latlng); });
  map.on('move', function () { showStatus(map.getCenter()); });

  var moveTimer = null;
  map.on('moveend zoomend', function () {
    clearTimeout(moveTimer);
    moveTimer = setTimeout(function () { syncAll(); updateLabels(); updateHash(); if (printOn) updatePrintInfo(); }, 200);
  });


  // ================= 案内帯の高さ(下の部品が重ならないように) =================
  function syncNotice() {
    var n = $('notice');
    var hh = (n && !n.hidden) ? (n.offsetHeight || 0) : 0;
    document.documentElement.style.setProperty('--notice-h', hh + 'px');
  }
  window.addEventListener('resize', syncNotice);

  // ================= 2つ目の案内(画面下の帯の上段) =================
  // config.notice2 = { enabled, text, link: { type: 'none'|'url'|'popup', text, url, title, body } }
  function setupNotice2(n2) {
    var box = $('notice2'), lk = n2.link || {}, a = $('notice2-link');
    var text = String(n2.text || '').trim();
    if (n2.until && String(n2.until) < new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10)) { box.hidden = true; return; }  // 掲載期限(日本時間)を過ぎたら自動で消す
    if (n2.enabled !== true || !text) { box.hidden = true; return; }
    $('notice2-text').textContent = text;
    var label = String(lk.text || '').trim() || (lk.type === 'url' ? '▶ 詳しくはこちら' : '▶ 詳しく見る');
    a.hidden = true;
    if (lk.type === 'url') {
      var u = GIS.safeUrl(lk.url);
      if (u) { a.href = u; a.target = '_blank'; a.rel = 'noopener'; a.textContent = label; a.hidden = false; }
    } else if (lk.type === 'popup' && String(lk.body || '').trim()) {
      a.href = '#'; a.removeAttribute('target'); a.textContent = label; a.hidden = false;
      a.addEventListener('click', function (e) {
        e.preventDefault();
        openNotes('notice2', [{ id: 'notice2', title: String(lk.title || '').trim() || text.slice(0, 30), body: String(lk.body), layers: [], builtin: false }], { plain: true });
      });
    }
    box.hidden = false;
  }

  // ================= 拡大縮小ボタンの位置(検索欄・検索の案内と重ならないように) =================
  // 検索結果の一覧は地図の上に重ねて出すため、高さに含めない
  function syncSearchBox() {
    var box = $('search-box');
    if (!box) return;
    if (box.hidden) { document.documentElement.style.setProperty('--search-h', '4px'); return; }   // 検索を使わないときは、拡大縮小ボタンを上に詰める
    var bottom = $('search-form').getBoundingClientRect().bottom;
    var hint = $('search-hint');
    if (hint && !hint.hidden) bottom = Math.max(bottom, hint.getBoundingClientRect().bottom);
    document.documentElement.style.setProperty('--search-h', Math.ceil(bottom) + 'px');
  }
  window.addEventListener('resize', syncSearchBox);
  if (typeof ResizeObserver !== 'undefined') {
    try { var sro = new ResizeObserver(syncSearchBox); sro.observe($('search-form')); sro.observe($('search-hint')); } catch (e) {}
  }
  syncSearchBox();
  if (typeof ResizeObserver !== 'undefined' && $('notice')) { try { new ResizeObserver(syncNotice).observe($('notice')); } catch (e) {} }

  // ================= 印刷(プレビュー → 印刷) =================
  var PAPER = { A4: [210, 297], A3: [297, 420] };   // mm(縦向き)
  var PMARGIN = 8;                                   // 余白(mm)
  var printOn = false, autoPrint = false;
  var pageStyle = document.createElement('style');
  document.head.appendChild(pageStyle);
  function mm2px(mm) { return mm * 96 / 25.4; }

  function isShown(st) {
    if (!st.visible) return false;
    if (st.kind === 'raster') return map.hasLayer(st.layer);
    if (st.kind === 'geojson') return !!(st.layer && map.hasLayer(st.layer));
    var any = false;
    st.tiles.forEach(function (t) { if (t.onMap) any = true; });
    return any;
  }
  function swatchEl(kind, color, fill) {
    var sw = document.createElement('span');
    sw.className = 'pf-sw' + (kind === 'line' ? ' line' : kind === 'point' ? ' point' : '');
    var c = GIS.safeColor(color) || '#666666', f = GIS.safeColor(fill) || '';
    if (kind === 'line') sw.style.borderTopColor = c; else { sw.style.borderColor = c; sw.style.background = f || c; }
    return sw;
  }
  function legendFor(st) {
    var cfg = st.cfg;
    var subs = cfg.legend;
    if ((!subs || !subs.length) && cfg.styleBy && cfg.styleBy.colors && cfg.styleBy.legend !== false) {
      var lb = cfg.styleBy.labels || {};
      subs = Object.keys(cfg.styleBy.colors).map(function (k) { return { label: lb[k] != null ? lb[k] : k, color: cfg.styleBy.colors[k] }; });
    }
    return subs || [];
  }
  function buildPrintLegend() {
    var box = $('pf-legend');
    box.innerHTML = '';
    if (!$('pp-legend').checked || !treeRoot) return;
    GIS.flatten(treeRoot).forEach(function (cfg) {   // 画面のレイヤー一覧と同じ順(上から)
      var st = stById[cfg.id];
      if (!st || !isShown(st) || st.kind === 'raster') return;
      var subs = legendFor(st);
      var inv = cfg.style && cfg.style.invisible;
      if (inv && !subs.length && !cfg.labelField) return;
      var item = document.createElement('div');
      item.className = 'pf-item';
      var nm = document.createElement('div');
      nm.className = 'pf-name';
      var s = cfg.style || {};
      if (inv) { var t0 = document.createElement('span'); t0.textContent = 'Ａ'; nm.appendChild(t0); }
      else if (!subs.length) nm.appendChild(swatchEl(cfg.geometry === 'line' ? 'line' : cfg.geometry === 'point' ? 'point' : 'poly', s.color, cfg.geometry === 'line' ? '' : s.fillColor));
      var tx = document.createElement('span');
      tx.textContent = cfg.name + (inv ? '(文字)' : '');
      nm.appendChild(tx);
      item.appendChild(nm);
      subs.forEach(function (l) {
        var row = document.createElement('div');
        row.className = 'pf-sub';
        row.appendChild(swatchEl('poly', l.color, l.color));
        var lt = document.createElement('span');
        lt.textContent = l.label;
        row.appendChild(lt);
        item.appendChild(row);
      });
      box.appendChild(item);
    });
  }
  function scaleText() {
    var c = map.getCenter(), z = map.getZoom();
    var mpp = 156543.03392 * Math.cos(c.lat * Math.PI / 180) / Math.pow(2, z);   // 1ピクセルが何mか
    var d = mpp / 0.000264583;                                                    // 96dpi: 1px = 0.2646mm
    var step = d < 2000 ? 50 : d < 20000 ? 100 : 1000;
    return '縮尺 約 1:' + (Math.round(d / step) * step).toLocaleString('ja-JP');
  }
  function updatePrintInfo() {
    var t = ($('pp-title').value || '').trim();
    $('ph-title').textContent = t || conf.title || '地図';
    var now = new Date();
    var land = $('pp-orient').value !== 'portrait';
    $('ph-meta').textContent = '印刷日: ' + now.getFullYear() + '年' + (now.getMonth() + 1) + '月' + now.getDate() + '日\n' +
      scaleText() + '(' + $('pp-size').value + (land ? '横' : '縦') + ' 等倍で印刷した場合の目安)';
    $('ph-meta').style.whiteSpace = 'pre-line';
    buildPrintLegend();
    // 注意書き・出典
    var notes = $('pf-notes');
    notes.innerHTML = '';
    function add(text) { if (!text) return; var p = document.createElement('p'); p.textContent = text; notes.appendChild(p); }
    add(($('notice-text') && $('notice-text').textContent) || '');
    if (!$('notice2').hidden) add($('notice2-text').textContent);   // 2つ目の案内
    activeNotes().forEach(function (t) {   // 表示中のレイヤーの注意事項
      add('【' + t.title + '】利用規約・注意事項のページの「' + t.title + '」をご確認ください。');
    });
    var base = bases.filter(function (b) { return map.hasLayer(b.layer); })[0];
    add('背景: ' + (base ? base.name : '') + '(出典: 国土地理院)');
    var meta = [];
    states.slice().reverse().forEach(function (st) {
      if (st.kind === 'raster' || !isShown(st)) return;
      var bits = [];
      if (st.cfg.updatedLabel && conf.showUpdated !== false) bits.push('データ時点 ' + st.cfg.updatedLabel);
      if (st.cfg.source) bits.push('出典 ' + st.cfg.source);
      if (bits.length) meta.push(st.cfg.name + '(' + bits.join(' / ') + ')');
    });
    add(meta.length ? 'データ: ' + meta.join('、') : '');
    [].concat(conf.attribution || []).forEach(function (a) { add('出典: ' + a); });
    try { add('利用規約: ' + new URL('terms.html', location.href).href); } catch (e) {}
    // 印刷物から同じ場所を開けるQRコード
    try {
      var c = map.getCenter();
      var ids = states.filter(function (s) { return s.visible; }).map(function (s) { return s.cfg.id; });
      var url = location.origin + location.pathname + '#map=' + map.getZoom() + '/' + c.lat.toFixed(6) + '/' + c.lng.toFixed(6) +
        (ids.length ? '&layers=' + ids.map(encodeURIComponent).join(',') : '');
      var qr = qrcode(0, 'M'); qr.addData(url); qr.make();
      $('pf-qr').innerHTML = qr.createSvgTag({ cellSize: 3, margin: 8, scalable: true }) + '<div>スマホで同じ場所を開く</div>';
    } catch (e) { $('pf-qr').innerHTML = ''; }
  }
  function applyPaper() {
    var size = $('pp-size').value || 'A4';
    var sz = PAPER[size] || PAPER.A4, land = $('pp-orient').value !== 'portrait';
    var w = land ? sz[1] : sz[0], hh = land ? sz[0] : sz[1];
    pageStyle.textContent = '@page { size: ' + size + ' ' + (land ? 'landscape' : 'portrait') + '; margin: ' + PMARGIN + 'mm; }';
    var pw = Math.floor(mm2px(w - PMARGIN * 2)), ph = Math.floor(mm2px(hh - PMARGIN * 2)) - 4;
    var st = document.documentElement.style;
    st.setProperty('--pw', pw + 'px'); st.setProperty('--ph', ph + 'px');
    st.setProperty('--ps', String(Math.min(1, ((window.innerWidth || pw) - 24) / pw)));
    st.setProperty('--print-bar-h', $('print-bar').offsetHeight + 'px');  // 操作バーが折り返しても用紙と重ならないように
    map.invalidateSize();
    updatePrintInfo();
  }
  // 地図の部品(タイル・図形)が読み込み終わるまで待ってから、印刷ボタンを有効にする
  function waitLoaded() {
    var t0 = Date.now(), btn = $('pp-print'), ps = $('pp-state');
    btn.disabled = true; ps.textContent = '地図を読み込み中…';
    syncAll().then(function () {
      (function poll() {
        var base = bases.filter(function (b) { return map.hasLayer(b.layer); })[0];
        var busy = pending > 0 || (base && base.layer._loading);
        if ((busy || Date.now() - t0 < 900) && Date.now() - t0 < 12000) { setTimeout(poll, 300); return; }
        updatePrintInfo();
        ps.textContent = '準備できました。地図を動かして範囲を調整し、「印刷する」を押してください';
        btn.disabled = false;
      })();
    });
  }
  function enterPrint(auto) {
    if (printOn) return;
    printOn = true; autoPrint = !!auto;
    map.closePopup(); highlight.clearLayers(); $('search-results').hidden = true; $('panel').hidden = true; $('panel-backdrop').hidden = true; $('guide').hidden = true; $('note-modal').hidden = true;
    document.body.classList.add('print-mode');
    applyPaper();
    if (auto) { map.invalidateSize(); updatePrintInfo(); } else { window.scrollTo(0, 0); waitLoaded(); }
  }
  function leavePrint() {
    if (!printOn) return;
    printOn = false; autoPrint = false;
    document.body.classList.remove('print-mode');
    pageStyle.textContent = '';
    setTimeout(function () { map.invalidateSize(); syncNotice(); syncAll(); }, 50);
  }
  $('btn-print').addEventListener('click', function () { enterPrint(false); });
  $('pp-print').addEventListener('click', function () { window.print(); });
  $('pp-close').addEventListener('click', leavePrint);
  ['pp-size', 'pp-orient'].forEach(function (id) { $(id).addEventListener('change', function () { applyPaper(); waitLoaded(); }); });
  $('pp-title').addEventListener('input', updatePrintInfo);
  $('pp-legend').addEventListener('change', updatePrintInfo);
  window.addEventListener('resize', function () { if (printOn) applyPaper(); });
  // Ctrl+P など、ボタン以外から印刷されたときも、できるだけきれいに(読み込み済みの範囲で)印刷する
  window.addEventListener('beforeprint', function () { if (!printOn) enterPrint(true); });
  window.addEventListener('afterprint', function () { if (autoPrint) leavePrint(); });

  // ================= 起動 =================
  function fetchJSON(url, optional) {
    return fetch(url + '?t=' + Date.now()).then(function (r) {
      if (!r.ok) { if (optional) return {}; throw new Error(url + ' が読み込めません'); }
      return r.json();
    });
  }
  syncNotice();
  Promise.all([fetchJSON('manifest.json', false), fetchJSON('config.json', true).catch(function () { return {}; })])
    .then(function (res) {
      var manifest = res[0], c = res[1] || {};
      conf = c; conf.valueMaps = c.valueMaps || {};
      if (c.title) document.title = c.title;
      var nc = c.notice || {};
      if (nc.text) $('notice-text').textContent = String(nc.text);
      if (nc.enabled === false) $('notice-main').hidden = true;
      setupNotice2(c.notice2 || {});
      $('notice').hidden = $('notice-main').hidden && $('notice2').hidden;
      noteTabs = GIS.termsTabs(c).filter(function (t) { return !t.hidden; });
      docVars = GIS.docVars(c);
      pdfFiles = null;
      if (Array.isArray(manifest.pdfFiles)) { pdfFiles = {}; manifest.pdfFiles.forEach(function (p) { pdfFiles[String(p).normalize('NFC')] = true; }); }
      syncNotice();
      var m = c.map || {};
      map.setMinZoom(m.minZoom || 5);
      map.setMaxZoom(m.maxZoom || 20);
      var shared = parseHash();
      if (shared.view) map.setView([shared.view.lat, shared.view.lng], shared.view.zoom);
      else map.setView(m.center || [35.68, 139.76], m.zoom || 15);
      [].concat(c.attribution || []).forEach(function (t) { if (t) map.attributionControl.addAttribution(esc(t)); });
      if (m.maxBounds) map.setMaxBounds(m.maxBounds);

      // 自動生成された情報(manifest)+ 管理画面の設定(config)を合成
      var cl = c.layers || {}, seen = {}, cfgs = [], allCfg = {};
      (manifest.layers || []).forEach(function (e) {
        seen[e.id] = true;
        if (e.error) { console.warn('[' + e.id + '] ' + e.error); return; }
        var cc = cl[e.id] || {};
        var mc = GIS.mergeLayer(e.id, e, cc);
        allCfg[e.id] = mc;                       // 非公開のレイヤーも、設定の引き継ぎ元として保持する
        if (cc.hidden) return;
        if (mc.broken) { console.warn('[' + e.id + '] 設定が不正なため表示しません'); return; }
        cfgs.push(mc);
      });
      // 点レイヤーの属性を取り込んだ面レイヤーは、点レイヤーのポップアップ設定(表示名・単位・対応表)を使う
      (manifest.layers || []).forEach(function (e) {
        if (e.joinFrom && allCfg[e.id] && allCfg[e.joinFrom.points]) GIS.applyJoinInheritance(allCfg[e.id], allCfg[e.joinFrom.points], e.joinFrom.fields);
      });
      Object.keys(cl).forEach(function (id) { // dataフォルダに無い画像タイルなどを config だけで追加する場合
        if (seen[id] || !cl[id].type || cl[id].hidden) return;
        var xc = GIS.mergeLayer(id, null, cl[id]);
        if (xc.broken) { console.warn('[' + id + '] 設定が不正なため表示しません'); return; }
        cfgs.push(xc);
      });

      treeRoot = GIS.buildTree(cfgs, c.categories);
      var flat = GIS.flatten(treeRoot);              // 画面の上から順
      flat.slice().reverse().forEach(function (cfg) { // 地図では上のレイヤーほど手前
        var gp = GIS.groupPathOf(cfg.category, c.categories);   // まとめて表示のカテゴリに入っていれば、カテゴリの「最初から表示」に従う
        var vis = gp ? ((c.categories || {})[gp].visible === true) : cfg.visible === true;
        if (shared.layerIds) vis = shared.layerIds.indexOf(cfg.id) >= 0;  // 共有URLの表示レイヤーを優先
        var st = { cfg: cfg, kind: kindOf[cfg.type] || 'geojson', visible: vis, opacity: 1, tiles: new Map(), needed: {} };
        if (st.kind === 'raster') {
          st.layer = L.tileLayer(cfg.url, {
            attribution: cfg.attribution ? esc(cfg.attribution) : '', minZoom: cfg.minZoom || 0,
            maxNativeZoom: cfg.maxNativeZoom || 18, maxZoom: 22, tms: !!cfg.tms
          });
        }
        states.push(st);
        stById[cfg.id] = st;
      });
      buildPanel();
      if (shared.layerIds) notesOnSelect(states.filter(function (s) { return s.visible; }));
      hashReady = true; updateHash();
      showStatus(map.getCenter());
      // 検索機能: 管理画面でオフにしたとき、または検索できるレイヤーが無いとき(地番データが無い場合など)は、検索欄を出さない
      var searchOn = c.searchEnabled !== false && states.some(function (s) { return s.cfg.search && (s.cfg.search.index || (s.cfg.search.fields && s.cfg.search.fields.length)); });
      $('search-box').hidden = !searchOn;
      syncSearchBox();
      if (searchOn) setupSearchHint();
      syncAll();
    })
    .catch(function (e) {
      console.warn('読み込み失敗: ' + e.message);
      $('load-error').hidden = false;
      map.setView([35.68, 139.76], 15); setBase('std');
    });
  $('load-retry').addEventListener('click', function () { location.reload(); });
})();
