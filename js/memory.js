// In-memory index of the inventory used for instant, offline recognition via perceptual hashes.
import { dbAll } from './db.js';
import { hashDistance, chromaDistance } from './phash.js';

const CHROMA_MAX = 0.06; // reject matches whose overall colour differs clearly

export const memory = {
  records: new Map(),
  async load() { this.records = new Map((await dbAll()).map((r) => [r.id, r])); },
  set(rec) { this.records.set(rec.id, rec); },
  remove(id) { this.records.delete(id); },
  byId(id) { return this.records.get(id); },
  list() { return [...this.records.values()]; },
  /**
   * @param {{p,d,c}[]} queryHashes 4 rotations of the unknown crop
   * @param {number} maxDist max combined Hamming distance (0..64)
   * @returns {{record, dist}|null} best match
   */
  match(queryHashes, maxDist) {
    let best = null;
    for (const rec of this.records.values()) {
      if (!rec.hash) continue;
      for (const q of queryHashes) {
        const d = hashDistance(q, rec.hash);
        if (d <= maxDist && chromaDistance(q, rec.hash) <= CHROMA_MAX && (!best || d < best.dist)) best = { record: rec, dist: d };
      }
    }
    return best;
  },
};
