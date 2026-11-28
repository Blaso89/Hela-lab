// overrides-audit.mjs
// Confronta gli override generati da Shader-Lab con le evidenze osservate
// nel log di una run Hela, per localizzare ESATTAMENTE dove manca l'aggancio
// (creazione shader vs binding/draw) quando un override risulta "orfano".

import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';

const HASH_RE = /^[0-9a-f]{16}$/i;

/**
 * Carica l'inventario override per uno staged package, con ordine di
 * preferenza dal più affidabile al meno affidabile:
 *   1. override-inventory.json   -> verificato dal gate
 *   2. hela-pipeline-report.json -> report dettagliato di conversione
 *   3. candidate-package.json    -> elenco grezzo (baseline + candidati)
 *
 * NOTA: i nomi campo esatti dei tuoi file non mi sono ancora stati
 * confermati byte-per-byte. La funzione prova diverse varianti plausibili;
 * se il risultato di `audit` segnala 0 override trovati, incollami anche
 * solo le prime 20 righe di uno di questi 3 file così allineo i nomi campo.
 */
export function loadOverrideInventory(stagedPackageDir) {
  const candidates = [
    { file: 'override-inventory.json', kind: 'inventory' },
    { file: 'hela-pipeline-report.json', kind: 'pipeline-report' },
    { file: 'candidate-package.json', kind: 'package' },
  ];

  for (const { file, kind } of candidates) {
    const p = path.join(stagedPackageDir, file);
    if (!existsSync(p)) continue;

    let raw;
    try {
      raw = JSON.parse(readFileSync(p, 'utf8'));
    } catch {
      continue;
    }

    let overrides = normalizeOverrideSource(raw, kind);
    if (overrides.length > 0) {
      if (kind !== 'pipeline-report') {
        const reportPath = path.join(stagedPackageDir, 'hela-pipeline-report.json');
        if (existsSync(reportPath)) {
          try {
            const report = JSON.parse(readFileSync(reportPath, 'utf8'));
            const candidatesByHash = new Map(
              normalizeOverrideSource(report, 'pipeline-report').map((item) => [item.hash, item]),
            );
            overrides = overrides.map((item) => {
              const candidate = candidatesByHash.get(item.hash);
              return candidate
                ? { ...item, ...candidate, origin: 'candidate' }
                : { ...item, origin: item.origin === 'unknown' ? 'baseline' : item.origin };
            });
          } catch {
            // L'inventario resta utilizzabile anche senza arricchimento dal report.
          }
        }
      }
      return { source: file, kind, overrides };
    }
  }

  return { source: null, kind: null, overrides: [] };
}

function normalizeOverrideSource(raw, sourceKind) {
  const list =
    raw.overrides ?? raw.shaders ?? raw.entries ?? raw.candidates ??
    (Array.isArray(raw) ? raw : []);

  const out = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const pathHash = String(item.path ?? item.file ?? item.name ?? '').match(/([0-9a-f]{16})(?:\.cso)?$/i)?.[1];
    const idHash = String(item.id ?? '').match(/(?:^|[-_])([0-9a-f]{16})$/i)?.[1];
    const hash = String(item.hash ?? item.shaderHash ?? pathHash ?? idHash ?? '').toLowerCase();
    if (!HASH_RE.test(hash)) continue;

    const rawStage = String(item.stage ?? item.shaderStage ?? item.type ?? '').toLowerCase();
    const stage = ({
      vertex: 'VS',
      pixel: 'PS',
      geometry: 'GS',
      hull: 'HS',
      domain: 'DS',
      compute: 'CS',
    })[rawStage] ?? rawStage.toUpperCase();
    const origin =
      item.origin ??
      (item.baseline === true ? 'baseline' : undefined) ??
      (item.candidate === true ? 'candidate' : undefined) ??
      (sourceKind === 'pipeline-report' ? 'candidate' : undefined) ??
      item.kind ?? 'unknown';
    const status = String(item.status ?? '').toLowerCase();
    const validated = item.validated ?? item.pairValidated ?? item.verified ??
      (status === 'pair-validated' ? true : null);
    const pairedVsHashes = Array.isArray(item.pairedVsHashes) ? item.pairedVsHashes : [];
    const pairHash = item.pairHash ?? item.pairedWith ?? item.counterpart ?? pairedVsHashes[0] ?? null;

    out.push({ hash, stage, origin, validated, pairHash, status: status || null });
  }
  return out;
}

/**
 * Raccoglie separatamente:
 *  - loadedHashes: shader che risultano CARICATI/compilati nel proxy (ready/placeholder)
 *  - drawnHashes:  shader che risultano EFFETTIVAMENTE usati in un draw/PSO
 * La distinzione è la chiave per capire DOVE intervenire nel codice.
 */
export function collectObservedShaderHashes(evidence) {
  const loaded = new Set();
  const drawn = new Set();
  const skipped = new Set();

  const add = (set, v) => { if (typeof v === 'string' && v) set.add(v); };

  for (const hash of Object.keys(evidence.ready ?? {})) add(loaded, hash);
  for (const hash of Object.keys(evidence.placeholder ?? {})) add(loaded, hash);

  for (const r of evidence.drawCopy ?? []) { add(drawn, r.vs); add(drawn, r.ps); }
  for (const r of evidence.dataflowDraw ?? []) {
    if (r.outcome === 'executed') { add(drawn, r.vs); add(drawn, r.ps); }
    else if (r.outcome === 'skipped') { add(skipped, r.vs); add(skipped, r.ps); }
  }
  for (const r of evidence.skipped ?? []) {
    add(skipped, r.vs);
    add(skipped, r.ps);
    add(skipped, r.hash);
    add(skipped, r.cs);
  }

  return { loaded, drawn, skipped };
}

/**
 * Produce il report di audit con la classificazione a 3 stati.
 */
export function auditOverrides(evidence, overrideData) {
  const { loaded, drawn, skipped } = collectObservedShaderHashes(evidence);
  const { overrides, source, kind } = overrideData;

  const classified = overrides.map((ov) => {
    let status;
    if (drawn.has(ov.hash)) status = 'drawn';
    else if (loaded.has(ov.hash)) status = 'loaded_not_drawn';
    else status = 'never_loaded';
    return { ...ov, status, skipped: skipped.has(ov.hash) };
  });

  const neverLoaded = classified.filter(o => o.status === 'never_loaded');
  const loadedNotDrawn = classified.filter(o => o.status === 'loaded_not_drawn');
  const drawnOk = classified.filter(o => o.status === 'drawn');

  // I candidati (non baseline) mai caricati sono il sospetto #1 per schermo nero:
  // il proxy non sta nemmeno creando quello shader.
  const neverLoadedCandidates = neverLoaded.filter(o => o.origin === 'candidate');
  const loadedNotDrawnCandidates = loadedNotDrawn.filter(o => o.origin === 'candidate');

  const findings = [];

  if (neverLoadedCandidates.length > 0) {
    findings.push({
      verdict: 'OVERRIDE_NEVER_LOADED_CHECK_SHADER_CREATION_HOOK',
      affected: neverLoadedCandidates.map(o => o.hash),
      fixLocation:
        'Lo shader non compare MAI nel log (nemmeno ready/placeholder). ' +
        'Verifica nel proxy-source se il bytecode DXIL con questo hash viene ' +
        'instradato alla funzione di creazione shader del proxy, o se è escluso/filtrato prima.',
    });
  }

  if (loadedNotDrawnCandidates.length > 0) {
    findings.push({
      verdict: 'OVERRIDE_LOADED_BUT_NEVER_DRAWN_CHECK_PIPELINE_BINDING',
      affected: loadedNotDrawnCandidates.map(o => o.hash),
      fixLocation:
        'Lo shader/PSO viene creato dal proxy ma non risulta mai bindato in un ' +
        'draw osservato in QUESTA run. Verifica: 1) se la finestra di cattura ' +
        'includeva davvero il momento in cui il gioco dovrebbe disegnare questo ' +
        'pass; 2) nel proxy-source, la logica che seleziona/attiva il PSO per ' +
        'ogni draw (VSSetShader/PSSetShader o equivalenti) per capire se la draw ' +
        'call del gioco arriva al wrapper ma viene scartata, o non arriva affatto.',
    });
  }

  const verdict = findings.length > 0
    ? findings.map(f => f.verdict)
    : ['ALL_OVERRIDES_IN_USE'];

  return {
    schema: 'hela-lab-audit/v1',
    inventorySource: source,
    inventoryKind: kind,
    totals: {
      overrides: overrides.length,
      drawn: drawnOk.length,
      loadedNotDrawn: loadedNotDrawn.length,
      neverLoaded: neverLoaded.length,
    },
    verdict,
    findings,
    neverLoaded: neverLoaded.map(({ hash, stage, origin, pairHash, skipped: wasSkipped }) => ({
      hash, stage, origin, pairHash, skipped: wasSkipped,
    })),
    loadedNotDrawn: loadedNotDrawn.map(({ hash, stage, origin, pairHash, skipped: wasSkipped }) => ({
      hash, stage, origin, pairHash, skipped: wasSkipped,
    })),
    drawn: drawnOk.map(({ hash, stage, origin }) => ({ hash, stage, origin })),
  };
}