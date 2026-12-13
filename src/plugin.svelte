<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import { map } from '@windy/map';
  import bcast from '@windy/broadcast';

  declare const L: any; // Leaflet, fourni globalement par Windy

  // ── Configuration ──────────────────────────────────────────
  const SUPABASE_URL = 'https://merugolympcngamjukzo.supabase.co';
  const SUPABASE_ANON_KEY = 'sb_publishable_vPgPawtctUGDe8l6dbIEKw_eZ5YcjAe';
  const SUPABASE_SCRIPT = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/dist/umd/supabase.js';
  const BIN_BASE = 'https://weatherscore.fr/bin/';
  const POINTS_URL = BIN_BASE + 'points_mer.bin';
  const PARTS_DIR = BIN_BASE + 'parts/';
  const MANIFEST_URL = PARTS_DIR + 'manifest.json';
  const SITE_URL = 'https://weatherscore.fr';
  const SIGNUP_URL = 'https://weatherscore.fr/login/';
  const MAX_POINTS = 3000;
  const MAX_CELLS = 2500;      // au-delà, on demande de zoomer
  const MAX_LABELS = 600;      // au-delà, les cases sont dessinées sans nom
  const NO_DATA = '#555b66';
  const PALETTE = ['#4a90d9', '#e07b39', '#b05bdd', '#27ae60', '#e74c3c', '#f39c12',
                   '#1abc9c', '#e91e8c', '#8b5cf6', '#06b6d4', '#84cc16', '#f472b6'];

  const MODES = [
    { id: 'atmo',  label: 'Atmosphérique' },
    { id: 'wind',  label: 'Vent' },
    { id: 'ocean', label: 'Courants' },
    { id: 'wave',  label: 'Vagues' },
  ] as const;
  type ModeId = typeof MODES[number]['id'];

  type Model = { gi: number; cat: number; name: string };
  type Rec = { scores: Float32Array; wind: Float32Array };
  type Cell = { lat: number; lon: number; name: string | null };

  // ── État UI ────────────────────────────────────────────────
  let expanded = true;
  let showCells = false;   // mode vent : cases avec nom du meilleur modèle, points masqués
  let fillCells = true;    // cases colorées (sinon frontières seules)

  // ── Authentification ───────────────────────────────────────
  let sb: any = null;
  let session: any = null;
  let email = '';
  let password = '';
  let authError = '';
  let busy = false;

  // ── Données ────────────────────────────────────────────────
  let mode: ModeId = 'atmo';
  let status = '';
  let countText = '';
  let dataReady = false;

  let models: Model[] = [];
  let nModels = 0;
  let nTypes = 0;
  let farStep = 0;
  let created = 0;
  let dv: DataView | null = null;
  let index: Map<number, number> | null = null;
  let points: Float32Array | null = null;

  const gridCache = new Map<number, Float32Array>();
  const recCache = new Map<number, Rec | null>();

  // Légende : modèles du mode courant
  $: legend = mode === 'ocean'
    ? models.filter(m => m.cat === 1)
    : mode === 'wave'
      ? models.filter(m => m.cat >= 2)
      : models.filter(m => m.cat === 0);

  // ── Couches carte ──────────────────────────────────────────
  let layer: any = null;          // points
  let cellLayer: any = null;      // cases, frontières et noms
  let moveTimer: ReturnType<typeof setTimeout> | null = null;

  // ── Utilitaires ────────────────────────────────────────────
  function stop(e: any) {
    if (L?.DomEvent?.stopPropagation) L.DomEvent.stopPropagation(e);
  }

  function loadScript(src: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src;
      s.async = true;
      s.onload = () => resolve();
      s.onerror = () => reject(new Error('échec du chargement : ' + src));
      document.head.appendChild(s);
    });
  }

  async function getSupabase() {
    if (!sb) {
      if (!(window as any).supabase) await loadScript(SUPABASE_SCRIPT);
      sb = (window as any).supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
    }
    return sb;
  }

  function keyOf(lat: number, lon: number) {
    return (Math.round(lat * 100) + 9000) * 40000 + (Math.round(lon * 100) + 18000);
  }

  function fmtDate(sec: number) {
    if (!sec) return '—';
    return new Date(sec * 1000).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
  }

  function inMode(m: Model) {
    if (mode === 'ocean') return m.cat === 1;
    if (mode === 'wave') return m.cat >= 2;
    return m.cat === 0; // atmo et vent
  }

  function gridDeg(z: number) {
    if (z <= 2) return 9.0;
    if (z <= 3) return 4.5;
    if (z <= 4) return 2.25;
    if (z <= 5) return 2.0;
    if (z <= 6) return 1.0;
    if (z <= 7) return 0.5;
    if (z <= 8) return 0.25;
    return 0.1;
  }

  function markerR(z: number) {
    if (z <= 3) return 2.5;
    if (z <= 5) return 3.5;
    if (z <= 7) return 4.5;
    return 5.5;
  }

  function colorOf(name: string) {
    const i = models.findIndex(m => m.name === name);
    return PALETTE[(i < 0 ? 0 : i) % PALETTE.length];
  }

  // ── Authentification WeatherScore ──────────────────────────
  async function login() {
    authError = '';
    busy = true;
    try {
      const client = await getSupabase();
      const { data, error } = await client.auth.signInWithPassword({ email, password });
      if (error) { authError = 'Email ou mot de passe incorrect.'; return; }
      session = data.session;
      password = '';
      await loadData();
    } catch (e) {
      authError = 'Service de connexion indisponible.';
      console.warn('[wscore] connexion :', e);
    } finally {
      busy = false;
    }
  }

  async function logout() {
    const client = await getSupabase();
    await client.auth.signOut();
    session = null;
    dataReady = false;
    points = null; index = null; dv = null;
    gridCache.clear(); recCache.clear();
    if (layer) layer.clearLayers();
    if (cellLayer) cellLayer.clearLayers();
    status = '';
    countText = '';
  }

  // ── Chargement des données (par morceaux) ──────────────────
  async function sha256Hex(buf: ArrayBuffer): Promise<string> {
    const digest = await crypto.subtle.digest('SHA-256', buf);
    return Array.from(new Uint8Array(digest))
      .map(b => b.toString(16).padStart(2, '0'))
      .join('');
  }

  // Télécharge chaque morceau de bin/parts/, vérifie taille et SHA-256,
  // puis reconstitue le fichier complet et vérifie son SHA-256 global.
  async function fetchScoresFile(onProgress: (msg: string) => void): Promise<ArrayBuffer> {
    const mres = await fetch(MANIFEST_URL, { cache: 'no-cache' });
    if (!mres.ok) throw new Error('manifest HTTP ' + mres.status);
    const man = await mres.json();

    const out = new Uint8Array(man.total_size);
    let offset = 0;

    for (let i = 0; i < man.parts.length; i++) {
      const part = man.parts[i];
      onProgress(`Chargement i+1/{man.parts.length}…`);

      const r = await fetch(PARTS_DIR + part.name, { cache: 'no-cache' });
      if (!r.ok) throw new Error(part.name + ' HTTP ' + r.status);
      const buf = await r.arrayBuffer();

      if (buf.byteLength !== part.size) {
        throw new Error(`${part.name} : taille ${buf.byteLength} au lieu de ${part.size}`);
      }
      if ((await sha256Hex(buf)) !== part.sha256) {
        throw new Error(`${part.name} : SHA-256 invalide`);
      }

      out.set(new Uint8Array(buf), offset);
      offset += buf.byteLength;
    }

    if (offset !== man.total_size) throw new Error('taille totale inattendue');

    onProgress('Vérification…');
    const full = out.buffer;
    if ((await sha256Hex(full)) !== man.sha256) {
      throw new Error('SHA-256 du fichier complet invalide');
    }
    return full;
  }

  async function loadData() {
    status = 'Chargement…';
    try {
      const [ptsBuf, scBuf] = await Promise.all([
        fetch(POINTS_URL, { cache: 'no-cache' }).then(r => {
          if (!r.ok) throw new Error('points HTTP ' + r.status);
          return r.arrayBuffer();
        }),
        fetchScoresFile(msg => { status = msg; }),
      ]);
      if (ptsBuf.byteLength % 8 !== 0) throw new Error('points_mer.bin invalide');

      points = new Float32Array(ptsBuf);
      gridCache.clear();
      parseScores(scBuf);
      recCache.clear();
      dataReady = true;
      status = 'MAJ : ' + fmtDate(created);
      console.log('[wscore] données :', points.length / 2, 'points,', index?.size, 'liés,', nModels, 'modèles');
      render();
    } catch (e) {
      console.warn('[wscore] données indisponibles :', e);
      dataReady = false;
      status = 'Données indisponibles : ' + (e as Error).message;
    }
  }

  // Format v3 (gen_points_mer.c) : en-tête + index des points
  function parseScores(buf: ArrayBuffer) {
    const d = new DataView(buf);
    const u8 = new Uint8Array(buf);
    if (String.fromCharCode(...u8.subarray(0, 8)) !== 'MPTS_BIN') throw new Error('magic invalide');
    if (d.getUint32(8, true) !== 3) throw new Error('version non supportée');

    const nPoints = d.getUint32(12, true);
    const nStations = d.getUint32(16, true);
    created = d.getUint32(24, true);
    nModels = d.getUint8(28);
    nTypes = d.getUint8(29);
    farStep = d.getUint8(31) / 10;

    let o = 32;
    const dec = new TextDecoder('utf-8');
    const list: Model[] = [];
    for (let m = 0; m < nModels; m++) {
      const cat = d.getUint8(o++);
      let l = d.getUint8(o++);
      const name = dec.decode(u8.subarray(o, o + l));
      o += l;
      l = d.getUint8(o++);
      o += l; // sous-titre non utilisé
      list.push({ gi: m, cat, name });
    }
    o += nStations * 13; // stations non utilisées ici

    const idx = new Map<number, number>();
    for (let i = 0; i < nPoints; i++) {
      const start = o;
      const lat = d.getFloat32(o, true);
      const lon = d.getFloat32(o + 4, true);
      o += 8;
      const ns = d.getUint8(o);
      o += 1 + 2 * ns;
      for (let m = 0; m < nModels; m++) {
        const mask = d.getUint8(o++);
        const flags = d.getUint8(o++);
        let cnt = (mask & 0x80) ? 1 : 0;
        for (let t = 0; t < nTypes; t++) if (mask & (1 << t)) cnt++;
        if (flags & 1) cnt++;
        o += cnt;
      }
      idx.set(keyOf(lat, lon), start);
    }
    dv = d;
    index = idx;
    models = list;
  }

  // Décodage à la demande des scores d'un point
  function getRecord(lat: number, lon: number): Rec | null {
    if (!index || !dv) return null;
    const key = keyOf(lat, lon);
    if (recCache.has(key)) return recCache.get(key)!;

    let off = index.get(key);
    if (off === undefined && farStep > 0) {
      const fs = farStep;
      off = index.get(keyOf(Math.round(lat / fs) * fs, Math.round(lon / fs) * fs));
    }
    if (off === undefined) { recCache.set(key, null); return null; }

    const scores = new Float32Array(nModels).fill(NaN);
    const wind = new Float32Array(nModels).fill(NaN);
    let o = off + 8;
    const ns = dv.getUint8(o);
    o += 1 + 2 * ns;
    for (let m = 0; m < nModels; m++) {
      const mask = dv.getUint8(o++);
      const flags = dv.getUint8(o++);
      if (mask & 0x80) scores[m] = dv.getUint8(o++) / 50;
      for (let t = 0; t < nTypes; t++) if (mask & (1 << t)) o++;
      if (flags & 1) wind[m] = dv.getUint8(o++) / 50;
    }
    const rec: Rec = { scores, wind };
    recCache.set(key, rec);
    return rec;
  }

  // Grille par échelle : une cellule = le point le plus proche du nœud
  function gridFor(step: number): Float32Array {
    const cached = gridCache.get(step);
    if (cached) return cached;
    const P = points!;
    const cells = new Map<number, number>();
    for (let i = 0; i < P.length; i += 2) {
      const lat = P[i], lon = P[i + 1];
      const iLat = Math.round(lat / step), iLon = Math.round(lon / step);
      const key = iLat * 100000 + iLon;
      const prev = cells.get(key);
      if (prev === undefined) { cells.set(key, i); continue; }
      const dPrev = Math.abs(P[prev] - iLat * step) + Math.abs(P[prev + 1] - iLon * step);
      const dCurr = Math.abs(lat - iLat * step) + Math.abs(lon - iLon * step);
      if (dCurr < dPrev) cells.set(key, i);
    }
    const idxs = [...cells.values()].sort((a, b) => (P[a] - P[b]) || (P[a + 1] - P[b + 1]));
    const arr = new Float32Array(idxs.length * 2);
    idxs.forEach((p, k) => { arr[k * 2] = P[p]; arr[k * 2 + 1] = P[p + 1]; });
    gridCache.set(step, arr);
    return arr;
  }

  // Meilleur modèle pour le mode courant (nom uniquement)
  function bestModel(lat: number, lon: number): string | null {
    const rec = getRecord(lat, lon);
    if (!rec) return null;
    const arr = mode === 'wind' ? rec.wind : rec.scores;
    let best = -1;
    let name: string | null = null;
    for (const m of models) {
      if (!inMode(m)) continue;
      const v = arr[m.gi];
      if (Number.isFinite(v) && v > best) { best = v; name = m.name; }
    }
    return name;
  }

  // ── Mode cases (vent) ──────────────────────────────────────
  function buildCells(arr: Float32Array, step: number, south: number, north: number, west: number, east: number) {
    const cells = new Map<string, Cell>();
    for (let k = 0; k < arr.length / 2; k++) {
      const lat = arr[k * 2], lon = arr[k * 2 + 1];
      if (lat < south || lat > north || lon < west || lon > east) continue;
      const iLat = Math.round(lat / step), iLon = Math.round(lon / step);
      cells.set(iLat + ',' + iLon, { lat: iLat * step, lon: iLon * step, name: bestModel(lat, lon) });
    }
    return cells;
  }

  function renderCells(cells: Map<string, Cell>, step: number) {
    const half = step / 2;

    // 1. Cases colorées par le meilleur modèle
    cells.forEach(c => {
      if (!c.name) return;
      const ring: [number, number][] = [
        [c.lat - half, c.lon - half],
        [c.lat + half, c.lon - half],
        [c.lat + half, c.lon + half],
        [c.lat - half, c.lon + half],
      ];
      const poly = L.polygon(ring, {
        color: 'transparent',
        weight: 0,
        fillColor: colorOf(c.name),
        fillOpacity: fillCells ? 0.35 : 0.01, // 0.01 : la case reste cliquable
        interactive: true,
      });
      poly.on('click', (e: any) => {
        stop(e);
        openPicker(c.lat, c.lon);
      });
      cellLayer.addLayer(poly);
    });

    // 2. Nom du modèle au centre de chaque case
    if (cells.size <= MAX_LABELS) {
      cells.forEach(c => {
        if (!c.name) return;
        const col = colorOf(c.name);
        cellLayer.addLayer(L.marker([c.lat, c.lon], {
          interactive: false,
          icon: L.divIcon({
            className: '',
            iconSize: [0, 0],
            html: `<div class="wsc-cell" style="color:col;border-color:{col}">${c.name}</div>`,
          }),
        }));
      });
    }

    // 3. Frontières : arête commune entre deux cases de modèles différents
    const seen = new Set<string>();
    cells.forEach((c, key) => {
      if (!c.name) return;
      const [iLat, iLon] = key.split(',').map(Number);
      const neighbors = [
        { k: (iLat + 1) + ',' + iLon, horizontal: true,  sign: +1 },
        { k: (iLat - 1) + ',' + iLon, horizontal: true,  sign: -1 },
        { k: iLat + ',' + (iLon + 1), horizontal: false, sign: +1 },
        { k: iLat + ',' + (iLon - 1), horizontal: false, sign: -1 },
      ];

      neighbors.forEach(n => {
        const other = cells.get(n.k);
        if (!other || !other.name || other.name === c.name) return;

        const edgeId = [key, n.k].sort().join('|');
        if (seen.has(edgeId)) return;
        seen.add(edgeId);

        let a: [number, number], b: [number, number];
        if (n.horizontal) {
          const latEdge = c.lat + n.sign * half;
          a = [latEdge, c.lon - half];
          b = [latEdge, c.lon + half];
        } else {
          const lonEdge = c.lon + n.sign * half;
          a = [c.lat - half, lonEdge];
          b = [c.lat + half, lonEdge];
        }

        cellLayer.addLayer(L.polyline([a, b], { color: '#ffffff', weight: 2, opacity: 0.9, interactive: false }));
      });
    });
  }

  // ── Rendu ──────────────────────────────────────────────────
  function render() {
    if (!layer || !cellLayer) return;
    layer.clearLayers();
    cellLayer.clearLayers();
    if (!dataReady || !points) { countText = ''; return; }

    const z = map.getZoom();
    const b = map.getBounds();
    const step = gridDeg(z);
    const arr = gridFor(step);
    const south = b.getSouth(), north = b.getNorth();
    const west = b.getWest(), east = b.getEast();

    // Mode vent avec cases : points masqués
    if (showCells && mode === 'wind') {
      const cells = buildCells(arr, step, south, north, west, east);
      if (cells.size > MAX_CELLS) {
        countText = 'zoomez pour les cases';
        return;
      }
      renderCells(cells, step);
      countText = cells.size + ' cases';
      return;
    }

    // Affichage par point
    const r = markerR(z);
    let lo = 0, hi = arr.length / 2 - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (arr[mid * 2] < south) lo = mid + 1; else hi = mid;
    }

    let count = 0;
    for (let k = lo; k < arr.length / 2; k++) {
      const lat = arr[k * 2], lon = arr[k * 2 + 1];
      if (lat > north) break;
      if (lon < west || lon > east) continue;

      const name = bestModel(lat, lon);
      const marker = L.circleMarker([lat, lon], {
        radius: r,
        fillColor: name ? colorOf(name) : NO_DATA,
        fillOpacity: 0.85,
        color: 'rgba(0,0,0,0.4)',
        weight: 0.4,
      });
      marker.on('click', (e: any) => {
        stop(e);
        openPicker(lat, lon);
      });
      layer.addLayer(marker);
      if (++count >= MAX_POINTS) break;
    }
    countText = count + ' pts';
  }

  // ── Picker Windy (natif) ───────────────────────────────────
  function openPicker(lat: number, lon: number) {
    bcast.fire('rqstOpen', 'picker', { lat, lon });
  }

  // ── Interactions ───────────────────────────────────────────
  function setMode(id: ModeId) {
    mode = id;
    render();
  }

  function onCellsToggle() {
    render();
  }

  function toggle() {
    expanded = !expanded;
  }

  function onMapMove() {
    if (moveTimer) clearTimeout(moveTimer);
    moveTimer = setTimeout(render, 200);
  }

  // ── Cycle de vie ───────────────────────────────────────────
  onMount(async () => {
    layer = L.layerGroup().addTo(map);
    cellLayer = L.layerGroup().addTo(map);

    map.on('moveend', onMapMove);
    map.on('zoomend', onMapMove);

    try {
      const client = await getSupabase();
      const { data } = await client.auth.getSession();
      session = data.session;
      if (session) await loadData();
    } catch (e) {
      console.warn('[wscore] initialisation :', e);
      status = 'Initialisation impossible';
    }
  });

  onDestroy(() => {
    // Protégé : ce nettoyage fait partie de la fermeture de Windy
    try {
      map.off('moveend', onMapMove);
      map.off('zoomend', onMapMove);
      if (moveTimer) clearTimeout(moveTimer);
      if (layer) layer.remove();
      if (cellLayer) cellLayer.remove();
    } catch (e) {
      console.warn('[wscore] nettoyage :', e);
    }
  });
</script>

<!-- WIDGET ENCASTRÉ -->
<div class="plugin-mini">
  <div class="plugin-mini-content">
    🌊 <strong>WeatherScore</strong>{countText ? ' · ' + countText : ''}
  </div>
  <div class="button size-s" on:click={toggle}>
    {expanded ? 'Hide' : 'Show'}
  </div>
</div>

{#if expanded}
<div class="ws-panel">
  <div class="ws-header">
    <strong>WeatherScore</strong>
    <button class="ws-close" on:click={toggle}>✕</button>
  </div>

  <div class="ws-body">
    {#if !session}
      <form class="ws-login" on:submit|preventDefault={login}>
        <p class="ws-hint">Connectez-vous avec votre compte WeatherScore pour accéder aux données.</p>
        <input type="email" bind:value={email} placeholder="Email" autocomplete="username" required />
        <input type="password" bind:value={password} placeholder="Mot de passe" autocomplete="current-password" required />
        <button type="submit" class="ws-primary" disabled={busy}>
          {busy ? 'Connexion…' : 'Connexion'}
        </button>
        {#if authError}<p class="ws-err">{authError}</p>{/if}
        <p class="ws-hint">
          Pas encore de compte ?
          <a href={SIGNUP_URL} target="_blank" rel="noopener">Créer un compte</a>
        </p>
      </form>
    {:else}
      <div class="ws-modes">
        {#each MODES as m}
          <button class:active={mode === m.id} on:click={() => setMode(m.id)}>{m.label}</button>
        {/each}
      </div>

      {#if mode === 'wind'}
        <div class="ws-toggle">
          <label>
            <input type="checkbox" bind:checked={showCells} on:change={onCellsToggle} />
            Meilleur modèle par case
          </label>
          {#if showCells}
            <label>
              <input type="checkbox" bind:checked={fillCells} on:change={onCellsToggle} />
              Remplir les cases
            </label>
          {/if}
        </div>
      {/if}

      <div class="ws-legend">
        <div class="ws-legend-title">Légende</div>
        {#each legend as m}
          <div class="ws-legend-item">
            <span class="ws-swatch" style="background:{colorOf(m.name)}"></span>
            <span>{m.name}</span>
          </div>
        {/each}
        <div class="ws-legend-item">
          <span class="ws-swatch" style="background:{NO_DATA}"></span>
          <span>Pas de donnée</span>
        </div>
      </div>

      <div class="ws-status">{status}</div>
      <button class="ws-logout" on:click={logout}>Déconnexion</button>
    {/if}

    <p class="ws-footer">
      <a href={SITE_URL} target="_blank" rel="noopener">weatherscore.fr</a>
    </p>
  </div>
</div>
{/if}

<style>
  .plugin-mini {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    color: white;
    font-size: 14px;
    line-height: 1.2;
    margin: 2px 0;
    width: 100%;
    box-sizing: border-box;
  }
  .plugin-mini-content {
    flex: 1;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }

  .ws-panel {
    position: fixed;
    top: 60px;
    left: 12px;
    width: 300px;
    max-height: calc(100vh - 100px);
    background: #181818;
    color: #ccc;
    border: 1px solid #3a3a3a;
    border-radius: 8px;
    box-shadow: 0 8px 32px rgba(0, 0, 0, 0.5);
    font-family: system-ui, sans-serif;
    font-size: 12px;
    z-index: 999;
    overflow: hidden;
    display: flex;
    flex-direction: column;
  }
  .ws-header {
    display: flex;
    justify-content: space-between;
    align-items: center;
    padding: 10px 12px;
    background: rgba(0, 0, 0, 0.2);
    border-bottom: 1px solid #2a2a2a;
    color: #7bc3ff;
    font-size: 14px;
  }
  .ws-close {
    background: none; border: none; color: #e74c3c;
    cursor: pointer; font-size: 16px;
  }
  .ws-body {
    padding: 12px;
    overflow-y: auto;
  }

  .ws-login { display: flex; flex-direction: column; gap: 8px; }
  .ws-login input {
    background: #222; border: 1px solid #444; color: #fff;
    padding: 7px 9px; border-radius: 4px; outline: none;
  }
  .ws-login input:focus { border-color: #7bc3ff; }
  .ws-hint { color: #777; font-size: 11px; line-height: 1.4; margin: 0; }
  .ws-hint a, .ws-footer a { color: #7bc3ff; }
  .ws-err { color: #f87171; font-size: 11px; margin: 0; }

  button {
    font-family: inherit; cursor: pointer;
    background: #2a2a2a; border: 1px solid #444; color: #ccc;
    padding: 6px 10px; border-radius: 4px; font-size: 12px;
  }
  button:hover { background: #333; color: #fff; }
  button.active { background: #1d3a5f; border-color: #4a90d9; color: #7bc3ff; }
  button:disabled { opacity: .6; cursor: default; }
  .ws-primary { background: #1d3a5f; border-color: #4a90d9; color: #7bc3ff; font-weight: 600; }

  .ws-modes { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; margin-bottom: 8px; }
  .ws-toggle { display: flex; flex-direction: column; gap: 4px; margin-bottom: 8px; font-size: 11px; }
  .ws-toggle label { display: flex; align-items: center; gap: 6px; cursor: pointer; }

  .ws-legend {
    background: #222;
    border: 1px solid #2f2f2f;
    border-radius: 4px;
    padding: 8px;
    margin-bottom: 8px;
  }
  .ws-legend-title {
    font-size: 10px;
    text-transform: uppercase;
    letter-spacing: .08em;
    color: #777;
    margin-bottom: 6px;
  }
  .ws-legend-item {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 11px;
    margin-bottom: 3px;
  }
  .ws-swatch {
    width: 12px;
    height: 12px;
    border-radius: 50%;
    flex-shrink: 0;
    border: 1px solid rgba(0,0,0,0.4);
  }

  .ws-status { color: #666; font-size: 11px; margin-bottom: 8px; word-break: break-word; }
  .ws-logout { width: 100%; font-size: 11px; }
  .ws-footer { text-align: center; font-size: 11px; margin: 12px 0 0; }

  /* Nom du modèle au centre d'une case, dessiné sur la carte Windy */
  :global(.wsc-cell) {
    transform: translate(-50%, -50%);
    white-space: nowrap;
    background: rgba(18, 18, 18, 0.82);
    border: 1px solid;
    border-radius: 3px;
    padding: 1px 4px;
    font-size: 10px;
    font-weight: 700;
    font-family: system-ui, sans-serif;
    pointer-events: none;
  }
</style>


