// BERT uncased WordPiece tokenizer (what all-MiniLM-L6-v2 uses), built from vocab.txt.
// Small and dependency-free so the extension doesn't need a full NLP library.

export class WordPiece {
  constructor(vocabText, { maxLen = 64 } = {}) {
    this.vocab = new Map();
    vocabText.split(/\r?\n/).forEach((tok, i) => {
      if (tok) this.vocab.set(tok, i);
    });
    this.cls = this.vocab.get("[CLS]");
    this.sep = this.vocab.get("[SEP]");
    this.unk = this.vocab.get("[UNK]");
    this.pad = this.vocab.get("[PAD]") ?? 0;
    this.maxLen = maxLen;
  }

  basic(text) {
    const cleaned = text
      .normalize("NFD")
      .replace(/[̀-ͯ]/g, "") // strip accents
      .toLowerCase()
      .replace(/[\u0000�\p{Cc}]/gu, " ")
      .replace(/([\p{P}\p{S}]|[一-鿿㐀-䶿豈-﫿])/gu, " $1 ");
    return cleaned.split(/\s+/).filter(Boolean);
  }

  wordpiece(word) {
    if (word.length > 100) return [this.unk];
    const out = [];
    let start = 0;
    while (start < word.length) {
      let end = word.length;
      let id;
      while (start < end) {
        const piece = (start > 0 ? "##" : "") + word.slice(start, end);
        id = this.vocab.get(piece);
        if (id !== undefined) break;
        end--;
      }
      if (id === undefined) return [this.unk];
      out.push(id);
      start = end;
    }
    return out;
  }

  encode(text) {
    const ids = [this.cls];
    for (const w of this.basic(text)) {
      for (const id of this.wordpiece(w)) {
        if (ids.length >= this.maxLen - 1) break;
        ids.push(id);
      }
    }
    ids.push(this.sep);
    return ids;
  }

  /** Pads a batch. Returns { ids, mask, types } as BigInt64Array plus dims. */
  batch(texts) {
    const enc = texts.map((t) => this.encode(t));
    const len = Math.max(...enc.map((e) => e.length));
    const n = enc.length;
    const ids = new BigInt64Array(n * len);
    const mask = new BigInt64Array(n * len);
    const types = new BigInt64Array(n * len);
    enc.forEach((e, i) => {
      for (let j = 0; j < len; j++) {
        ids[i * len + j] = BigInt(j < e.length ? e[j] : this.pad);
        mask[i * len + j] = j < e.length ? 1n : 0n;
      }
    });
    return { ids, mask, types, n, len };
  }
}
